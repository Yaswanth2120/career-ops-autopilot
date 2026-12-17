// autopilot/lib/analytics.mjs — funnel analytics and the daily digest.
//
// Pure functions over the workflow store plus parsed tracker rows. No network,
// no model calls. Rates on small samples are reported with their counts and a
// warning, never as conclusions.

import { existsSync, readdirSync } from 'node:fs';
import { localToday } from '../../lib/local-today.mjs';

// Tracker statuses (templates/states.yml labels), grouped by how far an
// application got. Rejected/Discarded/SKIP say nothing about how far it got,
// so the store's submitted lock decides whether those rows were applications.
const APPLIED_PLUS = new Set(['applied', 'responded', 'assessment', 'interview', 'offer', 'hired']);
const HEARD_BACK = new Set(['responded', 'assessment', 'interview', 'offer', 'hired']);
const INTERVIEWED = new Set(['interview', 'offer', 'hired']);
const OFFERED = new Set(['offer', 'hired']);
export const SMALL_SAMPLE = 10;

const norm = s => String(s ?? '').trim().toLowerCase();

/** Collapse hostnames into ATS families so the source table stays readable. */
export function sourceFamily(source) {
  const s = norm(source);
  if (!s) return 'unknown';
  if (s.startsWith('github:')) return s; // github:<owner/repo> is already a channel
  const families = [
    [/icims/, 'icims'], [/myworkdayjobs|workday/, 'workday'], [/oraclecloud/, 'oracle'], [/workable/, 'workable'],
    [/rippling/, 'rippling'], [/bamboohr/, 'bamboohr'], [/jibeapply/, 'jibe'], [/greenhouse/, 'greenhouse'],
    [/lever/, 'lever'], [/ashby/, 'ashby'], [/smartrecruiters/, 'smartrecruiters'], [/successfactors/, 'successfactors'],
  ];
  for (const [re, name] of families) if (re.test(s)) return name;
  if (['amazon', 'google', 'microsoft', 'linkedin', 'wellfound'].includes(s)) return s;
  return 'company site';
}

/** One job's outcome, from the store and its linked tracker row. */
export function outcomeOf(job, trackerRow, submitted) {
  const status = norm(trackerRow?.status);
  const applied = submitted || APPLIED_PLUS.has(status) || job.stage === 'applied';
  return {
    applied,
    heard_back: applied && (HEARD_BACK.has(status) || status === 'rejected'),
    interview: INTERVIEWED.has(status),
    offer: OFFERED.has(status),
    rejected: applied && status === 'rejected',
  };
}

const blankRow = key => ({ key, discovered: 0, eligible: 0, high: 0, review: 0, prepared: 0, approved: 0, applied: 0, heard_back: 0, interview: 0, offer: 0, rejected: 0 });
const PREPARED = new Set(['awaiting_approval', 'ready_to_apply', 'application_in_progress', 'applied']);
const APPROVED = new Set(['ready_to_apply', 'application_in_progress', 'applied']);

function addTo(row, job, o, evaluated) {
  row.discovered++;
  if (job.eligibility && job.eligibility !== 'explicitly_ineligible') row.eligible++;
  if (job.priority === 'high') row.high++;
  if (job.priority === 'review') row.review++;
  if (PREPARED.has(job.stage) || evaluated) row.prepared++;
  if (APPROVED.has(job.stage)) row.approved++;
  for (const k of ['applied', 'heard_back', 'interview', 'offer', 'rejected']) if (o[k]) row[k]++;
}

const rate = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

/**
 * @param {import('./store.mjs').Store} store
 * @param {object[]} trackerRows   precheck-duplicate.loadTrackerRows output
 * @param {{ since?: string, today?: string }} [o]
 */
export function computeAnalytics(store, trackerRows = [], { since = null, today = localToday() } = {}) {
  const byNum = new Map(trackerRows.map(r => [Number(r.num), r]));
  const submitted = new Set(store.db.prepare("SELECT job_id FROM app_locks WHERE state = 'submitted'").all().map(r => r.job_id));
  const stageRows = store.db.prepare("SELECT job_id, stage, status, output_json FROM stage_results WHERE stage IN ('evaluate', 'cv_pdf') AND status = 'done'").all();
  const evaluated = new Set();
  const cvVersion = new Map();
  let costUsd = 0;
  let paidRuns = 0;
  for (const r of stageRows) {
    const out = r.output_json ? JSON.parse(r.output_json) : {};
    if (r.stage === 'evaluate') evaluated.add(r.job_id);
    if (r.stage === 'cv_pdf') cvVersion.set(r.job_id, out.cv_version ?? 'unrecorded');
    if (typeof out.costUsd === 'number') { costUsd += out.costUsd; paidRuns++; }
  }

  let jobs = store.listJobs({ limit: 100000 });
  if (since) jobs = jobs.filter(j => String(j.discovered_at).slice(0, 10) >= since);

  const tables = { source: new Map(), family: new Map(), priority: new Map(), eligibility: new Map(), resume: new Map() };
  const bump = (table, key, job, o, ev) => {
    if (!tables[table].has(key)) tables[table].set(key, blankRow(key));
    addTo(tables[table].get(key), job, o, ev);
  };
  const totals = blankRow('all');
  const linkedNums = new Set();
  for (const j of jobs) {
    const row = j.tracker_num != null ? byNum.get(Number(j.tracker_num)) : null;
    if (row) linkedNums.add(Number(row.num));
    const o = outcomeOf(j, row, submitted.has(j.id));
    const ev = evaluated.has(j.id);
    addTo(totals, j, o, ev);
    bump('source', j.source ?? 'unknown', j, o, ev);
    bump('family', sourceFamily(j.source), j, o, ev);
    bump('priority', j.priority ?? 'unranked', j, o, ev);
    bump('eligibility', j.eligibility ?? 'unscreened', j, o, ev);
    if (o.applied) bump('resume', cvVersion.get(j.id) ?? 'not autopilot-generated', j, o, ev);
  }

  // Tracker rows that never went through autopilot (manual evaluations).
  const manual = blankRow('manual (tracker only)');
  if (!since) {
    for (const r of trackerRows) {
      if (linkedNums.has(Number(r.num))) continue;
      const o = outcomeOf({ stage: null }, r, false);
      manual.discovered++;
      manual.prepared++;
      for (const k of ['applied', 'heard_back', 'interview', 'offer', 'rejected']) if (o[k]) manual[k]++;
    }
  }

  const withRates = r => ({ ...r, response_rate: rate(r.heard_back, r.applied), interview_rate: rate(r.interview, r.applied), small_sample: r.applied < SMALL_SAMPLE });
  const sorted = m => [...m.values()].sort((a, b) => b.applied - a.applied || b.high - a.high || b.discovered - a.discovered).map(withRates);

  const blockers = store.db.prepare("SELECT rule_id, COUNT(DISTINCT job_id) AS n FROM evidence WHERE kind = 'eligibility' AND verdict = 'blocker' GROUP BY rule_id ORDER BY n DESC").all().map(r => ({ rule_id: r.rule_id, n: r.n }));
  const runs = store.db.prepare("SELECT kind, status, COUNT(*) AS n FROM runs WHERE started_at >= ? GROUP BY kind, status ORDER BY kind").all(isoDaysAgo(today, 14)).map(r => ({ kind: r.kind, status: r.status, n: r.n }));

  return {
    generated: today,
    since,
    totals: withRates(totals),
    manual: manual.discovered ? withRates(manual) : null,
    by_family: sorted(tables.family),
    by_source: sorted(tables.source),
    by_priority: sorted(tables.priority),
    by_eligibility: sorted(tables.eligibility),
    by_resume_version: sorted(tables.resume),
    eligibility_blockers: blockers,
    runs_14d: runs,
    cost: { usd: Math.round(costUsd * 100) / 100, paid_runs: paidRuns },
    drafts: store.draftCounts(),
    touches: store.db.prepare('SELECT COUNT(*) AS n FROM touches').get().n,
    note: totals.applied < SMALL_SAMPLE
      ? `Only ${totals.applied} application(s) so far: rates are shown with counts and are not meaningful yet.`
      : null,
  };
}

function isoDaysAgo(today, days) {
  const d = new Date(`${today}T00:00:00`);
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

/** Plain-text report for the terminal. */
export function formatAnalytics(a) {
  const pct = (v) => (v == null ? '  -  ' : `${String(v).padStart(4)}%`);
  const head = `${'key'.padEnd(30)} ${'found'.padStart(5)} ${'elig'.padStart(5)} ${'high'.padStart(5)} ${'prep'.padStart(5)} ${'appl'.padStart(5)} ${'resp'.padStart(5)} ${'intv'.padStart(5)}  resp%  intv%`;
  const line = r => `${String(r.key).slice(0, 30).padEnd(30)} ${String(r.discovered).padStart(5)} ${String(r.eligible).padStart(5)} ${String(r.high).padStart(5)} ${String(r.prepared).padStart(5)} ${String(r.applied).padStart(5)} ${String(r.heard_back).padStart(5)} ${String(r.interview).padStart(5)}  ${pct(r.response_rate)}  ${pct(r.interview_rate)}`;
  const out = [`Analytics (${a.generated}${a.since ? `, jobs found since ${a.since}` : ''})`, ''];
  if (a.note) out.push(`Note: ${a.note}`, '');
  const section = (title, rows) => { if (!rows.length) return; out.push(title, head, ...rows.map(line), ''); };
  section('Funnel by ATS / channel', a.by_family);
  section('By fit priority', a.by_priority);
  section('By eligibility class', a.by_eligibility);
  section('By resume version (applications only)', a.by_resume_version);
  out.push('Total', head, line(a.totals));
  if (a.manual) out.push(line(a.manual));
  out.push('');
  if (a.eligibility_blockers.length) out.push(`Eligibility blockers: ${a.eligibility_blockers.map(b => `${b.rule_id} ${b.n}`).join(' · ')}`);
  out.push(`Model spend recorded: $${a.cost.usd.toFixed(2)} over ${a.cost.paid_runs} paid step(s)`);
  out.push(`Drafts: ${Object.entries(a.drafts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'} · networking touches: ${a.touches}`);
  if (a.runs_14d.length) out.push(`Runs (14 days): ${a.runs_14d.map(r => `${r.kind} ${r.status} ${r.n}`).join(' · ')}`);
  return out.join('\n');
}

// ── digest ─────────────────────────────────────────────────────────

/** Markdown files directly in interview-prep/ (one level; not a tree walk). */
export function listPrepFiles(dir) {
  return existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.md')) : [];
}

export const slug = s => norm(s).normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Build the daily digest.
 *
 * @param {object} o
 * @param {import('./store.mjs').Store} o.store
 * @param {object[]} o.trackerRows
 * @param {string[]} o.prepFiles            basenames in interview-prep/
 * @param {number} o.replyCandidates        entries in data/reply-candidates.json
 * @param {number} o.unverifiedAnswers
 * @param {string|null} o.lastDigestAt      ISO time of the previous digest
 * @param {string} o.nowIso
 * @param {number} [o.staleHours]           a cycle older than this is a schedule warning
 */
export function buildDigest({ store, trackerRows = [], prepFiles = [], replyCandidates = 0, unverifiedAnswers = 0, lastDigestAt = null, nowIso, staleHours = 30 }) {
  const needs = [];
  const awaiting = store.listJobs({ stage: 'awaiting_approval', limit: 1000 });
  if (awaiting.length) needs.push(`${awaiting.length} prepared job(s) await approval: node autopilot/cli.mjs queue`);
  const ready = store.listJobs({ stage: 'ready_to_apply', limit: 1000 });
  if (ready.length) needs.push(`${ready.length} approved job(s) ready to apply: node autopilot/cli.mjs apply <#>`);
  const dc = store.draftCounts();
  if (dc.pending) needs.push(`${dc.pending} message draft(s) to review: node autopilot/cli.mjs drafts`);
  if (dc.approved) needs.push(`${dc.approved} approved draft(s) not yet recorded as sent: send them, then drafts sent <id>`);
  if (replyCandidates) needs.push(`${replyCandidates} email reply candidate(s) on file: node autopilot/cli.mjs replies review`);
  const failed = store.failedStages();
  if (failed.length) needs.push(`${failed.length} failed stage(s): node autopilot/cli.mjs failed`);
  if (unverifiedAnswers) needs.push(`${unverifiedAnswers} unverified answer-bank entries: node autopilot/cli.mjs answers list`);

  // Interview-prep triggers: a row in Interview with no prep file for its company.
  const prepSlugs = prepFiles.map(f => f.toLowerCase());
  const interviews = trackerRows.filter(r => norm(r.status) === 'interview').map(r => {
    const s = slug(r.company);
    const prepared = s && prepSlugs.some(f => f.startsWith(`${s}-`) || f === `${s}.md`);
    return { num: r.num, company: r.company, role: r.role, prepared };
  });
  for (const i of interviews.filter(x => !x.prepared)) needs.push(`Interview with ${i.company} (#${i.num}) has no prep file: /career-ops interview-prep ${i.company}`);

  // Schedule health from the run log.
  const lastCycle = store.db.prepare("SELECT started_at, status FROM runs WHERE kind IN ('run', 'cycle') ORDER BY id DESC LIMIT 1").get();
  const ageH = lastCycle ? (Date.parse(nowIso) - Date.parse(lastCycle.started_at)) / 3.6e6 : null;
  const scheduleWarning = ageH == null
    ? 'No discovery run recorded yet.'
    : ageH > staleHours ? `Last discovery run was ${Math.round(ageH)} h ago; scheduled runs may be failing (data/logs/launchd-cycle.err).` : null;
  if (scheduleWarning) needs.push(scheduleWarning);

  const since = lastDigestAt ?? new Date(Date.parse(nowIso) - 24 * 3.6e6).toISOString();
  const fresh = store.db.prepare(`SELECT id, company, title, fit_score, eligibility FROM jobs
    WHERE priority = 'high' AND eligibility != 'explicitly_ineligible' AND stage = 'qualified' AND discovered_at > ?
    ORDER BY fit_score DESC LIMIT 15`).all(since);

  return { at: nowIso, since, needs, fresh, interviews, counts: store.stageCounts(), drafts: dc, actionable: needs.length > 0 || fresh.length > 0 };
}

export function formatDigest(d, today) {
  const out = [`# career-ops digest ${today}`, ''];
  out.push('## Needs you', '');
  out.push(...(d.needs.length ? d.needs.map(n => `- ${n}`) : ['- Nothing right now.']), '');
  out.push(`## New high-priority jobs since ${d.since.slice(0, 16).replace('T', ' ')} UTC`, '');
  out.push(...(d.fresh.length ? d.fresh.map(j => `- #${j.id} ${j.fit_score} ${j.company ?? '?'} | ${j.title ?? '?'}${j.eligibility === 'requires_verification' ? ' (verify visa terms)' : ''}`) : ['- None.']), '');
  if (d.interviews.length) {
    out.push('## Interviews', '');
    for (const i of d.interviews) out.push(`- #${i.num} ${i.company} | ${i.role}: ${i.prepared ? 'prep file exists' : 'no prep file yet'}`);
    out.push('');
  }
  out.push('## Pipeline', '', `- ${Object.entries(d.counts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'empty'}`, '');
  return out.join('\n');
}
