// autopilot/lib/evaluate-worker.mjs — run one full career-ops evaluation
// headless, the way the web app's /api/run does, without the web server.
//
//   posting-guard.mjs on the JD → buildPrompt('evaluate') → claudeCliArgs
//   (the audited read-only + network argv, verified against the capability
//   record) → parse the <<report-md>> envelope from the stream →
//   persistEvaluation (reserve number, write report + tracker TSV, merge,
//   release).
//
// The worker never writes a file and has no Bash: the posting is untrusted
// input in its context. This process (plain Node, no agent) does the writes.
// Every module used here is the web app's own, so the permission policy and
// the persistence rules have one implementation (modes/_headless.md, #2876).

import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildPrompt } from '../../web/src/lib/run-prompts.mjs';
import { claudeCliArgs, verifyClaudeArgs } from '../../web/src/lib/claude-invocation.mjs';
import { capabilitiesFor } from '../../web/src/lib/worker-capabilities.mjs';
import { parseReportEnvelope } from '../../web/src/lib/report-envelope.mjs';
import { persistEvaluation, evaluateRunOutcome, parseReportMeta } from '../../web/src/lib/report-persist.mjs';
import { parseClaudeEvent, createAgentTextJoiner, killMsForKind } from '../../web/src/lib/run-cli-support.mjs';
import { isTruncatedJd } from '../../web/src/lib/jd-prefetch.mjs';
import { DEFAULT_PROFILE_REF } from '../../web/src/lib/core/profile-path.mjs';

/** Run posting-guard.mjs on the JD; returns { text, flags } (advisory flags). */
export async function guardPosting(jdText, { codeRoot, spawnFn = nodeSpawn, execPath = process.execPath } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-guard-'));
  try {
    const inFile = join(dir, 'jd.txt');
    const outFile = join(dir, 'clean.txt');
    writeFileSync(inFile, jdText);
    const { code, stdout } = await run(spawnFn, execPath, [join(codeRoot, 'posting-guard.mjs'), '--in', inFile, '--out', outFile], { cwd: codeRoot });
    const text = existsSync(outFile) ? readFileSync(outFile, 'utf8') : null;
    if (text == null) throw new Error(`posting-guard.mjs produced no cleaned text (exit ${code})`);
    return { text, flags: stdout.trim().slice(0, 2000) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(spawnFn, cmd, args, opts) {
  return new Promise(resolve => {
    const child = spawnFn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', d => { stdout += d; });
    child.stderr?.on('data', d => { stderr += d; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.on('error', e => resolve({ code: 127, stdout, stderr: String(e.message) }));
  });
}

/**
 * Spawn a headless claude with a prebuilt argv and fold its stream-json output
 * into the agent's text, tokens and cost (the web route's parser).
 */
export async function runClaudeStream({ claudeBin, args, cwd, env, spawnFn = nodeSpawn, timeoutMs }) {
  const joiner = createAgentTextJoiner();
  let text = '';
  let tokens = 0;
  let costUsd = null;
  let sawError = false;
  let errorMessage = null;
  let buf = '';
  let stderrTail = '';
  const child = spawnFn(claudeBin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const take = line => {
    const ev = parseClaudeEvent(line);
    if (!ev) return;
    text += joiner(ev);
    if (typeof ev.tokens === 'number') tokens += ev.tokens;
    if (typeof ev.costUsd === 'number') costUsd = ev.costUsd;
    if (ev.error) { sawError = true; errorMessage = ev.error; }
  };
  child.stdout.setEncoding?.('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) { take(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
  });
  child.stderr?.on('data', d => { stderrTail = (stderrTail + d).slice(-2000); });
  const timer = setTimeout(() => { sawError = true; errorMessage = `timed out after ${Math.round(timeoutMs / 1000)}s`; child.kill('SIGTERM'); }, timeoutMs);
  const code = await new Promise(resolve => {
    child.on('close', c => resolve(c));
    child.on('error', e => { sawError = true; errorMessage = `could not start ${claudeBin}: ${e.message}`; resolve(127); });
  });
  clearTimeout(timer);
  if (buf.trim()) take(buf);
  return { text, tokens, costUsd, sawError, errorMessage, stderrTail, code };
}

/** The exact argv for an evaluate worker, refused if it grants more than the record. */
export function evaluateArgs(prompt) {
  const args = claudeCliArgs({ kind: 'evaluate', prompt });
  verifyClaudeArgs(args, capabilitiesFor('evaluate'));
  return args;
}

/**
 * Evaluate one job.
 * @returns {Promise<{ok: true, num: string, reportFile: string, score: string|null, costUsd: number|null, tokens: number, guardFlags: string}
 *   | {ok: false, gated?: boolean, message: string, costUsd?: number|null, tokens?: number}>}
 */
export async function runEvaluation({
  job, jdText, codeRoot, dataRoot, today,
  claudeBin = 'claude', spawnFn = nodeSpawn, execPath = process.execPath,
  env = process.env, timeoutMs = killMsForKind('evaluate'),
}) {
  if (!jdText || !jdText.trim()) return { ok: false, message: 'No job description text to evaluate.' };
  if (isTruncatedJd(jdText)) return { ok: false, message: 'The job description was truncated, so it was not scored.' };
  const guarded = await guardPosting(jdText, { codeRoot, spawnFn, execPath });

  const prompt = buildPrompt({
    kind: 'evaluate',
    input: job.url,
    memory: '',
    today,
    postedAt: job.posted_at ?? undefined,
    codeRoot,
    profile: DEFAULT_PROFILE_REF,
    prefetchedJd: guarded.text,
  });
  const args = evaluateArgs(prompt);

  const { text, tokens, costUsd, sawError, errorMessage, stderrTail, code } = await runClaudeStream({ claudeBin, args, cwd: dataRoot, env, spawnFn, timeoutMs });
  const cleanExit = code === 0;
  const envelope = parseReportEnvelope(text);
  const outcome = evaluateRunOutcome({
    envelope,
    noOutputMessage: text.trim() ? null : `The worker produced no output${errorMessage ? ` (${errorMessage})` : ''}${stderrTail ? `: ${stderrTail.trim().slice(-300)}` : ''}`,
    sawError,
    cleanExit,
    text,
  });
  if (!outcome.ok) return { ok: false, gated: Boolean(outcome.gated), message: outcome.message ?? errorMessage ?? 'evaluation failed', costUsd, tokens };

  const persisted = await persistEvaluation({
    spawnFn, execPath, root: dataRoot, coreRoot: codeRoot,
    markdown: envelope.markdown, url: job.url, today, postedAt: job.posted_at ?? undefined,
  });
  if (!persisted.ok) return { ok: false, message: persisted.error, costUsd, tokens };
  const meta = parseReportMeta(envelope.markdown);
  return { ok: true, num: persisted.num, reportFile: persisted.reportFile, score: meta.ok ? meta.score : null, costUsd, tokens, guardFlags: guarded.flags, warnings: persisted.warnings ?? [] };
}
