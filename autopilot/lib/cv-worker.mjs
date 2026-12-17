// autopilot/lib/cv-worker.mjs — tailor and render the CV PDF for an evaluated
// report, headless, the way the web app's /api/run `pdf` kind does.
//
//   buildPrompt('pdf') → claudeCliArgs (local read-only: no write tool, no
//   Bash, no network) → <<cv-json>> envelope → materializeTailoredCv (the
//   repo's builder: fact checks, newest-first order, template) →
//   writeCvHtml → renderAndMarkPdf (generate-pdf.mjs + tracker PDF column).
//
// The agent only proposes content. Building, fact-checking, saving and
// rendering run here, in plain Node.

import { spawn as nodeSpawn } from 'node:child_process';
import { readdirSync, existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { loadYaml } from '../../lib/yaml-document.mjs';
import { join } from 'node:path';
import { buildPrompt } from '../../web/src/lib/run-prompts.mjs';
import { claudeCliArgs, verifyClaudeArgs } from '../../web/src/lib/claude-invocation.mjs';
import { capabilitiesFor } from '../../web/src/lib/worker-capabilities.mjs';
import { parseCvEnvelope } from '../../web/src/lib/cv-envelope.mjs';
import { pdfRunOutcome, writeCvHtml, renderAndMarkPdf } from '../../web/src/lib/pdf-render.mjs';
import { materializeTailoredCv, withSharedPdfPath } from '../../web/src/lib/cv-from-json.mjs';
import { saveBuiltCv } from '../../web/src/lib/pdf-run-save.mjs';
import { resolvePdfPaths } from '../../web/src/lib/pdf-paths.mjs';
import { resolveCvTemplate, resolveUserTemplatesDir } from '../../web/src/lib/core/cv-template.mjs';
import { readPageFormatSetting, resolveRenderPageFormat } from '../../web/src/lib/core/page-format.mjs';
import { killMsForKind } from '../../web/src/lib/run-cli-support.mjs';
import { DEFAULT_PROFILE_REF } from '../../web/src/lib/core/profile-path.mjs';
import { getProfilePath } from '../../path-resolver.mjs';
import { runClaudeStream } from './evaluate-worker.mjs';

/** reports/{NNN}-*.md for a report number, or null. */
export function reportFinder(dataRoot) {
  return input => {
    const n = Number.parseInt(String(input), 10);
    if (!Number.isInteger(n)) return null;
    const dir = join(dataRoot, 'reports');
    if (!existsSync(dir)) return null;
    const hit = readdirSync(dir).find(f => /^\d+-.+\.md$/.test(f) && Number.parseInt(f, 10) === n && !/RESERVED/i.test(f));
    return hit ? join(dir, hit) : null;
  };
}

/**
 * Keep a rejected draft for inspection in output/diagnostics/ (best effort).
 * The render's scratch HTML is deleted after each attempt, so the built HTML
 * held in memory is written, with the gate message beside it.
 */
export function keepFailedDraft({ html, dataRoot, reportNum, attempt, message }) {
  try {
    if (!html) return null;
    const dir = join(dataRoot, 'output', 'diagnostics');
    mkdirSync(dir, { recursive: true });
    const base = join(dir, `autopilot-cv-${reportNum}-attempt${attempt}`);
    writeFileSync(`${base}.html`, html);
    writeFileSync(`${base}.txt`, `${String(message ?? '')}\n`);
    return `${base}.html`;
  } catch {
    return null;
  }
}

/** cv.max_pages from config/profile.yml, or null. */
export function readMaxPages(profilePath) {
  try {
    const doc = loadYaml(readFileSync(profilePath, 'utf8')) ?? {};
    const n = Number(doc?.cv?.max_pages);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function cvArgs(prompt) {
  const args = claudeCliArgs({ kind: 'pdf', prompt });
  verifyClaudeArgs(args, capabilitiesFor('pdf'));
  return args;
}

/**
 * @returns {Promise<{ok: true, pdf: string, warnings: string[], costUsd: number|null, tokens: number} | {ok: false, message: string, costUsd?: number|null, tokens?: number}>}
 */
// The render gates in generate-pdf.mjs whose message says exactly what to fix.
// These failures come from the platform, never from the posting, so their text
// is safe to hand back to the agent.
const OVERFLOW = /CV is (\d+) pages; the allowed maximum is (\d+) page/;
const FIXABLE = [
  [OVERFLOW, (m, spill) => `your previous tailored CV rendered at ${m[1]} pages, and this candidate's limit is ${m[2]} page${m[2] === '1' ? '' : 's'}.${spill ? ` It spilled ${spill.words} words past the limit (the spill starts with: "${spill.start}"), so cut at least ${spill.words + 20} words: shorten bullets or the summary, or drop a line of skills.` : ' Cut content (fewer bullets on older roles, fewer projects, a shorter summary) so it fits.'} Keep every role's company, title and dates.`],
  [/Voice check failed[^\n]*/, m => `the platform's voice check rejected your previous draft: ${m[0]} Use the exact words that appear in cv.md for that phrase (same word form), or drop the phrase.`],
  [/Fact check failed[^\n]*|fact (?:gate|check) (?:blocked|failed)[^\n]*/i, m => `the platform's fact check rejected your previous draft: ${m[0]} Remove or reword every flagged claim so each number, tool, title and scope statement appears in cv.md or article-digest.md.`],
];

function gateNote(message, spill = null) {
  const text = String(message ?? '');
  for (const [re, note] of FIXABLE) {
    const m = text.match(re);
    if (m) return note(m, re === OVERFLOW ? spill : null);
  }
  return null;
}

const OVERFLOW_FILE = /over-budget draft is (\S+?\.pdf)/;

/**
 * Words past the page budget in an overflow draft, read with pdfjs-dist from
 * the web app's dependencies. null when it cannot be measured (web deps not
 * installed, unreadable file): the retry then falls back to a general note.
 */
export async function measureSpill(message, { dataRoot, maxPages, loadPdfjs = defaultPdfjs } = {}) {
  try {
    const m = String(message ?? '').match(OVERFLOW_FILE);
    if (!m || !maxPages) return null;
    const file = join(dataRoot, 'output', m[1].split('/').pop());
    if (!existsSync(file)) return null;
    const pdfjs = await loadPdfjs();
    if (!pdfjs) return null;
    const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0 }).promise;
    const extra = [];
    for (let i = maxPages + 1; i <= doc.numPages; i++) {
      const t = await (await doc.getPage(i)).getTextContent();
      extra.push(t.items.map(x => x.str).join(' '));
    }
    const text = extra.join(' ').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return { words: text.split(' ').length, start: text.slice(0, 60) };
  } catch {
    return null;
  }
}

async function defaultPdfjs() {
  try {
    return await import(new URL('../../web/node_modules/pdfjs-dist/legacy/build/pdf.mjs', import.meta.url).href);
  } catch {
    return null;
  }
}

/**
 * The render gates, stated before the first attempt. Every failure seen in
 * live runs (voice: a changed word form; fact: a derived "~3 years" total;
 * page budget) breaks one of these, and each retry that fixed one broke
 * another, so they go in up front.
 */
export function gatePrimer(maxPages) {
  const pages = Number.isInteger(maxPages) && maxPages > 0 ? maxPages : null;
  return `\n\nPLATFORM CHECKS (from the platform, not the posting). The rendered CV is rejected unless ALL of these hold, so satisfy them in the first draft:
1. Voice: every verb and phrase you reuse from cv.md keeps cv.md's exact word form ("orchestrating" stays "orchestrating", never "orchestrated"). Reorder and select; do not paraphrase into new verbs.
2. Facts: every number, duration, tool, title and scope claim appears in cv.md or article-digest.md. Do not compute or state totals that cv.md does not write out (no "N years of experience", no summed metrics).${pages ? `
3. Length: the CV must render at ${pages} page${pages === 1 ? '' : 's'} or fewer, and you cannot see the render, so budget words: about ${pages * 300} words of visible text in total.${pages === 1 ? ' Leave the competency grid out (an empty list); it costs a third of a page.' : ''} Summary 2-3 lines; 2-3 bullets on the most relevant role, 1-2 on older roles; at most 2 projects with one line each. Keep every role's company, title and dates in newest-first order; an older role may shrink to one bullet.` : ''}`;
}

/** The retry instruction for one gate failure, or null when it is not fixable by retrying. */
export function retryNoteFor(message) {
  const note = gateNote(message);
  return note ? `\n\nRETRY NOTE (from the platform, not the posting): ${note} Never invent, merge or inflate facts.` : null;
}

/** One note for every gate failure so far, so fixing one does not reintroduce another. */
export function retryNotes(messages, spills = []) {
  // Only the latest overflow is current: an older spill measured a draft that no longer exists.
  const lastOverflow = messages.map(m => OVERFLOW.test(String(m))).lastIndexOf(true);
  const notes = [...new Set(messages
    .map((msg, i) => (OVERFLOW.test(String(msg)) && i !== lastOverflow ? null : gateNote(msg, i === lastOverflow ? spills[i] : null)))
    .filter(Boolean))];
  if (!notes.length) return null;
  return `\n\nRETRY NOTE (from the platform, not the posting). Earlier drafts of this CV were rejected; the new draft must satisfy ALL of these at once:\n${notes.map((n, i) => `${i + 1}. ${n}`).join('\n')}\nNever invent, merge or inflate facts.`;
}

/**
 * Tailor and render. When a render gate names a fixable problem (page budget,
 * voice, fact check), try again with every gate message so far, up to
 * `maxAttempts` in total (default 3). Failed drafts are kept in
 * output/diagnostics/ for inspection.
 */
export async function runCvPdf(opts) {
  const maxAttempts = Math.max(1, Math.min(Number(opts.maxAttempts ?? 3) || 3, 5));
  const failures = [];
  const spills = [];
  const maxPages = opts.deps?.maxPages !== undefined ? opts.deps.maxPages : readMaxPages(getProfilePath(opts.dataRoot));
  let costUsd = null;
  let tokens = 0;
  let last;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const suffix = failures.length ? retryNotes(failures, spills) : '';
    last = await runCvPdfOnce({ ...opts, promptSuffix: suffix ?? '', attempt });
    if (typeof last.costUsd === 'number') costUsd = (costUsd ?? 0) + last.costUsd;
    tokens += last.tokens ?? 0;
    if (last.ok) break;
    failures.push(String(last.message));
    spills.push(await measureSpill(last.message, { dataRoot: opts.dataRoot, maxPages, loadPdfjs: opts.deps?.loadPdfjs }));
    if (!gateNote(last.message)) break;
  }
  return { ...last, attempts: failures.length + (last.ok ? 1 : 0), failures: failures.map(f => f.slice(0, 300)), costUsd, tokens };
}

async function runCvPdfOnce({
  reportNum, codeRoot, dataRoot, today,
  claudeBin = 'claude', spawnFn = nodeSpawn, execPath = process.execPath, env = process.env,
  timeoutMs = killMsForKind('pdf'),
  deps = {},
  promptSuffix = '',
  attempt = 1,
}) {
  const resolved = resolvePdfPaths(String(reportNum), today, dataRoot, deps.findReportFile ?? reportFinder(dataRoot));
  if (!resolved.ok) return { ok: false, message: resolved.error };
  const paths = resolved.paths;
  const cvTemplate = await (deps.resolveCvTemplate ?? resolveCvTemplate)(codeRoot, dataRoot);
  const userTemplatesDir = await (deps.resolveUserTemplatesDir ?? resolveUserTemplatesDir)(codeRoot, dataRoot);
  const pageFormat = await (deps.readPageFormatSetting ?? readPageFormatSetting)(codeRoot, getProfilePath(dataRoot));
  const maxPages = deps.maxPages !== undefined ? deps.maxPages : readMaxPages(getProfilePath(dataRoot));

  const prompt = buildPrompt({
    kind: 'pdf', input: paths.reportNum, memory: '', today, codeRoot,
    cvTemplate, userTemplatesDir, pageFormat, reportFile: paths.reportFile, profile: DEFAULT_PROFILE_REF,
  });
  const args = cvArgs(prompt + gatePrimer(maxPages) + promptSuffix);
  const run = await runClaudeStream({ claudeBin, args, cwd: dataRoot, env, spawnFn, timeoutMs });
  const envelope = parseCvEnvelope(run.text);
  const outcome = pdfRunOutcome({
    envelope,
    noOutputMessage: run.text.trim() ? null : `The worker produced no output${run.errorMessage ? ` (${run.errorMessage})` : ''}`,
    sawError: run.sawError,
    cleanExit: run.code === 0,
    hasPaths: true,
  });
  if (!outcome.ok) return { ok: false, message: outcome.message, costUsd: run.costUsd, tokens: run.tokens };

  const warnings = [...(envelope.warnings ?? [])];
  let error = null;
  let rendered = null;
  let builtHtml = null;
  await withSharedPdfPath(paths.html, async () => {
    const sheet = await (deps.resolveRenderPageFormat ?? resolveRenderPageFormat)(codeRoot, { setting: pageFormat?.setting ?? null, declared: envelope.format, country: envelope.country });
    warnings.push(...(sheet.warnings ?? []));
    await saveBuiltCv({
      build: () => (deps.materializeTailoredCv ?? materializeTailoredCv)({
        envelope: { ...envelope, format: sheet.format },
        coreRoot: codeRoot, dataRoot, cvTemplate, userTemplatesDir,
        reportFile: paths.reportFile, htmlPath: paths.html, finalPdf: paths.finalPdf, ats: false,
      }),
      isClosed: () => false,
      onError: e => { error = e; },
      onWarnings: w => warnings.push(...(w ?? [])),
      save: built => {
        builtHtml = built.html;
        const written = (deps.writeCvHtml ?? writeCvHtml)({ pdfPaths: paths, html: built.html });
        if (!written.ok) error = written.error;
        return written.ok;
      },
      render: async built => {
        rendered = await (deps.renderAndMarkPdf ?? renderAndMarkPdf)({ spawnFn, execPath, coreRoot: codeRoot, dataRoot, pdfPaths: paths, format: sheet.format, reportNum: paths.reportNum, ats: built.ats });
        if (rendered?.kind === 'render-failed') error = rendered.error;
        else warnings.push(...(rendered?.warnings ?? []));
      },
    });
  });
  if (error) {
    const draft = keepFailedDraft({ html: builtHtml, dataRoot, reportNum: paths.reportNum, attempt, message: error });
    return { ok: false, message: String(error).slice(0, 1500), draft, costUsd: run.costUsd, tokens: run.tokens };
  }
  return { ok: true, pdf: paths.finalPdf, html: paths.html, warnings, costUsd: run.costUsd, tokens: run.tokens };
}
