// autopilot/lib/stages.mjs — workflow stages that run against the store.
//
// ingest: pending rows of data/pipeline.md → jobs (idempotent by URL)
// screen: fetch JD → H-1B history → eligibility classifier → evidence + stage
//
// External effects (network, subprocess) are injected so tests run offline.

import { readFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { screenEligibility, RULESET_VERSION } from './eligibility.mjs';
import { scoreFit, SCORE_VERSION } from './fit-score.mjs';
import { hashInput } from './store.mjs';
import { localToday } from '../../lib/local-today.mjs';

/** Parse `- [ ] url | company | title | location | comp | label: value ...` lines. */
export function parsePendingRows(markdown) {
  const rows = [];
  for (const line of String(markdown).split('\n')) {
    if (!line.startsWith('- [ ] ')) continue;
    const cells = line.slice(6).split(' | ').map(c => c.trim());
    const url = cells[0];
    if (!/^https?:\/\//i.test(url)) continue;
    const positional = [];
    const labels = {};
    for (const c of cells.slice(1)) {
      const m = c.match(/^(posted|trust|yrs|note|rank):\s*(.*)$/);
      if (m) labels[m[1]] = m[2];
      else positional.push(c);
    }
    rows.push({ url, company: positional[0] || null, title: positional[1] || null, location: positional[2] || null, comp: positional[3] || null, posted_at: labels.posted || null, yrs: labels.yrs || null });
  }
  return rows;
}

function sourceOf(url) {
  const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  const known = [
    [/greenhouse\.io$/, 'greenhouse'], [/ashbyhq\.com$/, 'ashby'], [/lever\.co$/, 'lever'],
    [/myworkdayjobs\.com$/, 'workday'], [/smartrecruiters\.com$/, 'smartrecruiters'],
    [/amazon\.jobs$/, 'amazon'], [/google\.com$/, 'google'], [/microsoft\.com$/, 'microsoft'],
    [/linkedin\.com$/, 'linkedin'], [/wellfound\.com$/, 'wellfound'],
  ];
  for (const [re, name] of known) if (re.test(host)) return name;
  return host || 'unknown';
}

export function ingest(store, pipelinePath) {
  if (!existsSync(pipelinePath)) return { seen: 0, created: 0 };
  const rows = parsePendingRows(readFileSync(pipelinePath, 'utf8'));
  let created = 0;
  for (const r of rows) {
    const res = store.upsertJob({ url: r.url, company: r.company, title: r.title, location: r.location, posted_at: r.posted_at, source: sourceOf(r.url) });
    if (res.created) created++;
  }
  return { seen: rows.length, created };
}

/**
 * Company → DOL filing entity, from the `| # | Company | DOL filing entity |`
 * tables in data/target-companies*.md. A bare brand name can resolve to an
 * unrelated small filer ("Microsoft" → 0 LCAs); the recorded legal name
 * ("Microsoft Corporation") does not.
 */
export function loadEntityMap(files) {
  const map = new Map();
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/^\|\s*\d+\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
      if (m && !/^company$/i.test(m[1])) map.set(m[1].toLowerCase(), m[2]);
    }
  }
  return map;
}

/** Default H-1B lookup: the plugin's own CLI, name passed as an argument (no shell). */
export function pluginSponsorLookup(repoRoot, { timeoutMs = 20000, entityMap = new Map() } = {}) {
  const cache = new Map();
  return rawCompany => {
    if (!rawCompany) return Promise.resolve(null);
    const company = entityMap.get(String(rawCompany).toLowerCase()) ?? rawCompany;
    if (cache.has(company)) return cache.get(company);
    const p = new Promise(resolve => {
      const child = spawn(process.execPath, [join(repoRoot, 'plugins', 'h1b-sponsor', 'check.mjs'), company, '--json'], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      const timer = setTimeout(() => { child.kill('SIGTERM'); resolve(null); }, timeoutMs);
      child.stdout.on('data', d => { out += d; });
      child.on('close', () => {
        clearTimeout(timer);
        try {
          const j = JSON.parse(out);
          resolve(j.found ? { tier: j.friendlinessTier, entity: j.displayName, lcas: j.totals?.n_lca, lastYear: j.totals?.last_year } : { tier: 'none' });
        } catch { resolve(null); }
      });
      child.on('error', () => { clearTimeout(timer); resolve(null); });
    });
    cache.set(company, p);
    return p;
  };
}

/**
 * Screen jobs in `discovered` or `eligibility_review`.
 * deps: { fetchJd(url) → text|null, sponsorLookup(company) → history|null, candidate }
 */
export async function screen(store, deps, { limit = 50, concurrency = 3 } = {}) {
  // Ineligible jobs screened by an older ruleset are re-checked, so a rule
  // fix can release a job a false positive blocked. Listing-metadata blocks
  // (no eligibility stage result) are left alone.
  const stale = store.listJobs({ stage: 'ineligible', limit: 5000 }).filter(j => {
    const out = store.stageResult(j.id, 'eligibility')?.output;
    return out && out.ruleset !== RULESET_VERSION;
  });
  const jobs = [...store.listJobs({ stage: 'discovered', limit }), ...store.listJobs({ stage: 'eligibility_review', limit }), ...stale].slice(0, limit);
  const tally = { screened: 0, skipped: 0, failed: 0, closed: 0, unreadable: 0, potentially_eligible: 0, requires_verification: 0, explicitly_ineligible: 0 };
  let i = 0;
  async function worker() {
    while (i < jobs.length) {
      const job = jobs[i++];
      // Fetch first: the JD text is part of the stage input, so a changed
      // posting (or a new ruleset) re-screens and an unchanged one is skipped.
      let got = null;
      try { got = await deps.fetchJd(job.url); } catch { got = null; }
      if (typeof got === 'string') got = { text: got };
      if (got?.closed) {
        store.replaceEvidence(job.id, 'eligibility', [{ rule_id: 'posting_closed', verdict: 'closed', quote: got.evidence ?? null, source: job.url }]);
        if (job.stage === 'discovered') store.setStage(job.id, 'eligibility_review', 'screen started');
        store.setStage(job.id, 'expired', `posting closed: ${String(got.evidence ?? '').slice(0, 150)}`);
        tally.closed++;
        continue;
      }
      // A failed fetch falls back to the cached copy: a transient error must
      // not erase evidence an earlier read found.
      const cached = got?.text ? null : store.getJd(job.id);
      const jd = got?.text ?? cached?.text ?? '';
      if (got?.text) store.saveJd(job.id, jd, got.method ?? null);
      const history = await deps.sponsorLookup(job.company);
      const locationOk = deps.locationAllowed && job.location ? deps.locationAllowed(job.location) : null;
      const input = { jd: hashInput(jd), ruleset: RULESET_VERSION, history: history?.tier ?? null, locationOk };
      const r = await store.runStage(job.id, 'eligibility', input, async () => {
        const result = screenEligibility({ jd, candidate: deps.candidate, sponsorHistory: history });
        if (locationOk === false) {
          result.evidence.unshift({ rule_id: 'location_outside_target', verdict: 'concern', label: `Location "${job.location}" is outside your location filter (portals.yml)`, quote: job.location, source: 'posting location' });
          if (result.class === 'potentially_eligible') {
            result.class = 'requires_verification';
            result.summary = `Verify: location "${job.location}" is outside your target`;
          }
        }
        return result;
      });
      if (r.status === 'failed' || r.status === 'exhausted') {
        tally.failed++;
        continue;
      }
      if (r.status === 'skipped') tally.skipped++;
      else tally.screened++;
      const result = r.output;
      tally[result.class]++;
      if (!jd) tally.unreadable++;
      if (r.status === 'done') store.replaceEvidence(job.id, 'eligibility', result.evidence);
      store.updateJob(job.id, { eligibility: result.class });
      if (job.stage === 'discovered') store.setStage(job.id, 'eligibility_review', 'screen started');
      if (job.stage === 'ineligible' && result.class !== 'explicitly_ineligible') store.setStage(job.id, 'eligibility_review', `re-screened with ${RULESET_VERSION}: no blocker`);
      if (result.class === 'explicitly_ineligible') store.setStage(job.id, 'ineligible', result.summary.slice(0, 200));
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return tally;
}

/** Saved contacts per normalized company name, from headerless data/contacts.tsv. */
export function loadContacts(file) {
  const map = new Map();
  if (!existsSync(file)) return map;
  const key = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const [name, company] = line.split('\t');
    if (!name || !company || /^name$/i.test(name)) continue;
    const k = key(company);
    map.set(k, [...(map.get(k) ?? []), name.trim()]);
  }
  return { get: company => map.get(key(company)) ?? [] };
}

/**
 * Rank screened jobs: deterministic fit score → priority → stage.
 * deps: { cv, candidate: {years, roles}, contacts: {get(company)}, weights, thresholds, now, fetchJd? }
 */
export async function rank(store, deps, { limit = 500 } = {}) {
  const jobs = store.listJobs({ stage: 'eligibility_review', limit: 5000 })
    .concat(store.listJobs({ stage: 'qualified', limit: 5000 }), store.listJobs({ stage: 'low_priority', limit: 5000 }))
    .slice(0, limit);
  const tally = { ranked: 0, skipped: 0, high: 0, review: 0, low: 0 };
  const cvHash = hashInput(deps.cv ?? '');
  for (const job of jobs) {
    let jd = store.getJd(job.id)?.text ?? '';
    if (!jd && deps.fetchJd) {
      try {
        const got = await deps.fetchJd(job.url);
        if (got?.text) { jd = got.text; store.saveJd(job.id, jd, got.method ?? null); }
      } catch { /* rank with what we have */ }
    }
    const eligEvidence = store.evidence(job.id, 'eligibility');
    const eligibility = job.eligibility ? { class: job.eligibility, summary: store.stageResult(job.id, 'eligibility')?.output?.summary, evidence: eligEvidence.map(e => ({ verdict: e.verdict, label: e.rule_id })) } : null;
    const contacts = deps.contacts?.get(job.company) ?? [];
    const input = { v: SCORE_VERSION, jd: hashInput(jd), cv: cvHash, title: job.title, posted: job.posted_at, cand: deps.candidate, contacts, weights: deps.weights ?? null, thresholds: deps.thresholds ?? null, elig: job.eligibility, day: deps.now ? localToday(new Date(deps.now)) : null };
    const r = await store.runStage(job.id, 'fit', input, async () =>
      scoreFit({ jd, cv: deps.cv, job, candidate: deps.candidate, contactsAtCompany: contacts, eligibility }, { weights: deps.weights, thresholds: deps.thresholds, now: deps.now }));
    if (r.status !== 'done' && r.status !== 'skipped') continue;
    const fit = r.output;
    if (r.status === 'done') {
      tally.ranked++;
      store.replaceEvidence(job.id, 'fit', fit.evidence.map(e => ({ rule_id: `${e.component}:${e.item}`.slice(0, 120), verdict: e.verdict, quote: e.quote, source: e.source })));
    } else tally.skipped++;
    tally[fit.priority]++;
    store.updateJob(job.id, { fit_score: fit.score, priority: fit.priority });
    const target = fit.priority === 'low' ? 'low_priority' : 'qualified';
    if (job.stage !== target) store.setStage(job.id, target, `fit ${fit.score} (${fit.priority})`);
  }
  return tally;
}

// ── Phase 3: materials ───────────────────────────────────────────────

export const APPLY_LINE = 4.0; // below this career-ops recommends against applying (AGENTS.md)

const scoreNumber = s => {
  const m = String(s ?? '').match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : null;
};

/**
 * Prepare one qualified job's materials: link or run the full evaluation, stop
 * below the apply line, then tailor and render the CV (fact gate in
 * generate-pdf.mjs) and queue it for approval. Each step is checkpointed, so a
 * rerun resumes after the last completed step and never pays twice.
 *
 * deps: {
 *   trackerRows(): rows from precheck-duplicate.loadTrackerRows,
 *   findDuplicates(rows, job): precheck-duplicate.findDuplicateCandidates,
 *   evaluate(job, jdText): → evaluate-worker.runEvaluation result,
 *   cvPdf(reportNum): → cv-worker.runCvPdf result,
 *   cvVersion?(): short hash of cv.md, recorded with the CV for analytics,
 * }
 */
export async function prepareJob(store, jobId, deps, { withPdf = true } = {}) {
  const job = store.getJob(jobId);
  if (!job) return { status: 'error', message: `no job #${jobId}` };
  if (job.stage === 'awaiting_approval' || job.stage === 'ready_to_apply') return { status: 'already_prepared', job };
  if (job.eligibility === 'explicitly_ineligible' || job.stage === 'ineligible') return { status: 'ineligible', message: 'work-authorization blocker; not preparing' };
  if (!['qualified', 'resume_generated'].includes(job.stage)) return { status: 'error', message: `job #${jobId} is ${job.stage}; only qualified jobs are prepared` };
  const cost = { usd: 0, tokens: 0 };
  const addCost = r => { if (typeof r?.costUsd === 'number') cost.usd += r.costUsd; if (typeof r?.tokens === 'number') cost.tokens += r.tokens; };

  // 1. Evaluation: reuse an existing tracker row for the same opening.
  let evaluation = store.stageResult(jobId, 'evaluate')?.status === 'done' ? store.stageResult(jobId, 'evaluate').output : null;
  if (!evaluation) {
    const rows = deps.trackerRows() ?? [];
    const dup = deps.findDuplicates(rows, { company: job.company, title: job.title, url: job.url })
      .find(d => ['url', 'req', 'same-title'].includes(d.reason));
    if (dup) {
      const row = rows.find(r => Number(r.num) === Number(dup.num));
      const r = await store.runStage(jobId, 'evaluate', { linked: dup.num }, async () => ({ ok: true, linked: true, num: String(dup.num).padStart(3, '0'), score: row?.score ?? null, detail: dup.detail, status: dup.status }));
      evaluation = r.output;
    } else {
      const jd = store.getJd(jobId)?.text ?? '';
      const r = await store.runStage(jobId, 'evaluate', { jd: hashInput(jd), url: job.url }, async () => {
        const out = await deps.evaluate(job, jd);
        addCost(out);
        if (!out.ok && !out.gated) throw new Error(out.message);
        return out;
      }, { maxAttempts: 2 });
      if (r.status === 'failed' || r.status === 'exhausted') return { status: 'failed', step: 'evaluate', message: r.error, cost };
      evaluation = r.output;
    }
  }
  if (evaluation.gated) {
    store.replaceEvidence(jobId, 'materials', [{ rule_id: 'evaluation_gated', verdict: 'needs_you', quote: evaluation.message?.slice(0, 300) ?? null, source: 'career-ops evaluation' }]);
    return { status: 'needs_you', message: evaluation.message, cost };
  }
  store.updateJob(jobId, { tracker_num: Number(evaluation.num), report_path: evaluation.reportFile ?? null });
  const score = scoreNumber(evaluation.score);
  if (score != null && score < APPLY_LINE) {
    store.setStage(jobId, 'low_priority', `evaluation ${evaluation.score}: below ${APPLY_LINE}, not worth applying without a specific reason`);
    return { status: 'below_apply_line', score: evaluation.score, num: evaluation.num, cost };
  }
  if (!withPdf) return { status: 'evaluated', score: evaluation.score, num: evaluation.num, cost };

  // 2. Tailored CV PDF (generate-pdf.mjs fact gate decides).
  const pdf = await store.runStage(jobId, 'cv_pdf', { num: evaluation.num }, async () => {
    const out = await deps.cvPdf(evaluation.num);
    addCost(out);
    if (!out.ok) throw new Error(out.message);
    return { ...out, cv_version: deps.cvVersion?.() ?? null };
  }, { maxAttempts: 2 });
  if (pdf.status === 'failed' || pdf.status === 'exhausted') return { status: 'failed', step: 'cv_pdf', message: pdf.error, cost };

  if (store.getJob(jobId).stage === 'qualified') store.setStage(jobId, 'resume_generated', `CV ${pdf.output.pdf}`);
  store.setStage(jobId, 'awaiting_approval', `evaluation ${evaluation.score ?? '?'}, report #${evaluation.num}`);
  return { status: 'awaiting_approval', score: evaluation.score, num: evaluation.num, pdf: pdf.output.pdf, warnings: pdf.output.warnings ?? [], cost };
}

/** Candidate decision on prepared materials. */
export function decide(store, jobId, decision, reason = null) {
  const job = store.getJob(jobId);
  if (!job) throw new Error(`no job #${jobId}`);
  if (job.stage !== 'awaiting_approval') throw new Error(`job #${jobId} is ${job.stage}, not awaiting approval`);
  if (decision === 'approve') store.setStage(jobId, 'ready_to_apply', reason ?? 'approved by candidate');
  else if (decision === 'redo') {
    store.resetStage(jobId, 'cv_pdf');
    store.db.prepare("DELETE FROM stage_results WHERE job_id = ? AND stage = 'cv_pdf'").run(jobId);
    store.setStage(jobId, 'qualified', reason ?? 'candidate asked for new materials');
  } else if (decision === 'skip') {
    store.setStage(jobId, 'qualified', 'candidate skipped');
    store.setStage(jobId, 'low_priority', reason ?? 'candidate skipped');
  } else throw new Error(`unknown decision ${decision}`);
}

// ── Phase 4: application assistance ──────────────────────────────────

// Tracker states that mean the candidate already applied.
const APPLIED_STATES = /^(applied|responded|assessment|interview|offer|hired|rejected)$/i;

/**
 * Get one approved job ready for the candidate to fill and submit.
 * Refuses: not approved, already applied (lock or tracker), posting closed,
 * another session holding the application. On success the job is
 * `application_in_progress` and `holder` owns the lock.
 *
 * deps: { trackerRows(), liveness(url) → 'active'|'closed'|'unknown', holder }
 */
export async function startApplication(store, jobId, deps) {
  const job = store.getJob(jobId);
  if (!job) return { ok: false, reason: 'no_job', message: `no job #${jobId}` };
  const lock = store.applicationLock(jobId);
  if (lock?.state === 'submitted' || job.stage === 'applied') return { ok: false, reason: 'already_applied', message: `#${jobId} was already submitted${lock?.updated_at ? ` (${lock.updated_at.slice(0, 10)})` : ''}; career-ops will not apply twice` };
  if (job.tracker_num != null) {
    const row = (deps.trackerRows() ?? []).find(r => Number(r.num) === Number(job.tracker_num));
    if (row && APPLIED_STATES.test(String(row.status).trim())) {
      store.recordExternalApplied(jobId, `tracker #${row.num} is ${row.status}`);
      return { ok: false, reason: 'already_applied', message: `tracker #${row.num} already says ${row.status}; career-ops will not apply twice` };
    }
  }
  if (!['ready_to_apply', 'application_in_progress'].includes(job.stage)) {
    return { ok: false, reason: 'not_approved', message: `#${jobId} is ${job.stage}; approve its materials first (queue → approve <#>)` };
  }
  const live = await deps.liveness(job.url);
  if (live === 'closed') {
    store.setStage(jobId, 'expired', 'posting closed at apply time');
    return { ok: false, reason: 'closed', message: 'the posting is closed; moved to expired' };
  }
  const got = store.acquireApplicationLock(jobId, deps.holder);
  if (!got.ok) return { ok: false, reason: got.reason, message: got.reason === 'in_progress' ? `another session (${got.holder}) is applying to #${jobId}` : `#${jobId} was already submitted` };
  if (job.stage === 'ready_to_apply') store.setStage(jobId, 'application_in_progress', `apply session ${deps.holder}${live === 'unknown' ? ' (liveness unconfirmed)' : ''}`);
  return { ok: true, job: store.getJob(jobId), liveness: live, resumed: Boolean(got.resumed || got.tookOverFrom) };
}

/**
 * The candidate says they submitted. Writes the tracker through set-status.mjs
 * (canonical, locked) and locks the job permanently.
 * deps: { setStatus(reportNum, state, note) → {ok, message} }
 */
export async function recordApplied(store, jobId, deps, note = null) {
  const job = store.getJob(jobId);
  if (!job) return { ok: false, message: `no job #${jobId}` };
  if (store.applicationLock(jobId)?.state === 'submitted' && job.stage === 'applied') return { ok: true, already: true };
  if (job.tracker_num == null) return { ok: false, message: `#${jobId} has no tracker row; it was never evaluated` };
  const r = await deps.setStatus(job.tracker_num, 'Applied', note ?? 'submitted by candidate (autopilot)');
  if (!r.ok) return { ok: false, message: `set-status.mjs failed: ${r.message}` };
  store.markSubmitted(jobId, 'candidate');
  if (job.stage === 'application_in_progress') store.setStage(jobId, 'applied', note ?? 'candidate submitted');
  else store.recordExternalApplied(jobId, note ?? 'candidate submitted');
  return { ok: true };
}

/** The candidate stopped without submitting. */
export function abandonApplication(store, jobId, holder) {
  const job = store.getJob(jobId);
  if (!job) throw new Error(`no job #${jobId}`);
  if (job.stage !== 'application_in_progress') throw new Error(`#${jobId} is ${job.stage}, not in progress`);
  store.releaseApplicationLock(jobId, holder ?? store.applicationLock(jobId)?.holder);
  store.setStage(jobId, 'ready_to_apply', 'candidate stopped before submitting');
}

/**
 * Keep the store in step with the tracker: a job whose tracker row says it was
 * applied (from any path) is locked; an in-progress session older than
 * `staleMs` with no submission goes back to ready_to_apply.
 */
export function reconcileApplications(store, rows, { staleMs = 2 * 60 * 60 * 1000 } = {}) {
  const tally = { locked: 0, released: 0 };
  const byNum = new Map((rows ?? []).map(r => [Number(r.num), r]));
  for (const job of store.listJobs({ limit: 100000 })) {
    if (job.tracker_num == null || job.stage === 'applied') continue;
    const row = byNum.get(Number(job.tracker_num));
    if (row && APPLIED_STATES.test(String(row.status).trim())) {
      if (store.recordExternalApplied(job.id, `tracker #${row.num} is ${row.status}`)) tally.locked++;
    }
  }
  for (const job of store.listJobs({ stage: 'application_in_progress', limit: 100000 })) {
    const lock = store.applicationLock(job.id);
    const age = Date.parse(store.now()) - Date.parse(lock?.updated_at ?? job.updated_at);
    if (lock?.state !== 'submitted' && age >= staleMs) {
      if (lock) store.releaseApplicationLock(job.id, lock.holder);
      store.setStage(job.id, 'ready_to_apply', 'apply session went stale without a submission');
      tally.released++;
    }
  }
  return tally;
}
