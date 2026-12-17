#!/usr/bin/env node
// autopilot/cli.mjs — entry point for the career-ops autopilot layer.
//
//   node autopilot/cli.mjs status
//   node autopilot/cli.mjs pause | resume
//   node autopilot/cli.mjs answers init | list | check | lookup "<question>" | verify <id>
//   node autopilot/cli.mjs ingest | screen | rank | run [--limit N]   (run = ingest + screen + rank)
//   node autopilot/cli.mjs cycle        (scan → discover github → run → prepare --auto → replies → follow-up drafts → prune (weekly) → digest)
//   node autopilot/cli.mjs digest | dashboard [--open] | analytics [--json] | prune [--dry-run]
//   node autopilot/cli.mjs prepare <#> [--no-pdf] | prepare --auto | queue | approve <#> | redo <#> | skip <#> [reason]
//   node autopilot/cli.mjs discover github [--repo owner/name]
//   node autopilot/cli.mjs review [blocked|potentially_eligible|requires_verification] | top [N] | show <#>
//   node autopilot/cli.mjs failed | retry <job-id> <stage>
//   node autopilot/cli.mjs schedule print | install [--replace-legacy] | uninstall
//   node autopilot/cli.mjs gmail auth | replies fetch|review|paste | followups draft | drafts ... | network log|show|draft
//
// It never submits an application and never sends a message.

import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import * as yaml from 'js-yaml';
import { loadYaml } from '../lib/yaml-document.mjs';
import { getCareerOpsRoot, getProfilePath } from '../path-resolver.mjs';
import { localToday } from '../lib/local-today.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';
import { openStore, defaultStorePath } from './lib/store.mjs';
import { seedFromProfile, mergeSeeds, validateBank, lookup } from './lib/answer-bank.mjs';
import { renderPlist, DEFAULT_SCHEDULE } from './lib/schedule.mjs';
import { ingest, screen, rank, pluginSponsorLookup, loadEntityMap, loadContacts, prepareJob, decide, startApplication, recordApplied, abandonApplication, reconcileApplications } from './lib/stages.mjs';
import { DEFAULT_ROLES } from './lib/fit-score.mjs';
import { fetchListings, selectListings, DEFAULT_REPOS } from './lib/github-lists.mjs';
import { fetchJd } from './lib/jd-fetch.mjs';
import { loadCredentials, missingCredentials, loopbackAuth, writeEnvVars, readEnvFile } from './lib/gmail.mjs';
import { ingestReplies, generateFollowupDrafts, recordSent } from './lib/communication.mjs';
import { outreachDraft, lintDraft } from './lib/followups.mjs';
import { TOUCH_CHANNELS } from './lib/store.mjs';
import { computeAnalytics, formatAnalytics, buildDigest, formatDigest, listPrepFiles } from './lib/analytics.mjs';
import { renderDashboard } from './lib/dashboard.mjs';
import { prune } from './lib/maintenance.mjs';
import { createHash } from 'node:crypto';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

export function paths(explicitRoot) {
  const dataRoot = explicitRoot ?? getCareerOpsRoot();
  return {
    dataRoot,
    store: defaultStorePath(dataRoot),
    paused: join(dataRoot, 'data', 'autopilot.paused'),
    answers: join(dataRoot, 'data', 'answer-bank.yml'),
    // getProfilePath() honors CAREER_OPS_PROFILE; an explicit root (tests) pins it.
    profile: explicitRoot ? getProfilePath(explicitRoot) : getProfilePath(),
    logs: join(dataRoot, 'data', 'logs'),
    pipeline: process.env.CAREER_OPS_PIPELINE || join(dataRoot, 'data', 'pipeline.md'),
    portals: join(dataRoot, 'portals.yml'),
    config: join(dataRoot, 'config', 'autopilot.yml'),
    cv: join(dataRoot, 'cv.md'),
    env: join(dataRoot, '.env'),
    replyCandidates: process.env.CAREER_OPS_REPLY_CANDIDATES || join(dataRoot, 'data', 'reply-candidates.json'),
    followups: join(dataRoot, 'data', 'follow-ups.md'),
    digests: join(dataRoot, 'data', 'digests'),
    dashboard: join(dataRoot, 'data', 'autopilot-dashboard.html'),
    interviewPrep: join(dataRoot, 'interview-prep'),
  };
}

/** Value after --name, or null. */
function flag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function candidateName(p) {
  const profile = existsSync(p.profile) ? (loadYaml(readFileSync(p.profile, 'utf8')) ?? {}) : {};
  return profile?.candidate?.full_name ?? null;
}

function readCandidatesFile(file) {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`${file} is not a JSON array`);
  return parsed;
}

/** Real I/O for Phase 5; tests replace it through ctx.deps.comm. */
async function commDeps(p) {
  return {
    fetchFn: globalThis.fetch,
    match: async () => {
      const { matchCandidates } = await import('../reply-matcher.mjs');
      const { parseFollowups } = await import('../followup-cadence.mjs');
      const apps = await loadTrackerRowsFor(p);
      const followups = existsSync(p.followups) ? parseFollowups(readFileSync(p.followups, 'utf8')) : [];
      return cand => matchCandidates([cand], apps, followups)[0] ?? null;
    },
    writeCandidates: async arr => {
      const { withPipelineLock } = await import('../pipeline-lock.mjs');
      const { writeFileAtomic } = await import('../tracker-utils.mjs');
      mkdirSync(dirname(p.replyCandidates), { recursive: true });
      await withPipelineLock(p.replyCandidates, () => writeFileAtomic(p.replyCandidates, JSON.stringify(arr, null, 2)), { timeoutMs: 30_000 });
    },
    cadence: () => {
      const r = spawnSync(process.execPath, [join(REPO, 'followup-cadence.mjs'), '--json'], { cwd: REPO, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, CAREER_OPS_ROOT: p.dataRoot } });
      if (r.status !== 0) throw new Error(`followup-cadence.mjs failed: ${(r.stderr || '').slice(0, 300)}`);
      return JSON.parse(r.stdout);
    },
    withFollowupsLock: async fn => {
      const { withFollowupsLock } = await import('../followup-seed.mjs');
      return withFollowupsLock(p.followups, fn);
    },
    interactive: (script, args = []) => new Promise(resolve => {
      const child = spawn(process.execPath, [join(REPO, script), ...args], { cwd: REPO, stdio: 'inherit' });
      child.on('close', code => resolve(code ?? 1));
      child.on('error', () => resolve(1));
    }),
    openUrl: url => { spawn('open', [url], { stdio: 'ignore', detached: true }).unref(); },
  };
}

/** Inputs the digest and dashboard share. */
async function digestFor(p, store, ctx) {
  let replyCandidates = 0;
  try { replyCandidates = readCandidatesFile(p.replyCandidates).length; } catch { /* unreadable file: reply-watch reports it */ }
  const trackerRows = ctx.deps?.trackerRows ?? await loadTrackerRowsFor(p);
  const prepFiles = listPrepFiles(p.interviewPrep);
  const digest = buildDigest({
    store, trackerRows, prepFiles, replyCandidates,
    unverifiedAnswers: readBank(p.answers).filter(e => e.verified !== true).length,
    lastDigestAt: store.getSetting('digest.last_at', null),
    nowIso: ctx.nowIso ?? new Date().toISOString(),
  });
  return { digest, trackerRows };
}

function printDraft(ctx, d) {
  out(ctx, `Draft #${d.id} · ${d.kind} · ${d.status} · ${d.channel}${d.tracker_num != null ? ` · tracker #${d.tracker_num}` : ''}`);
  out(ctx, `${d.company ?? '?'} | ${d.role ?? '?'}`);
  out(ctx, `To: ${d.recipient ?? '(no saved contact: find one with /career-ops contacto, or send via the posting)'}`);
  if (d.subject) out(ctx, `Subject: ${d.subject}`);
  out(ctx, '');
  out(ctx, d.body);
  const issues = lintDraft(d);
  if (issues.length) out(ctx, `\nCheck before approving: ${issues.join('; ')}`);
  if (d.basis) out(ctx, `\nBased on: ${JSON.stringify(d.basis)}`);
}

function readBank(file) {
  if (!existsSync(file)) return [];
  const doc = loadYaml(readFileSync(file, 'utf8'));
  return Array.isArray(doc?.answers) ? doc.answers : [];
}

function writeBank(file, entries) {
  mkdirSync(dirname(file), { recursive: true });
  const header = [
    '# data/answer-bank.yml — verified answers to recurring application questions.',
    '# Yours: never committed, never auto-updated. Every entry names its source.',
    '# Seeded entries start verified: false. Check each one, then run',
    '#   node autopilot/cli.mjs answers verify <id>',
    '# Work authorization, sponsorship, legal, EEO and salary questions ALWAYS',
    '# pause for you on the form, verified or not.',
    '',
  ].join('\n');
  writeFileSync(file, header + yaml.dump({ answers: entries }, { lineWidth: 120 }));
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
}

const out = (ctx, s = '') => ctx.stdout.write(`${s}\n`);

/** config/autopilot.yml (optional): weights, thresholds, roles. */
export function loadConfig(file) {
  const cfg = existsSync(file) ? (loadYaml(readFileSync(file, 'utf8')) ?? {}) : {};
  const problems = [];
  const weights = cfg.weights ?? undefined;
  if (weights) for (const [k, v] of Object.entries(weights)) if (!Number.isFinite(v) || v < 0) problems.push(`weights.${k} must be a number >= 0`);
  const thresholds = cfg.thresholds ?? undefined;
  if (thresholds && !(thresholds.high > thresholds.review)) problems.push('thresholds.high must be greater than thresholds.review');
  const roles = Array.isArray(cfg.roles) ? cfg.roles.map(r => (typeof r === 'string' ? r : r?.title)).filter(Boolean) : undefined;
  if (problems.length) throw new Error(`config/autopilot.yml: ${problems.join('; ')}`);
  const github_repos = Array.isArray(cfg.github_repos) ? cfg.github_repos.map(String) : undefined;
  const maxPerRun = Number(cfg.materials?.max_per_run ?? 2);
  if (!Number.isInteger(maxPerRun) || maxPerRun < 0 || maxPerRun > 10) throw new Error('config/autopilot.yml: materials.max_per_run must be an integer from 0 to 10');
  const materials = { auto: cfg.materials?.auto === true, max_per_run: maxPerRun };
  return { weights, thresholds, roles, github_repos, materials };
}

/** Real materials dependencies: the headless evaluate and pdf workers. */
async function materialsDeps(p) {
  const { runEvaluation } = await import('./lib/evaluate-worker.mjs');
  const { runCvPdf } = await import('./lib/cv-worker.mjs');
  const { findDuplicateCandidates, loadTrackerRows } = await import('../precheck-duplicate.mjs');
  const { resolveTrackerPath } = await import('../path-resolver.mjs');
  const cli = (process.env.CAREER_OPS_CLI || 'claude').trim() || 'claude';
  if (cli !== 'claude') throw new Error(`materials need the claude CLI (CAREER_OPS_CLI=${cli} has no verified permission adapter for headless evaluate/pdf workers)`);
  const claudeBin = process.env.AUTOPILOT_CLAUDE_BIN || 'claude';
  const today = localToday();
  return {
    trackerRows: () => loadTrackerRows(resolveTrackerPath(p.dataRoot)) ?? [],
    findDuplicates: findDuplicateCandidates,
    evaluate: (job, jdText) => runEvaluation({ job, jdText, codeRoot: REPO, dataRoot: p.dataRoot, today, claudeBin }),
    cvPdf: num => runCvPdf({ reportNum: num, codeRoot: REPO, dataRoot: p.dataRoot, today, claudeBin }),
    cvVersion: () => (existsSync(p.cv) ? createHash('sha256').update(readFileSync(p.cv)).digest('hex').slice(0, 12) : null),
  };
}

/** Real apply dependencies: liveness, tracker, web UI, browser. */
function applyDeps(p, port, trackerRowsSync = []) {
  const runNode = (script, args) => new Promise(resolve => {
    const child = spawn(process.execPath, [join(REPO, script), ...args], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.on('error', e => resolve({ code: 127, stdout, stderr: e.message }));
  });
  const uiUp = async prt => {
    try { const r = await fetch(`http://127.0.0.1:${prt}/`, { signal: AbortSignal.timeout(3000) }); return r.status < 500; } catch { return false; }
  };
  return {
    trackerRows: () => trackerRowsSync,
    liveness: async url => {
      const r = await runNode('check-liveness.mjs', [url]);
      const line = r.stdout.split('\n').find(l => l.includes(url)) ?? r.stdout;
      if (/\bactive\b/.test(line)) return 'active';
      if (/\b(expired|closed)\b/.test(line)) return 'closed';
      return 'unknown';
    },
    setStatus: async (num, state, note) => {
      const r = await runNode('set-status.mjs', ['--report', String(num).padStart(3, '0'), state, '--note', note]);
      return { ok: r.code === 0, message: (r.stderr || r.stdout).trim().slice(0, 300) };
    },
    uiUp,
    startUi: prt => {
      const child = spawn(process.execPath, [join(REPO, 'scripts', 'ui-server.mjs'), '--no-open', `--port=${prt}`], { cwd: REPO, detached: true, stdio: 'ignore' });
      child.unref();
    },
    waitForUi: async prt => {
      for (let i = 0; i < 60; i++) { if (await uiUp(prt)) return true; await new Promise(r => setTimeout(r, 2000)); }
      return false;
    },
    openUrl: url => { spawn('open', [url], { stdio: 'ignore', detached: true }).unref(); },
  };
}

let trackerLoader = null;
/** Parsed tracker rows (num, company, role, status, ...) via precheck-duplicate.mjs. */
async function loadTrackerRowsFor(p) {
  if (!trackerLoader) {
    const { loadTrackerRows } = await import('../precheck-duplicate.mjs');
    const { resolveTrackerPath } = await import('../path-resolver.mjs');
    trackerLoader = root => loadTrackerRows(resolveTrackerPath(root)) ?? [];
  }
  return trackerLoader(p.dataRoot);
}

async function loadEnv(p) {
  const profile = (existsSync(p.profile) ? loadYaml(readFileSync(p.profile, 'utf8')) : null) ?? {};
  const portals = (existsSync(p.portals) ? loadYaml(readFileSync(p.portals, 'utf8')) : null) ?? {};
  const config = loadConfig(p.config);
  const primary = profile?.target_roles?.primary ?? [];
  const roles = config.roles ?? [...new Set([...primary, ...DEFAULT_ROLES])];
  const candidate = {
    years: Number(profile?.candidate?.years_of_experience),
    stretchYears: Number(portals?.experience_filter?.stretch_years ?? 0),
    degrees: [],
    roles,
  };
  let locationAllowed = null;
  if (portals?.location_filter) {
    const { buildLocationFilter } = await import('../scan.mjs');
    locationAllowed = buildLocationFilter(portals.location_filter);
  }
  const cv = existsSync(p.cv) ? readFileSync(p.cv, 'utf8') : '';
  return { profile, portals, config, candidate, locationAllowed, cv };
}

const USAGE = `Usage: node autopilot/cli.mjs <command> [options]

Daily cycle
  cycle                      scan → discover github → run → prepare --auto (what the schedule runs)
  run [--limit N]            ingest + screen + rank
  ingest | screen | rank     the run steps one at a time
  discover github [--repo owner/name]

Review
  top [N]                    ranked shortlist
  show <#>                   eligibility evidence and fit breakdown for one job
  review [blocked|potentially_eligible|requires_verification]

Materials (full evaluation + tailored CV; uses your Claude plan)
  prepare <#> [--no-pdf]     prepare one job
  prepare --auto             best high-priority jobs, if materials.auto is on
  queue                      prepared jobs awaiting your approval
  approve <#> | redo <#> | skip <#> [reason]

Applying (you submit; career-ops never does)
  apply <#> [--start-ui]     duplicate check, liveness, lock, open the web UI's assisted form
  applied <#> [note]         record your submission (tracker: Applied) and lock the job
  abandon <#>                stop without submitting

Replies, follow-ups, networking (drafts only; you send)
  gmail auth | gmail status  connect Gmail read-only (one-time consent in your browser)
  replies fetch [--days N]   matched employer replies → data/reply-candidates.json
  replies review | paste     reply-watch.mjs review (asks before each status change) | paste one by hand
  followups draft            due follow-ups and thank-yous → draft queue
  drafts [pending|approved|sent|all] | show|approve|reject|sent <id> | edit <id> --body-file F
  network log <#|company> --channel C [--contact N] [--type T] [--in] [--note X]
  network show <#|company> | network draft <#> --contact "Name"

Insight and upkeep
  digest [--notify]          what needs you today → data/digests/<date>.md
  dashboard [--open]         local HTML dashboard → data/autopilot-dashboard.html
  analytics [--since D] [--json]   funnel by source, priority, eligibility, resume version
  prune [--days N] [--dry-run]     drop rebuildable caches and old run rows (cycle: weekly)

Answers and automation
  answers init | list | check | lookup "<question>" | verify <id>
  status | pause | resume | failed | retry <#> <stage>
  schedule print | install [--replace-legacy] | uninstall

Never submits an application and never sends a message.
`;

export async function main(argv, ctx = { stdout: process.stdout, stderr: process.stderr, env: process.env }) {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    ctx.stdout.write(USAGE);
    return 0;
  }
  const [cmd, sub, ...rest] = argv;
  const p = paths(ctx.dataRoot);

  switch (cmd) {
    case 'status': {
      const store = await openStore(p.store);
      try {
        out(ctx, `Data root: ${p.dataRoot}`);
        out(ctx, `Automation: ${existsSync(p.paused) ? 'PAUSED' : 'running'}`);
        const counts = store.stageCounts();
        out(ctx, `Jobs by stage: ${Object.keys(counts).length ? Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ') : 'none yet'}`);
        const failed = store.failedStages();
        out(ctx, `Failed stages: ${failed.length}`);
        const runs = store.recentRuns(5);
        if (runs.length) {
          out(ctx, 'Recent runs:');
          for (const r of runs) out(ctx, `  ${r.started_at}  ${r.kind}  ${r.status}`);
        }
        const bank = readBank(p.answers);
        out(ctx, `Answer bank: ${bank.length} entries, ${bank.filter(e => e.verified === true).length} verified`);
        const dc = store.draftCounts();
        out(ctx, `Drafts: ${dc.pending ?? 0} pending · ${dc.approved ?? 0} approved (not yet sent) · ${dc.sent ?? 0} sent`);
        const creds = loadCredentials(ctx.env ?? {}, p.env);
        out(ctx, `Gmail replies: ${missingCredentials(creds).length ? 'not connected (node autopilot/cli.mjs gmail auth)' : 'connected (read-only)'}`);
        let cands = [];
        try { cands = readCandidatesFile(p.replyCandidates); } catch { /* reported by replies review */ }
        if (cands.length) out(ctx, `Reply candidates on file: ${cands.length} (review: node autopilot/cli.mjs replies review)`);
      } finally { store.close(); }
      return 0;
    }

    case 'pause':
      mkdirSync(dirname(p.paused), { recursive: true });
      writeFileSync(p.paused, `paused ${new Date().toISOString()}\n`);
      out(ctx, 'Automation paused. Scheduled runs will skip until: node autopilot/cli.mjs resume');
      return 0;

    case 'resume':
      if (existsSync(p.paused)) unlinkSync(p.paused);
      out(ctx, 'Automation resumed.');
      return 0;

    case 'answers': {
      if (sub === 'init') {
        if (!existsSync(p.profile)) { ctx.stderr.write('config/profile.yml not found\n'); return 1; }
        const profile = loadYaml(readFileSync(p.profile, 'utf8')) ?? {};
        const { entries, added } = mergeSeeds(readBank(p.answers), seedFromProfile(profile));
        writeBank(p.answers, entries);
        out(ctx, added.length ? `Added ${added.length} draft answers (unverified): ${added.join(', ')}` : 'Nothing new to add; existing entries untouched.');
        out(ctx, `Review them in ${p.answers}, then: node autopilot/cli.mjs answers verify <id>`);
        return 0;
      }
      const bank = readBank(p.answers);
      if (sub === 'list') {
        if (!bank.length) { out(ctx, 'Answer bank is empty. Run: node autopilot/cli.mjs answers init'); return 0; }
        for (const e of bank) out(ctx, `${e.verified ? '✓' : '·'} ${e.id.padEnd(20)} ${e.category.padEnd(18)} ${String(e.answer).slice(0, 50)}   [${e.source}]`);
        return 0;
      }
      if (sub === 'check') {
        const problems = validateBank(bank);
        if (problems.length) { for (const pr of problems) ctx.stderr.write(`✗ ${pr}\n`); return 1; }
        out(ctx, `✓ ${bank.length} entries valid`);
        return 0;
      }
      if (sub === 'lookup') {
        const q = rest.join(' ');
        if (!q) { ctx.stderr.write('usage: answers lookup "<question>"\n'); return 64; }
        const r = lookup(bank, q);
        out(ctx, JSON.stringify({ category: r.category, answer: r.answer, entry: r.entry?.id ?? null, pause_for_review: r.pause_for_review, reasons: r.reasons }, null, 2));
        return 0;
      }
      if (sub === 'verify') {
        const id = rest[0];
        const e = bank.find(x => x.id === id);
        if (!e) { ctx.stderr.write(`no answer with id "${id}"\n`); return 1; }
        e.verified = true;
        e.verified_on = localToday();
        writeBank(p.answers, bank);
        out(ctx, `✓ ${id} marked verified (${e.answer})`);
        return 0;
      }
      ctx.stderr.write('usage: answers init | list | check | lookup "<question>" | verify <id>\n');
      return 64;
    }

    case 'ingest': {
      const store = await openStore(p.store);
      try {
        const r = ingest(store, p.pipeline);
        out(ctx, `Inbox rows: ${r.seen} · new jobs: ${r.created}`);
      } finally { store.close(); }
      return 0;
    }

    case 'screen':
    case 'rank':
    case 'run': {
      const limitIdx = argv.indexOf('--limit');
      const limit = limitIdx > 0 ? Number(argv[limitIdx + 1]) : 500;
      const store = await openStore(p.store);
      store.markInterruptedRuns();
      const runId = store.startRun(cmd);
      try {
        const env = await loadEnv(p);
        const summary = {};
        if (cmd !== 'rank') {
          const ing = ingest(store, p.pipeline);
          const deps = ctx.deps?.screen ?? { fetchJd, sponsorLookup: pluginSponsorLookup(REPO, { entityMap: loadEntityMap([join(p.dataRoot, 'data', 'target-companies.md'), join(p.dataRoot, 'data', 'target-companies-workday.md')]) }), locationAllowed: env.locationAllowed, candidate: env.candidate };
          const t = await screen(store, deps, { limit });
          Object.assign(summary, { ingested: ing.created, screen: t });
          out(ctx, `Screen: ingested ${ing.created} new · screened ${t.screened} · unchanged ${t.skipped} · closed ${t.closed} · JD unreadable ${t.unreadable} · errors ${t.failed}`);
          out(ctx, `  potentially eligible ${t.potentially_eligible} · verify ${t.requires_verification} · ineligible ${t.explicitly_ineligible}`);
        }
        if (cmd !== 'screen') {
          const deps = ctx.deps?.rank ?? { cv: env.cv, candidate: env.candidate, contacts: loadContacts(join(p.dataRoot, 'data', 'contacts.tsv')), weights: env.config.weights, thresholds: env.config.thresholds, now: Date.now() };
          const t = await rank(store, deps, { limit });
          summary.rank = t;
          out(ctx, `Rank: scored ${t.ranked} · unchanged ${t.skipped} · high ${t.high} · review ${t.review} · low ${t.low}`);
          const rec = reconcileApplications(store, await loadTrackerRowsFor(p));
          summary.reconcile = rec;
          if (rec.locked || rec.released) out(ctx, `Reconcile: ${rec.locked} applied elsewhere (locked) · ${rec.released} stale apply session(s) released`);
        }
        store.finishRun(runId, 'ok', summary);
      } catch (err) {
        store.finishRun(runId, 'failed', { error: String(err?.message ?? err) });
        throw err;
      } finally { store.close(); }
      return 0;
    }

    case 'discover': {
      if (sub !== 'github') { ctx.stderr.write('usage: discover github [--repo owner/name]\n'); return 64; }
      const repoIdx = argv.indexOf('--repo');
      const env = await loadEnv(p);
      const repos = repoIdx > 0 ? [argv[repoIdx + 1]] : (env.config.github_repos ?? DEFAULT_REPOS);
      const scan = await import('../scan.mjs');
      const titleOk = env.portals?.title_filter ? scan.buildTitleFilter(env.portals.title_filter) : () => true;
      const maxAgeDays = Number(env.portals?.max_posting_age_days) || 30;
      const store = await openStore(p.store);
      const runId = store.startRun('discover-github');
      const summary = {};
      try {
        for (const repo of repos) {
          const got = ctx.deps?.fetchListings ? await ctx.deps.fetchListings(repo) : await fetchListings(repo, { cacheDir: join(p.dataRoot, 'data', 'cache', 'autopilot') });
          if (got.status === 'unchanged') { out(ctx, `${repo}: unchanged since last fetch`); summary[repo] = 'unchanged'; continue; }
          const sel = selectListings(got.listings, { repo, maxAgeDays, titleOk, locationOk: env.locationAllowed });
          // Citizenship-required listings are recorded, not dropped silently.
          for (const o of sel.citizenshipRequired) {
            const { id, created } = store.upsertJob({ url: o.url, company: o.company, title: o.title, location: o.location, source: o.source, posted_at: o.postedAt ? localToday(new Date(o.postedAt)) : null });
            if (!created) continue;
            store.replaceEvidence(id, 'eligibility', [{ rule_id: 'listing_citizenship_required', verdict: 'blocker', quote: 'U.S. Citizenship is Required', source: `${repo} listings.json sponsorship field` }]);
            store.updateJob(id, { eligibility: 'explicitly_ineligible' });
            store.setStage(id, 'eligibility_review', 'listing metadata');
            store.setStage(id, 'ineligible', 'listing says U.S. citizenship is required');
          }
          const before = existsSync(p.pipeline) ? readFileSync(p.pipeline, 'utf8').split('\n').filter(l => l.startsWith('- [')).length : 0;
          if (!ctx.dryRun) {
            await scan.appendToPipeline(sel.offers, { pipelinePath: p.pipeline });
            await scan.appendToScanHistory(sel.offers, localToday(), 'added');
          }
          const after = existsSync(p.pipeline) ? readFileSync(p.pipeline, 'utf8').split('\n').filter(l => l.startsWith('- [')).length : 0;
          summary[repo] = { ...sel.counts, added_to_inbox: after - before };
          out(ctx, `${repo}: ${sel.counts.total} listings · ${sel.counts.kept} match your filters · ${after - before} new in the inbox · ${sel.counts.citizenship} citizenship-only recorded as ineligible`);
        }
        store.finishRun(runId, 'ok', summary);
      } catch (err) {
        store.finishRun(runId, 'failed', { error: String(err?.message ?? err) });
        throw err;
      } finally { store.close(); }
      return 0;
    }

    case 'cycle': {
      // The scheduled daily cycle: scan → GitHub lists → screen → rank.
      // Each step is idempotent; a failed step is logged and the next runs.
      const steps = [];
      const scanRun = ctx.deps?.runScan ?? (() => new Promise(resolve => {
        const child = spawn(process.execPath, [join(REPO, 'scan.mjs')], { cwd: REPO, stdio: ['ignore', 'inherit', 'inherit'] });
        child.on('close', code => resolve(code ?? 1));
        child.on('error', () => resolve(1));
      }));
      out(ctx, '── scan');
      steps.push(['scan', await scanRun()]);
      for (const [name, args] of [['discover', ['discover', 'github']], ['run', ['run']], ['prepare', ['prepare', '--auto']], ['replies', ['replies', 'fetch', '--if-connected']], ['followups', ['followups', 'draft']], ['prune', ['prune', '--if-due']], ['digest', ['digest', '--notify-if-actionable']]]) {
        out(ctx, `── ${name}`);
        try { steps.push([name, await main(args, ctx)]); } catch (err) { ctx.stderr.write(`${name} failed: ${err?.message ?? err}\n`); steps.push([name, 1]); }
      }
      out(ctx, `── cycle done: ${steps.map(([n, c]) => `${n} ${c === 0 ? 'ok' : `exit ${c}`}`).join(' · ')}`);
      return steps.every(([, c]) => c === 0) ? 0 : 1;
    }

    case 'prepare': {
      const auto = argv.includes('--auto');
      const withPdf = !argv.includes('--no-pdf');
      const env = await loadEnv(p);
      const store = await openStore(p.store);
      const runId = store.startRun(auto ? 'prepare-auto' : 'prepare');
      const summary = { prepared: [], cost_usd: 0 };
      try {
        let ids;
        if (auto) {
          const m = env.config.materials;
          if (!m.auto && !argv.includes('--force')) {
            out(ctx, 'Auto-prepare is off (config/autopilot.yml materials.auto: false). Nothing spent.');
            store.finishRun(runId, 'ok', { skipped: 'materials.auto is false' });
            return 0;
          }
          ids = store.listJobs({ stage: 'qualified', limit: 5000 })
            .filter(j => j.priority === 'high' && j.eligibility === 'potentially_eligible' && !store.stageResult(j.id, 'evaluate'))
            .sort((a, b) => b.fit_score - a.fit_score)
            .slice(0, m.max_per_run)
            .map(j => j.id);
          out(ctx, ids.length ? `Preparing ${ids.length} high-priority job(s), at most ${m.max_per_run} per run.` : 'No new high-priority eligible jobs to prepare.');
        } else {
          const id = Number(sub);
          if (!Number.isInteger(id)) { ctx.stderr.write('usage: prepare <#> [--no-pdf] | prepare --auto\n'); return 64; }
          ids = [id];
        }
        const deps = ctx.deps?.prepare ?? (ids.length ? await materialsDeps(p) : null);
        for (const id of ids) {
          const j = store.getJob(id);
          out(ctx, `#${id} ${j?.company ?? '?'} | ${j?.title ?? '?'}`);
          const r = await prepareJob(store, id, deps, { withPdf });
          summary.cost_usd += r.cost?.usd ?? 0;
          summary.prepared.push({ id, status: r.status });
          const what = {
            awaiting_approval: `ready for your review: evaluation ${r.score}, report #${r.num}, CV ${r.pdf}`,
            evaluated: `evaluated ${r.score} (report #${r.num}); CV skipped (--no-pdf)`,
            below_apply_line: `evaluation ${r.score} is below 4.0: moved to low priority, no CV built`,
            needs_you: `stopped for you: ${r.message}`,
            ineligible: r.message,
            already_prepared: 'already prepared',
            failed: `failed at ${r.step}: ${r.message}`,
            error: r.message,
          }[r.status] ?? r.status;
          out(ctx, `  -> ${what}${r.cost?.usd ? ` (about $${r.cost.usd.toFixed(2)} of model usage)` : ''}`);
          for (const w of r.warnings ?? []) out(ctx, `    warning: ${w}`);
        }
        store.finishRun(runId, 'ok', summary);
      } catch (err) {
        store.finishRun(runId, 'failed', { ...summary, error: String(err?.message ?? err) });
        throw err;
      } finally { store.close(); }
      return 0;
    }

    case 'queue': {
      const store = await openStore(p.store);
      try {
        const jobs = store.listJobs({ stage: 'awaiting_approval', limit: 500 });
        if (!jobs.length) out(ctx, 'Approval queue is empty.');
        for (const j of jobs) {
          const ev = store.stageResult(j.id, 'evaluate')?.output ?? {};
          const cv = store.stageResult(j.id, 'cv_pdf')?.output ?? {};
          out(ctx, `#${j.id} ${j.company} | ${j.title}`);
          out(ctx, `   evaluation ${ev.score ?? '?'} · fit ${j.fit_score ?? '?'} · visa ${j.eligibility}`);
          if (ev.reportFile) out(ctx, `   report: reports/${ev.reportFile}`);
          if (cv.pdf) out(ctx, `   CV:     ${cv.pdf}`);
          out(ctx, `   posting: ${j.url}`);
        }
        if (jobs.length) out(ctx, '\nDecide: approve <#> · redo <#> (new CV) · skip <#> [reason]. Approving never submits anything.');
      } finally { store.close(); }
      return 0;
    }

    case 'approve':
    case 'redo':
    case 'skip': {
      const id = Number(sub);
      if (!Number.isInteger(id)) { ctx.stderr.write(`usage: ${cmd} <#>${cmd === 'skip' ? ' [reason]' : ''}\n`); return 64; }
      const store = await openStore(p.store);
      try {
        decide(store, id, cmd, rest.join(' ') || null);
        const msg = { approve: 'ready to apply. Open the posting, fill the form with the drafted answers, review, and submit it yourself.', redo: 'sent back for new materials (run prepare again).', skip: 'moved to low priority.' }[cmd];
        out(ctx, `#${id} ${msg}`);
      } finally { store.close(); }
      return 0;
    }

    case 'apply': {
      const id = Number(sub);
      if (!Number.isInteger(id)) { ctx.stderr.write('usage: apply <#> [--start-ui] [--port N]\n'); return 64; }
      const portIdx = argv.indexOf('--port');
      const port = portIdx > 0 ? Number(argv[portIdx + 1]) : 3000;
      const deps = ctx.deps?.apply ?? applyDeps(p, port, await loadTrackerRowsFor(p));
      const store = await openStore(p.store);
      try {
        const r = await startApplication(store, id, { trackerRows: deps.trackerRows, liveness: deps.liveness, holder: `cli-${process.pid}` });
        if (!r.ok) { ctx.stderr.write(`Not starting: ${r.message}\n`); return 1; }
        const job = r.job;
        const ui = `http://127.0.0.1:${port}/pipeline/${job.tracker_num}/apply`;
        let up = await deps.uiUp(port);
        if (!up && argv.includes('--start-ui')) {
          out(ctx, 'Starting the career-ops web UI in the background…');
          deps.startUi(port);
          up = await deps.waitForUi(port);
        }
        out(ctx, `#${id} ${job.company} | ${job.title}  (now: application in progress${r.resumed ? ', resumed' : ''})`);
        if (r.liveness !== 'active') out(ctx, '  Liveness could not be confirmed; check the posting is still open.');
        if (up) {
          deps.openUrl(ui);
          out(ctx, `  Opened ${ui}`);
          out(ctx, '  The web UI fills the form in a visible browser and hands every work-authorization, EEO, legal and unknown question to you.');
        } else {
          out(ctx, '  The web UI is not running. Start it with:  npm run ui   (or rerun with --start-ui)');
          out(ctx, `  Then open: ${ui}`);
        }
        out(ctx, '  Review everything and click Submit yourself. Then record it:');
        out(ctx, `    node autopilot/cli.mjs applied ${id}        (or: abandon ${id})`);
      } finally { store.close(); }
      return 0;
    }

    case 'applied': {
      const id = Number(sub);
      if (!Number.isInteger(id)) { ctx.stderr.write('usage: applied <#> [note]\n'); return 64; }
      const deps = ctx.deps?.apply ?? applyDeps(p, 3000);
      const store = await openStore(p.store);
      try {
        const r = await recordApplied(store, id, { setStatus: deps.setStatus }, rest.join(' ') || null);
        if (!r.ok) { ctx.stderr.write(`${r.message}\n`); return 1; }
        out(ctx, r.already ? `#${id} was already recorded as applied.` : `#${id} recorded as Applied in the tracker. career-ops will never prepare or open this application again.`);
      } finally { store.close(); }
      return 0;
    }

    case 'abandon': {
      const id = Number(sub);
      if (!Number.isInteger(id)) { ctx.stderr.write('usage: abandon <#>\n'); return 64; }
      const store = await openStore(p.store);
      try {
        abandonApplication(store, id);
        out(ctx, `#${id} back to ready to apply; nothing was submitted.`);
      } finally { store.close(); }
      return 0;
    }

    case 'top': {
      const n = Number(sub) || 15;
      const store = await openStore(p.store);
      try {
        const jobs = store.listJobs({ limit: 5000 })
          .filter(j => j.fit_score != null && ['qualified', 'low_priority'].includes(j.stage))
          .sort((a, b) => b.fit_score - a.fit_score || a.id - b.id).slice(0, n);
        const mark = { potentially_eligible: '✓', requires_verification: '?', explicitly_ineligible: '✗' };
        out(ctx, ' #    fit  prio    visa  company | title');
        for (const j of jobs) out(ctx, `${String(j.id).padStart(4)}  ${String(j.fit_score).padStart(3)}  ${String(j.priority).padEnd(6)}  ${mark[j.eligibility] ?? ' '}     ${j.company ?? '?'} | ${j.title ?? '?'}`);
        out(ctx, 'visa: ✓ potentially eligible · ? verify first · details: node autopilot/cli.mjs show <#>');
      } finally { store.close(); }
      return 0;
    }

    case 'show': {
      const id = Number(sub);
      const store = await openStore(p.store);
      try {
        const j = store.getJob(id);
        if (!j) { ctx.stderr.write(`no job #${sub}\n`); return 1; }
        const fit = store.stageResult(id, 'fit')?.output;
        const el = store.stageResult(id, 'eligibility')?.output;
        out(ctx, `#${j.id} ${j.company} | ${j.title}`);
        out(ctx, `${j.url}`);
        out(ctx, `Location: ${j.location ?? '?'} · posted: ${j.posted_at ?? '?'} · source: ${j.source} · stage: ${j.stage}`);
        if (el) {
          out(ctx, `\nEligibility: ${el.class} (ruleset ${el.ruleset})\n  ${el.summary}`);
          for (const e of el.evidence) out(ctx, `  - [${e.verdict}] ${e.label ?? e.rule_id}${e.quote ? `\n      "${e.quote}"` : ''}\n      source: ${e.source}`);
        }
        if (fit) {
          out(ctx, `\nFit: ${fit.score}/100 · ${fit.priority} priority · confidence ${fit.confidence} (${fit.disclaimer})`);
          for (const [k, c] of Object.entries(fit.components)) out(ctx, `  ${k.padEnd(10)} ${String(c.score).padStart(3)}  × ${fit.weights[k]}%   ${c.note}`);
          out(ctx, `  matched: ${fit.matched_skills.join(', ') || 'none'}`);
          out(ctx, `  missing: ${fit.missing_skills.join(', ') || 'none'}${fit.missing_required.length ? ` (required: ${fit.missing_required.join(', ')})` : ''}`);
          if (fit.relevant_projects.length) out(ctx, `  projects: ${fit.relevant_projects.join('; ')}`);
          for (const b of fit.relevant_experience) out(ctx, `  experience: ${b}`);
          if (fit.mandatory_gaps.length) out(ctx, `  gaps: ${fit.mandatory_gaps.join('; ')}`);
          out(ctx, `\nRecommended: ${fit.recommended_action}`);
        }
      } finally { store.close(); }
      return 0;
    }

    case 'review': {
      const want = sub ?? 'all';
      const store = await openStore(p.store);
      try {
        const jobs = store.listJobs({ limit: 5000 }).filter(j => j.eligibility && (want === 'all' || j.eligibility === want || (want === 'blocked' && j.eligibility === 'explicitly_ineligible')));
        const order = { explicitly_ineligible: 0, potentially_eligible: 1, requires_verification: 2 };
        jobs.sort((a, b) => order[a.eligibility] - order[b.eligibility] || a.id - b.id);
        for (const j of jobs) {
          const ev = store.evidence(j.id, 'eligibility').filter(e => !['info'].includes(e.verdict));
          out(ctx, `#${j.id} ${j.eligibility.padEnd(22)} ${j.company ?? '?'} | ${j.title ?? '?'}`);
          for (const e of ev) out(ctx, `     ${e.verdict.padEnd(8)} ${e.rule_id}${e.quote ? `: "${e.quote.slice(0, 140)}"` : ''}  [${e.source}]`);
        }
        out(ctx, `${jobs.length} jobs`);
      } finally { store.close(); }
      return 0;
    }

    case 'gmail': {
      if (sub === 'status') {
        const creds = loadCredentials(ctx.env ?? {}, p.env);
        const missing = missingCredentials(creds);
        out(ctx, missing.length ? `Gmail: not connected. Missing ${missing.join(', ')}.` : 'Gmail: credentials present (read-only scope). Test with: node autopilot/cli.mjs replies fetch');
        return 0;
      }
      if (sub === 'auth') {
        const creds = loadCredentials(ctx.env ?? {}, p.env);
        if (!creds.clientId || !creds.clientSecret) {
          ctx.stderr.write('Put GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET (a Google Cloud "Desktop app" OAuth client) in .env first.\nSteps: autopilot/docs/SETUP.md → Gmail replies.\n');
          return 1;
        }
        const deps = ctx.deps?.comm ?? await commDeps(p);
        const { refreshToken, scope } = await loopbackAuth({
          clientId: creds.clientId,
          clientSecret: creds.clientSecret,
          fetchFn: deps.fetchFn,
          onUrl: url => {
            out(ctx, 'Opening Google consent in your browser (read-only Gmail access).');
            out(ctx, `If it does not open, visit:\n${url}`);
            if (!argv.includes('--no-open')) deps.openUrl(url);
          },
        });
        writeEnvVars(p.env, { GMAIL_REFRESH_TOKEN: refreshToken });
        out(ctx, `Saved GMAIL_REFRESH_TOKEN to ${p.env} (mode 600). Granted scope: ${scope}`);
        return 0;
      }
      ctx.stderr.write('usage: gmail auth [--no-open] | gmail status\n');
      return 64;
    }

    case 'replies': {
      const deps = ctx.deps?.comm ?? await commDeps(p);
      if (sub === 'fetch') {
        const creds = loadCredentials(ctx.env ?? {}, p.env);
        if (missingCredentials(creds).length) {
          if (argv.includes('--if-connected')) { out(ctx, 'Gmail not connected; skipped.'); return 0; }
          ctx.stderr.write('Gmail is not connected. Run: node autopilot/cli.mjs gmail auth (setup: autopilot/docs/SETUP.md)\n');
          return 1;
        }
        const days = Number(flag(argv, '--days') ?? 14);
        const store = await openStore(p.store);
        const runId = store.startRun('replies');
        try {
          const r = await ingestReplies({
            store, creds, days,
            fetchFn: deps.fetchFn,
            match: await deps.match(),
            readCandidates: () => readCandidatesFile(p.replyCandidates),
            writeCandidates: deps.writeCandidates,
          });
          store.finishRun(runId, 'ok', r);
          out(ctx, `Gmail: ${r.listed} new message(s), ${r.fetched} read, ${r.kept} matched a tracker row, ${r.spoofed} failed DMARC, ${r.unmatched} unrelated (not stored)${r.errors ? `, ${r.errors} fetch errors (retried next run)` : ''}.`);
          if (r.added) out(ctx, `${r.added} new reply candidate(s). Review them: node autopilot/cli.mjs replies review`);
          return 0;
        } catch (err) {
          store.finishRun(runId, 'failed', { error: err.message });
          ctx.stderr.write(`replies fetch failed: ${err.message}\n`);
          return 1;
        } finally { store.close(); }
      }
      if (sub === 'review') {
        if (!existsSync(p.replyCandidates)) { out(ctx, 'No reply candidates yet (replies fetch, or replies paste).'); return 0; }
        return deps.interactive('reply-watch.mjs', [p.replyCandidates]);
      }
      if (sub === 'paste') return deps.interactive('paste-reply.mjs');
      ctx.stderr.write('usage: replies fetch [--days N] | replies review | replies paste\n');
      return 64;
    }

    case 'followups': {
      if (sub !== 'draft') { ctx.stderr.write('usage: followups draft\n'); return 64; }
      const deps = ctx.deps?.comm ?? await commDeps(p);
      const name = candidateName(p);
      const analysis = deps.cadence();
      const store = await openStore(p.store);
      try {
        const t = generateFollowupDrafts({ store, entries: analysis.entries ?? [], candidateName: name });
        out(ctx, `Follow-ups: ${analysis.metadata?.totalTracked ?? '?'} tracked, ${t.due} due, ${t.created} new draft(s), ${t.existing} already queued, ${t.superseded} superseded, ${t.cold} cold (consider closing).`);
        if (t.created) out(ctx, 'Review: node autopilot/cli.mjs drafts');
      } finally { store.close(); }
      return 0;
    }

    case 'drafts': {
      const store = await openStore(p.store);
      try {
        const id = Number(rest[0]);
        const need = () => { if (!Number.isInteger(id)) throw new Error(`usage: drafts ${sub} <id>`); };
        // `drafts sent` lists sent drafts; `drafts sent <id>` records a send.
        const listing = [undefined, 'pending', 'approved', 'sent', 'rejected', 'all'].includes(sub) && !(sub === 'sent' && rest[0] !== undefined);
        switch (listing ? 'list' : sub) {
          case 'list': {
            const status = sub === 'all' ? null : (sub ?? 'pending');
            const rows = store.listDrafts({ status });
            if (!rows.length) out(ctx, `No ${status ?? ''} drafts.`.replace('  ', ' '));
            for (const d of rows) out(ctx, `${String(d.id).padStart(4)}  ${d.status.padEnd(10)} ${d.kind.padEnd(9)} ${d.channel.padEnd(8)} ${d.company ?? '?'} | ${d.role ?? '?'}${lintDraft(d).length ? '  (check)' : ''}`);
            if (rows.length && (sub ?? 'pending') === 'pending') out(ctx, 'show <id> · approve <id> · reject <id> · edit <id> --body-file F');
            return 0;
          }
          case 'show': { need(); const d = store.getDraft(id); if (!d) throw new Error(`no draft #${id}`); printDraft(ctx, d); return 0; }
          case 'approve': {
            need();
            const d = store.getDraft(id);
            if (!d) throw new Error(`no draft #${id}`);
            const issues = lintDraft(d);
            if (issues.length && !argv.includes('--force')) { ctx.stderr.write(`Draft #${id} ${issues.join('; ')}. Edit it, or approve with --force.\n`); return 1; }
            store.setDraftStatus(id, 'approved');
            out(ctx, `Approved draft #${id}. Send it yourself from ${d.channel === 'email' ? 'your mail client' : 'LinkedIn'}, then: node autopilot/cli.mjs drafts sent ${id}`);
            return 0;
          }
          case 'reject': { need(); store.setDraftStatus(id, 'rejected'); out(ctx, `Rejected draft #${id}.`); return 0; }
          case 'edit': {
            need();
            const file = flag(argv, '--body-file');
            const body = file ? readFileSync(file, 'utf8').trim() : undefined;
            if (!file && !flag(argv, '--subject') && !flag(argv, '--to')) throw new Error('usage: drafts edit <id> [--body-file F] [--subject S] [--to X]');
            store.editDraft(id, { body, subject: flag(argv, '--subject') ?? undefined, recipient: flag(argv, '--to') ?? undefined });
            out(ctx, `Updated draft #${id}; it is back in pending for your approval.`);
            return 0;
          }
          case 'sent': {
            need();
            const deps = ctx.deps?.comm ?? await commDeps(p);
            const r = await recordSent({ store, draftId: id, followupsFile: p.followups, withLock: deps.withFollowupsLock, today: ctx.today ?? localToday(), contact: flag(argv, '--contact'), note: flag(argv, '--note') });
            out(ctx, `Recorded draft #${id} as sent${r.followupNum ? ` (data/follow-ups.md row ${r.followupNum}; the cadence engine schedules the next one)` : ''}.`);
            return 0;
          }
          default:
            ctx.stderr.write('usage: drafts [pending|approved|sent|rejected|all] | show|approve|reject|sent <id> | edit <id> --body-file F\n');
            return 64;
        }
      } catch (err) {
        ctx.stderr.write(`${err.message}\n`);
        return 1;
      } finally { store.close(); }
    }

    case 'network': {
      const store = await openStore(p.store);
      try {
        const target = rest[0];
        if (!target || !['log', 'show', 'draft'].includes(sub)) {
          ctx.stderr.write('usage: network log <#|company> --channel C [--contact N] [--type T] [--in] [--note X] | network show <#|company> | network draft <#> --contact "Name"\n');
          return 64;
        }
        const job = /^\d+$/.test(target) ? store.getJob(Number(target)) : null;
        if (/^\d+$/.test(target) && !job) { ctx.stderr.write(`no job #${target}\n`); return 1; }
        const company = job?.company ?? target;
        if (sub === 'log') {
          const channel = flag(argv, '--channel');
          if (!TOUCH_CHANNELS.includes(channel)) { ctx.stderr.write(`--channel must be one of ${TOUCH_CHANNELS.join(', ')}\n`); return 64; }
          const tid = store.addTouch({ jobId: job?.id ?? null, trackerNum: job?.tracker_num ?? null, company, contact: flag(argv, '--contact'), contactType: flag(argv, '--type'), channel, direction: argv.includes('--in') ? 'in' : 'out', note: flag(argv, '--note') });
          out(ctx, `Logged touch #${tid} with ${company}.`);
          return 0;
        }
        if (sub === 'show') {
          const rows = store.touches({ jobId: job?.id ?? null, trackerNum: job?.tracker_num ?? null, company });
          if (!rows.length) out(ctx, `No touches logged for ${company}.`);
          for (const t of rows) out(ctx, `${localToday(new Date(t.at))}  ${t.direction === 'in' ? '←' : '→'} ${t.channel.padEnd(8)} ${t.contact ?? '-'}${t.contact_type ? ` (${t.contact_type})` : ''}${t.note ? `  ${t.note}` : ''}`);
          const drafts = store.listDrafts({}).filter(d => (job && d.job_id === job.id) || d.company?.toLowerCase() === company.toLowerCase());
          for (const d of drafts) out(ctx, `draft #${d.id} ${d.kind} ${d.status}`);
          return 0;
        }
        // draft
        if (!job) { ctx.stderr.write('network draft needs a job number\n'); return 64; }
        const contactName = flag(argv, '--contact');
        if (!contactName) { ctx.stderr.write('--contact "Name" is required: career-ops never guesses who to contact\n'); return 64; }
        const projects = store.stageResult(job.id, 'fit')?.output?.relevant_projects ?? [];
        const d = outreachDraft({ contactName, company: job.company, role: job.title, candidateName: candidateName(p), projects });
        const r = store.createDraft({ ...d, jobId: job.id, trackerNum: job.tracker_num, company: job.company, role: job.title, dedupeKey: `outreach:${job.id}:${contactName.toLowerCase()}`, basis: { contact_from: 'user', projects_from_cv: projects.slice(0, 1) } });
        out(ctx, r.created ? `Queued outreach draft #${r.id}. Review: node autopilot/cli.mjs drafts show ${r.id}` : `An outreach draft for ${contactName} already exists (#${r.id}).`);
        return 0;
      } finally { store.close(); }
    }

    case 'analytics': {
      const store = await openStore(p.store);
      try {
        const since = flag(argv, '--since');
        if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) { ctx.stderr.write('--since takes YYYY-MM-DD\n'); return 64; }
        const a = computeAnalytics(store, ctx.deps?.trackerRows ?? await loadTrackerRowsFor(p), { since, today: ctx.today ?? localToday() });
        ctx.stdout.write(argv.includes('--json') ? `${JSON.stringify(a, null, 2)}\n` : `${formatAnalytics(a)}\n`);
      } finally { store.close(); }
      return 0;
    }

    case 'digest': {
      const store = await openStore(p.store);
      try {
        const today = ctx.today ?? localToday();
        const { digest } = await digestFor(p, store, ctx);
        const text = formatDigest(digest, today);
        mkdirSync(p.digests, { recursive: true });
        const file = join(p.digests, `${today}.md`);
        writeFileSync(file, `${text}\n`);
        store.setSetting('digest.last_at', digest.at);
        if (argv.includes('--quiet')) out(ctx, `Digest: ${digest.needs.length} item(s) need you, ${digest.fresh.length} new high-priority job(s) → ${file}`);
        else ctx.stdout.write(`${text}\n(saved to ${file})\n`);
        const notify = argv.includes('--notify') || (argv.includes('--notify-if-actionable') && digest.actionable);
        if (notify) {
          // Counts only: no company names or message text in the notification.
          const msg = `${digest.needs.length} item(s) need you · ${digest.fresh.length} new high-priority job(s)`;
          const send = ctx.deps?.notify ?? (m => spawnSync('osascript', ['-e', `display notification ${JSON.stringify(m)} with title "career-ops"`], { stdio: 'ignore' }));
          send(msg);
        }
      } finally { store.close(); }
      return 0;
    }

    case 'dashboard': {
      const store = await openStore(p.store);
      try {
        const { digest, trackerRows } = await digestFor(p, store, ctx);
        const analytics = computeAnalytics(store, trackerRows, { today: ctx.today ?? localToday() });
        const jobs = store.listJobs({ limit: 100000 });
        const shortlist = jobs.filter(j => ['qualified', 'resume_generated', 'awaiting_approval', 'ready_to_apply'].includes(j.stage) && j.eligibility !== 'explicitly_ineligible')
          .sort((a, b) => (b.fit_score ?? 0) - (a.fit_score ?? 0)).slice(0, 25);
        const html = renderDashboard({
          analytics, digest, shortlist,
          queue: jobs.filter(j => j.stage === 'awaiting_approval'),
          drafts: [...store.listDrafts({ status: 'pending' }), ...store.listDrafts({ status: 'approved' })],
          runs: store.recentRuns(20),
          generated: ctx.nowLabel ?? new Date().toLocaleString(),
        });
        mkdirSync(dirname(p.dashboard), { recursive: true });
        writeFileSync(p.dashboard, html, { mode: 0o600 });
        out(ctx, `Dashboard written to ${p.dashboard}`);
        if (argv.includes('--open')) (ctx.deps?.comm?.openUrl ?? (await commDeps(p)).openUrl)(p.dashboard);
      } finally { store.close(); }
      return 0;
    }

    case 'prune': {
      const store = await openStore(p.store);
      try {
        const nowMs = ctx.nowMs ?? Date.now();
        if (argv.includes('--if-due')) {
          const last = store.getSetting('prune.last_at', null);
          if (last && nowMs - Date.parse(last) < 7 * 864e5) { out(ctx, 'Prune: not due (weekly).'); return 0; }
        }
        const days = Number(flag(argv, '--days') ?? 30);
        const r = prune({ store, dataRoot: p.dataRoot, days, dryRun: argv.includes('--dry-run'), nowMs });
        if (!r.dryRun) store.setSetting('prune.last_at', new Date(nowMs).toISOString());
        out(ctx, `Prune${r.dryRun ? ' (dry run)' : ''}: ${r.jd_cache} cached JD(s) of out-of-play jobs, ${r.http_cache} HTTP cache file(s), ${r.diagnostics} old CV diagnostic file(s) (${Math.round(r.bytes / 1024)} KB), ${r.runs} run-log row(s) older than 180 days.`);
      } finally { store.close(); }
      return 0;
    }

    case 'failed': {
      const store = await openStore(p.store);
      try {
        const rows = store.failedStages();
        if (!rows.length) out(ctx, 'No failed stages.');
        for (const r of rows) out(ctx, `job ${r.job_id}  ${r.stage}  attempts ${r.attempts}  ${r.company ?? ''} | ${r.title ?? ''}\n    ${r.error}`);
      } finally { store.close(); }
      return 0;
    }

    case 'retry': {
      const [jobId, stage] = [Number(sub), rest[0]];
      if (!Number.isInteger(jobId) || !stage) { ctx.stderr.write('usage: retry <job-id> <stage>\n'); return 64; }
      const store = await openStore(p.store);
      try { store.resetStage(jobId, stage); } finally { store.close(); }
      out(ctx, `Cleared failed ${stage} for job ${jobId}; the next run retries it.`);
      return 0;
    }

    case 'schedule': {
      const label = 'io.career-ops.autopilot.cycle';
      const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
      const plist = renderPlist({
        label,
        wrapper: join(REPO, 'autopilot', 'bin', 'scheduled-run.sh'),
        task: 'cycle',
        nodeBin: process.execPath,
        workingDirectory: REPO,
        logDir: p.logs,
        times: DEFAULT_SCHEDULE,
      });
      if (sub === 'print') { ctx.stdout.write(plist); return 0; }
      if (sub === 'install') {
        mkdirSync(dirname(plistPath), { recursive: true });
        mkdirSync(p.logs, { recursive: true });
        const uid = String(process.getuid());
        if (rest.includes('--replace-legacy')) {
          const legacy = join(homedir(), 'Library', 'LaunchAgents', 'io.career-ops.scan.plist');
          if (existsSync(legacy)) {
            spawnSync('launchctl', ['bootout', `gui/${uid}`, legacy]);
            unlinkSync(legacy);
            out(ctx, `Removed the legacy job ${legacy}`);
          }
        }
        // Earlier autopilot label (scan-only); the cycle job replaces it.
        const older = join(homedir(), 'Library', 'LaunchAgents', 'io.career-ops.autopilot.scan.plist');
        if (existsSync(older)) {
          spawnSync('launchctl', ['bootout', `gui/${uid}`, older]);
          unlinkSync(older);
          out(ctx, `Removed the earlier scan-only job ${older}`);
        }
        spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath]);
        writeFileSync(plistPath, plist);
        const r = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { encoding: 'utf8' });
        if (r.status !== 0) { ctx.stderr.write(`launchctl bootstrap failed: ${r.stderr}\n`); return 1; }
        out(ctx, `Installed ${plistPath} (${DEFAULT_SCHEDULE.map(t => `${String(t.Hour).padStart(2, '0')}:${String(t.Minute).padStart(2, '0')}`).join(', ')})`);
        return 0;
      }
      if (sub === 'uninstall') {
        spawnSync('launchctl', ['bootout', `gui/${String(process.getuid())}`, plistPath]);
        if (existsSync(plistPath)) unlinkSync(plistPath);
        out(ctx, `Removed ${plistPath}`);
        return 0;
      }
      ctx.stderr.write('usage: schedule print | install [--replace-legacy] | uninstall\n');
      return 64;
    }

    default:
      (cmd ? ctx.stderr : ctx.stdout).write(cmd ? `unknown command: ${cmd}\n\n${USAGE}` : USAGE);
      return cmd ? 64 : 0;
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(code => process.exit(code), err => {
    process.stderr.write(`autopilot: ${err?.message ?? err}\n`);
    process.exit(1);
  });
}
