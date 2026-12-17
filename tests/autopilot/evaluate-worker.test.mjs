import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

// The workers are built on the web app's own modules (web/src/lib). A core-only
// checkout has no web/, so load them dynamically and skip there (#3269).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HAS_WEB = existsSync(join(ROOT, 'web', 'src'));
const SKIP = HAS_WEB ? {} : { skip: 'web/ is not in this checkout' };
const { runEvaluation, evaluateArgs } = HAS_WEB ? await import('../../autopilot/lib/evaluate-worker.mjs') : {};
const { argValue, toolNames } = HAS_WEB ? await import('../../web/src/lib/claude-invocation.mjs') : {};


const CODE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const JD = 'We build production LLM systems. '.repeat(30) + '\nRequirements: Python, RAG, 2+ years.';
const REPORT = [
  '# Evaluation: Acme — ML Engineer',
  '',
  '**Score:** 4.3/5',
  '',
  '## Machine Summary',
  '',
  '```yaml',
  'company: Acme',
  'role: ML Engineer',
  'score: 4.3',
  '```',
].join('\n');

const streamLines = text => [
  JSON.stringify({ type: 'system', subtype: 'init' }),
  ...text.split(/(?<=\n)/).map(t => JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { text: t } } })),
  JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1000, output_tokens: 500 }, total_cost_usd: 0.42 }),
].join('\n') + '\n';

function fakeChild({ stdout = '', code = 0 }) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  setImmediate(() => { child.stdout.end(stdout); child.stderr.end(); setImmediate(() => child.emit('close', code)); });
  return child;
}

/** Routes: claude → scripted stream; posting-guard → writes --out; persistence scripts → canned results. */
function fakeSpawn({ claudeOut, calls }) {
  return (cmd, args) => {
    calls.push([cmd, ...args.map(a => (a.length > 80 ? `${a.slice(0, 20)}…` : a))]);
    if (cmd === 'claude') return fakeChild({ stdout: claudeOut });
    const script = args[0].split('/').pop();
    if (script === 'posting-guard.mjs') {
      writeFileSync(args[args.indexOf('--out') + 1], JD);
      return fakeChild({ stdout: '{"flags":[]}' });
    }
    if (script === 'reserve-report-num.mjs') return fakeChild({ stdout: args.includes('--release') ? '' : '907' });
    return fakeChild({ stdout: '{"ok":true}' });
  };
}

test(SKIP, 'evaluate argv is read-only, network-capable, MCP-locked, and never auto-approves writes', () => {
  const args = evaluateArgs('hello');
  const allowed = toolNames(argValue(args, '--allowedTools'));
  const denied = toolNames(argValue(args, '--disallowedTools'));
  for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'Task']) {
    assert.ok(denied.includes(t), `${t} must be denied by name`);
    assert.ok(!allowed.includes(t));
  }
  assert.ok(allowed.includes('WebFetch'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.some(a => /dangerously|bypassPermissions|--yolo/.test(a)));
});

test(SKIP, 'a report envelope is persisted through reserve → persist → merge → release', async () => {
  const calls = [];
  const out = streamLines(`Thinking about the role.\n<<report-md>>\n${REPORT}\n<</report-md>>\nVERDICT: 4.3/5 — strong fit\n`);
  const r = await runEvaluation({
    job: { url: 'https://boards.greenhouse.io/acme/jobs/1', posted_at: '2026-11-20' },
    jdText: JD, codeRoot: CODE_ROOT, dataRoot: '/nonexistent-data-root', today: '2026-11-28',
    spawnFn: fakeSpawn({ claudeOut: out, calls }), execPath: 'node',
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.num, '907');
  assert.equal(r.score, '4.3/5');
  assert.equal(r.costUsd, 0.42);
  const order = calls.map(c => (c[0] === 'claude' ? 'claude' : c[1].split('/').pop() + (c.includes('--release') ? ' --release' : '')));
  assert.deepEqual(order.slice(0, 3), ['posting-guard.mjs', 'claude', 'reserve-report-num.mjs']);
  assert.ok(order.includes('persist-evaluation-report.mjs'));
  assert.equal(order.at(-1), 'reserve-report-num.mjs --release');
  const claudeCall = calls.find(c => c[0] === 'claude');
  assert.ok(claudeCall.includes('--disallowedTools'));
});

test(SKIP, 'no envelope, a failed result, or an empty JD saves nothing', async () => {
  for (const [name, claudeOut] of [
    ['no envelope', streamLines('I could not read the posting.\nVERDICT: 1/5 — unreadable\n')],
    ['error result', `${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true })}\n`],
  ]) {
    const calls = [];
    const r = await runEvaluation({ job: { url: 'https://x.example.com/1' }, jdText: JD, codeRoot: CODE_ROOT, dataRoot: '/x', today: '2026-11-28', spawnFn: fakeSpawn({ claudeOut, calls }), execPath: 'node' });
    assert.equal(r.ok, false, name);
    assert.ok(!calls.some(c => String(c[1]).endsWith('reserve-report-num.mjs')), `${name}: no number reserved`);
  }
  const r = await runEvaluation({ job: { url: 'https://x.example.com/1' }, jdText: '  ', codeRoot: CODE_ROOT, dataRoot: '/x', today: '2026-11-28', spawnFn: () => { throw new Error('must not spawn'); } });
  assert.equal(r.ok, false);
});
