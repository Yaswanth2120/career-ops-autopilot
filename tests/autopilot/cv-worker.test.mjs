import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// The workers are built on the web app's own modules (web/src/lib). A core-only
// checkout has no web/, so load them dynamically and skip there (#3269).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HAS_WEB = existsSync(join(ROOT, 'web', 'src'));
const SKIP = HAS_WEB ? {} : { skip: 'web/ is not in this checkout' };
const { runCvPdf, cvArgs, reportFinder, retryNoteFor, gatePrimer, readMaxPages, retryNotes, measureSpill } = HAS_WEB ? await import('../../autopilot/lib/cv-worker.mjs') : {};
const { argValue, toolNames } = HAS_WEB ? await import('../../web/src/lib/claude-invocation.mjs') : {};


const CODE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-cv-'));
  mkdirSync(join(dir, 'reports'), { recursive: true });
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(join(dir, 'reports', '007-acme-2026-11-28.md'), '# Evaluation: Acme — ML Engineer\n');
  writeFileSync(join(dir, 'config', 'profile.yml'), 'candidate:\n  full_name: "Alex Example"\n');
  return dir;
}

const stream = text => [
  JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { text } } }),
  JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.1 }),
].join('\n') + '\n';

function fakeChild(stdout) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  setImmediate(() => { child.stdout.end(stdout); child.stderr.end(); setImmediate(() => child.emit('close', 0)); });
  return child;
}

const stubDeps = (log, overrides = {}) => ({
  resolveCvTemplate: async () => 'templates/cv-template.html',
  resolveUserTemplatesDir: async () => null,
  readPageFormatSetting: async () => ({ setting: 'letter' }),
  resolveRenderPageFormat: async () => ({ format: 'letter', warnings: [] }),
  materializeTailoredCv: async () => { log.push('build'); return { ok: true, html: '<html></html>', warnings: [], ats: null }; },
  writeCvHtml: () => { log.push('save'); return { ok: true }; },
  renderAndMarkPdf: async () => { log.push('render'); return { kind: 'ok', warnings: [] }; },
  ...overrides,
});

test(SKIP, 'pdf argv has no write tool, no Bash, no network, and no MCP servers', () => {
  const args = cvArgs('x');
  const allowed = toolNames(argValue(args, '--allowedTools'));
  for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch']) assert.ok(!allowed.includes(t), t);
  assert.ok(toolNames(argValue(args, '--disallowedTools')).includes('Bash'));
  assert.ok(args.includes('--strict-mcp-config'));
});

test(SKIP, 'reportFinder matches the number, ignores reservations', () => {
  const dir = sandbox();
  try {
    writeFileSync(join(dir, 'reports', '008-RESERVED.md'), '');
    const find = reportFinder(dir);
    assert.match(find('7'), /007-acme-2026-11-28\.md$/);
    assert.equal(find('8'), null);
    assert.equal(find('x'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test(SKIP, 'a cv-json envelope is built, saved and rendered in order', async () => {
  const dir = sandbox();
  try {
    const log = [];
    const envelope = '<<cv-json format="letter">>\n{"name":"Alex Example"}\n<</cv-json>>\nVERDICT: 5/5 — done';
    const r = await runCvPdf({ reportNum: '7', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn: () => fakeChild(stream(envelope)), deps: stubDeps(log) });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(log, ['build', 'save', 'render']);
    assert.match(r.pdf, /\.pdf$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test(SKIP, 'a failed build (e.g. the fact gate) renders nothing and reports why', async () => {
  const dir = sandbox();
  try {
    const log = [];
    const envelope = '<<cv-json format="letter">>\n{"name":"Alex Example"}\n<</cv-json>>';
    const deps = stubDeps(log, { materializeTailoredCv: async () => ({ ok: false, error: 'fact check blocked: unsupported metric "50%"' }) });
    const r = await runCvPdf({ reportNum: '7', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn: () => fakeChild(stream(envelope)), deps });
    assert.equal(r.ok, false);
    assert.match(r.message, /fact check blocked/);
    assert.deepEqual(log, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test(SKIP, 'no envelope or an unknown report: nothing is built', async () => {
  const dir = sandbox();
  try {
    const log = [];
    const r = await runCvPdf({ reportNum: '7', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn: () => fakeChild(stream('I could not tailor it.')), deps: stubDeps(log) });
    assert.equal(r.ok, false);
    assert.deepEqual(log, []);
    const r2 = await runCvPdf({ reportNum: '99', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn: () => { throw new Error('must not spawn'); }, deps: stubDeps(log) });
    assert.equal(r2.ok, false);
    assert.match(r2.message, /No report #99/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test(SKIP, 'gate failures are retried with every earlier gate message, up to 3 attempts', async () => {
  const dir = sandbox();
  try {
    const prompts = [];
    let renders = 0;
    const envelope = '<<cv-json format="letter">>\n{"name":"Alex Example"}\n<</cv-json>>';
    const spawnFn = (cmd, args) => { prompts.push(args[args.indexOf('-p') + 1]); return fakeChild(stream(envelope)); };
    const fails = [
      { kind: 'render-failed', error: 'Fact check failed for cv.html: non-metric facts absent from sources: tool=kafka.' },
      { kind: 'render-failed', error: 'CV is 2 pages; the allowed maximum is 1 page. No PDF was written.' },
    ];
    const deps = stubDeps([], { renderAndMarkPdf: async () => fails[renders++] ?? { kind: 'ok', warnings: [] } });
    const r = await runCvPdf({ reportNum: '7', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn, deps });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.attempts, 3);
    assert.equal(prompts.length, 3);
    assert.doesNotMatch(prompts[0], /RETRY NOTE/);
    assert.match(prompts[1], /fact check rejected.*kafka/);
    assert.match(prompts[2], /fact check rejected.*kafka/s, 'earlier failure still listed');
    assert.match(prompts[2], /rendered at 2 pages/);
    assert.ok(Math.abs(r.costUsd - 0.3) < 1e-9);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test(SKIP, 'an unfixable failure is not retried, and attempts are capped', async () => {
  const dir = sandbox();
  try {
    const prompts = [];
    const envelope = '<<cv-json format="letter">>\n{"name":"Alex Example"}\n<</cv-json>>';
    const spawnFn = (cmd, args) => { prompts.push(1); return fakeChild(stream(envelope)); };
    const boom = stubDeps([], { renderAndMarkPdf: async () => ({ kind: 'render-failed', error: 'Chromium failed to launch' }) });
    const r = await runCvPdf({ reportNum: '7', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn, deps: boom });
    assert.equal(r.ok, false);
    assert.equal(prompts.length, 1);
    prompts.length = 0;
    const overflow = stubDeps([], { renderAndMarkPdf: async () => ({ kind: 'render-failed', error: 'CV is 2 pages; the allowed maximum is 1 page.' }) });
    const r2 = await runCvPdf({ reportNum: '7', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn, deps: overflow, maxAttempts: 2 });
    assert.equal(r2.ok, false);
    assert.equal(prompts.length, 2);
    assert.equal(r2.failures.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test(SKIP, 'retryNoteFor covers the fixable render gates and nothing else', () => {
  assert.match(retryNoteFor('CV is 2 pages; the allowed maximum is 1 page.'), /rendered at 2 pages/);
  assert.match(retryNoteFor('PDF generation failed: Voice check failed for cv.html: "orchestrated". That wording is not in the source CV.'), /voice check rejected.*orchestrated.*same word form/);
  assert.match(retryNoteFor('Fact check failed for cv.html: metric "50%" not in sources'), /fact check rejected.*50%/);
  assert.equal(retryNoteFor('No report #9 found'), null);
  assert.equal(retryNoteFor('The worker produced no output'), null);
  assert.match(retryNoteFor('CV is 3 pages; the allowed maximum is 1 page.'), /Never invent/);
});

test(SKIP, 'a rejected render keeps the built HTML and the gate message in output/diagnostics', async () => {
  const dir = sandbox();
  try {
    const envelope = '<<cv-json format="letter">>\n{"name":"Alex Example"}\n<</cv-json>>';
    const deps = stubDeps([], {
      materializeTailoredCv: async () => ({ ok: true, html: '<html><body>draft body</body></html>', warnings: [], ats: null }),
      renderAndMarkPdf: async () => ({ kind: 'render-failed', error: 'Chromium failed to launch' }),
    });
    const r = await runCvPdf({ reportNum: '7', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn: () => fakeChild(stream(envelope)), deps });
    assert.equal(r.ok, false);
    assert.ok(r.draft && existsSync(r.draft), String(r.draft));
    assert.match(readFileSync(r.draft, 'utf8'), /draft body/);
    assert.match(readFileSync(r.draft.replace(/\.html$/, '.txt'), 'utf8'), /Chromium failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test(SKIP, 'the first attempt already states the voice, fact and page-budget checks', async () => {
  const dir = sandbox();
  try {
    writeFileSync(join(dir, 'config', 'profile.yml'), 'candidate:\n  full_name: "Alex Example"\ncv:\n  max_pages: 1\n');
    assert.equal(readMaxPages(join(dir, 'config', 'profile.yml')), 1);
    assert.equal(readMaxPages(join(dir, 'nope.yml')), null);
    const prompts = [];
    const envelope = '<<cv-json format="letter">>\n{"name":"Alex Example"}\n<</cv-json>>';
    await runCvPdf({ reportNum: '7', codeRoot: CODE_ROOT, dataRoot: dir, today: '2026-11-28', spawnFn: (c, a) => { prompts.push(a[a.indexOf('-p') + 1]); return fakeChild(stream(envelope)); }, deps: stubDeps([]) });
    assert.match(prompts[0], /PLATFORM CHECKS/);
    assert.match(prompts[0], /exact word form/);
    assert.match(prompts[0], /no "N years of experience"/);
    assert.match(prompts[0], /1 page or fewer/);
    assert.match(prompts[0], /about 300 words/);
    assert.match(prompts[0], /competency grid out/);
    assert.doesNotMatch(gatePrimer(2), /competency grid out/);
    assert.doesNotMatch(gatePrimer(null), /Length:/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test(SKIP, 'an overflow retry states how many words spilled, measured from the draft', async () => {
  const dir = sandbox();
  try {
    mkdirSync(join(dir, 'output'), { recursive: true });
    writeFileSync(join(dir, 'output', 'cv-x.overflow.pdf'), 'stub');
    const fakePdfjs = async () => ({ getDocument: () => ({ promise: Promise.resolve({ numPages: 2, getPage: async i => ({ getTextContent: async () => ({ items: (i === 1 ? 'page one words' : 'LLM & ML: RAG, LangChain, PyTorch').split(' ').map(str => ({ str })) }) }) }) }) });
    const msg = 'CV is 2 pages; the allowed maximum is 1 page. No PDF was written; the over-budget draft is cv-x.overflow.pdf. Trim the CV and render again.';
    const spill = await measureSpill(msg, { dataRoot: dir, maxPages: 1, loadPdfjs: fakePdfjs });
    assert.deepEqual(spill, { words: 6, start: 'LLM & ML: RAG, LangChain, PyTorch' });
    assert.match(retryNotes([msg], [spill]), /spilled 6 words past the limit.*cut at least 26 words/);
    assert.equal(await measureSpill('Fact check failed', { dataRoot: dir, maxPages: 1, loadPdfjs: fakePdfjs }), null);
    assert.equal(await measureSpill(msg, { dataRoot: dir, maxPages: 1, loadPdfjs: async () => null }), null);
    const two = retryNotes([msg, msg.replace('cv-x', 'cv-y')], [{ words: 40, start: 'old' }, spill]);
    assert.doesNotMatch(two, /40 words/, 'only the latest spill is reported');
    assert.match(two, /6 words/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
