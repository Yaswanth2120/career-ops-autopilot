// autopilot/lib/store.mjs — the autopilot workflow store.
//
// One SQLite file (node:sqlite, built into Node >= 22.13; no dependency) that
// holds workflow state the markdown tracker cannot: per-job stage checkpoints,
// eligibility/fit evidence, an append-only run log, and the application lock
// that makes "apply twice" impossible across restarts.
//
// It does NOT replace data/applications.md. The tracker stays the source of
// truth for applications; a job here links to its tracker row by number.
//
// Every write is idempotent:
//   - upsertJob keys on the canonical URL, so re-ingesting is a no-op.
//   - runStage skips a stage already done for the same input hash.
//   - acquireApplicationLock refuses a job already in progress or submitted.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

export const STAGES = Object.freeze([
  'discovered',
  'eligibility_review',
  'qualified',
  'low_priority',
  'ineligible',
  'resume_generated',
  'awaiting_approval',
  'ready_to_apply',
  'application_in_progress',
  'applied',
  'expired',
  'withdrawn',
]);

// Allowed workflow transitions. Terminal: applied (the tracker takes over),
// ineligible, expired, withdrawn. `expired` and `withdrawn` are reachable from
// any non-terminal stage and are added below.
const TRANSITIONS = {
  discovered: ['eligibility_review'],
  eligibility_review: ['qualified', 'low_priority', 'ineligible'],
  low_priority: ['qualified', 'eligibility_review'],
  qualified: ['resume_generated', 'low_priority', 'eligibility_review'],
  resume_generated: ['awaiting_approval', 'qualified'],
  awaiting_approval: ['ready_to_apply', 'qualified'],
  ready_to_apply: ['application_in_progress', 'awaiting_approval'],
  application_in_progress: ['applied', 'ready_to_apply'],
  ineligible: ['eligibility_review'],
  applied: [],
  expired: [],
  withdrawn: [],
};
for (const [from, to] of Object.entries(TRANSITIONS)) {
  if (!['applied', 'expired', 'withdrawn'].includes(from)) to.push('expired', 'withdrawn');
}

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from]?.includes(to));
}

export function hashInput(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

async function loadDatabaseSync() {
  // node:sqlite still prints an ExperimentalWarning on some Node lines.
  // Silence only that one warning, the same way tracker.mjs does.
  const origEmit = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const text = typeof warning === 'string' ? warning : warning?.message || '';
    if (text.includes('SQLite is an experimental feature')) return;
    return origEmit.call(process, warning, ...args);
  };
  try {
    return (await import('node:sqlite')).DatabaseSync;
  } finally {
    process.emitWarning = origEmit;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id            INTEGER PRIMARY KEY,
  url_key       TEXT NOT NULL UNIQUE,
  url           TEXT NOT NULL,
  apply_url     TEXT,
  company       TEXT,
  title         TEXT,
  location      TEXT,
  source        TEXT,
  posted_at     TEXT,
  discovered_at TEXT NOT NULL,
  stage         TEXT NOT NULL DEFAULT 'discovered',
  eligibility   TEXT,
  fit_score     REAL,
  priority      TEXT,
  tracker_num   INTEGER,
  report_path   TEXT,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stage_results (
  job_id      INTEGER NOT NULL REFERENCES jobs(id),
  stage       TEXT NOT NULL,
  status      TEXT NOT NULL,          -- done | failed
  input_hash  TEXT,
  output_json TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  started_at  TEXT,
  finished_at TEXT,
  PRIMARY KEY (job_id, stage)
);
CREATE TABLE IF NOT EXISTS evidence (
  id         INTEGER PRIMARY KEY,
  job_id     INTEGER NOT NULL REFERENCES jobs(id),
  kind       TEXT NOT NULL,           -- eligibility | fit
  rule_id    TEXT NOT NULL,
  verdict    TEXT NOT NULL,
  quote      TEXT,
  source     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stage_events (
  id       INTEGER PRIMARY KEY,
  job_id   INTEGER NOT NULL REFERENCES jobs(id),
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  reason   TEXT,
  at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  status       TEXT NOT NULL,         -- running | ok | failed | interrupted
  summary_json TEXT
);
CREATE TABLE IF NOT EXISTS app_locks (
  job_id      INTEGER PRIMARY KEY REFERENCES jobs(id),
  state       TEXT NOT NULL,          -- in_progress | submitted
  holder      TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jd_cache (
  job_id     INTEGER PRIMARY KEY REFERENCES jobs(id),
  text       TEXT NOT NULL,
  method     TEXT,
  fetched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS touches (
  id           INTEGER PRIMARY KEY,
  job_id       INTEGER REFERENCES jobs(id),
  tracker_num  INTEGER,
  company      TEXT NOT NULL,
  contact      TEXT,
  contact_type TEXT,
  channel      TEXT NOT NULL,         -- email | linkedin | phone | event | referral | other
  direction    TEXT NOT NULL,         -- out | in
  note         TEXT,
  draft_id     INTEGER,
  at           TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS drafts (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL,          -- followup | thankyou | outreach
  job_id      INTEGER REFERENCES jobs(id),
  tracker_num INTEGER,
  company     TEXT,
  role        TEXT,
  channel     TEXT NOT NULL,
  recipient   TEXT,
  subject     TEXT,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL,          -- pending | approved | rejected | sent | superseded
  dedupe_key  TEXT UNIQUE,
  basis_json  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  sent_at     TEXT
);
CREATE INDEX IF NOT EXISTS drafts_status ON drafts(status);
CREATE INDEX IF NOT EXISTS touches_company ON touches(company);
CREATE INDEX IF NOT EXISTS evidence_job ON evidence(job_id, kind);
CREATE INDEX IF NOT EXISTS jobs_stage ON jobs(stage);
`;

export const TOUCH_CHANNELS = ['email', 'linkedin', 'phone', 'event', 'referral', 'other'];
export const DRAFT_KINDS = ['followup', 'thankyou', 'outreach'];

/**
 * Canonical identity for a posting URL: lowercased host, no fragment, no
 * tracking parameters, no trailing slash. Two spellings of the same posting
 * map to one job.
 */
export function urlKey(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    throw new StoreError('bad_url', `not a URL: ${String(raw).slice(0, 80)}`);
  }
  u.hash = '';
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
  for (const p of [...u.searchParams.keys()]) {
    if (/^(utm_|gh_src|source$|src$|ref$|lever-origin|lever-source)/i.test(p)) u.searchParams.delete(p);
  }
  u.searchParams.sort();
  let s = `${u.protocol}//${u.hostname}${u.pathname.replace(/\/+$/, '')}`;
  const q = u.searchParams.toString();
  if (q) s += `?${q}`;
  return s;
}

export async function openStore(path, { now = () => new Date().toISOString() } = {}) {
  const DatabaseSync = await loadDatabaseSync();
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return new Store(db, now);
}

export function defaultStorePath(dataRoot) {
  return join(dataRoot, 'data', 'autopilot.db');
}

export class Store {
  constructor(db, now) {
    this.db = db;
    this.now = now;
  }

  close() {
    this.db.close();
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ── jobs ──────────────────────────────────────────────────────────

  /** Insert a job, or fill in blank fields of the existing one. */
  upsertJob(job) {
    if (!job?.url) throw new StoreError('bad_job', 'job.url is required');
    const key = urlKey(job.url);
    const at = this.now();
    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM jobs WHERE url_key = ?').get(key);
      if (existing) {
        const fill = {};
        for (const f of ['apply_url', 'company', 'title', 'location', 'source', 'posted_at']) {
          if ((existing[f] == null || existing[f] === '') && job[f]) fill[f] = job[f];
        }
        const cols = Object.keys(fill);
        if (cols.length) {
          this.db.prepare(`UPDATE jobs SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
            .run(...cols.map(c => fill[c]), at, existing.id);
        }
        return { id: existing.id, created: false };
      }
      const r = this.db.prepare(`INSERT INTO jobs
        (url_key, url, apply_url, company, title, location, source, posted_at, discovered_at, stage, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'discovered', ?)`).run(
        key, job.url, job.apply_url ?? null, job.company ?? null, job.title ?? null,
        job.location ?? null, job.source ?? null, job.posted_at ?? null, at, at,
      );
      const id = Number(r.lastInsertRowid);
      this.db.prepare('INSERT INTO stage_events (job_id, from_stage, to_stage, reason, at) VALUES (?, NULL, ?, ?, ?)')
        .run(id, 'discovered', job.source ? `source: ${job.source}` : null, at);
      return { id, created: true };
    });
  }

  getJob(id) {
    return this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) ?? null;
  }

  findJobByUrl(url) {
    return this.db.prepare('SELECT * FROM jobs WHERE url_key = ?').get(urlKey(url)) ?? null;
  }

  listJobs({ stage, limit = 500 } = {}) {
    if (stage) return this.db.prepare('SELECT * FROM jobs WHERE stage = ? ORDER BY id LIMIT ?').all(stage, limit);
    return this.db.prepare('SELECT * FROM jobs ORDER BY id LIMIT ?').all(limit);
  }

  updateJob(id, fields) {
    const allowed = ['apply_url', 'eligibility', 'fit_score', 'priority', 'tracker_num', 'report_path', 'company', 'title', 'location', 'posted_at'];
    const cols = Object.keys(fields).filter(k => allowed.includes(k));
    if (!cols.length) return;
    this.db.prepare(`UPDATE jobs SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...cols.map(c => fields[c] ?? null), this.now(), id);
  }

  /** Move a job to a new workflow stage; refuses transitions not in the map. */
  setStage(id, to, reason = null) {
    if (!STAGES.includes(to)) throw new StoreError('bad_stage', `unknown stage: ${to}`);
    return this.tx(() => {
      const job = this.getJob(id);
      if (!job) throw new StoreError('no_job', `no job ${id}`);
      if (job.stage === to) return false;
      if (!canTransition(job.stage, to)) {
        throw new StoreError('bad_transition', `cannot move job ${id} from ${job.stage} to ${to}`);
      }
      const at = this.now();
      this.db.prepare('UPDATE jobs SET stage = ?, updated_at = ? WHERE id = ?').run(to, at, id);
      this.db.prepare('INSERT INTO stage_events (job_id, from_stage, to_stage, reason, at) VALUES (?, ?, ?, ?, ?)')
        .run(id, job.stage, to, reason, at);
      return true;
    });
  }

  /**
   * The candidate applied through a path the workflow did not drive (the web
   * UI, the ATS directly, another tool). Jumps to `applied` from any stage
   * except a terminal one, logs why, and locks the job permanently.
   */
  recordExternalApplied(id, reason) {
    return this.tx(() => {
      const job = this.getJob(id);
      if (!job) throw new StoreError('no_job', `no job ${id}`);
      if (job.stage === 'applied') return false;
      const at = this.now();
      this.db.prepare("UPDATE jobs SET stage = 'applied', updated_at = ? WHERE id = ?").run(at, id);
      this.db.prepare('INSERT INTO stage_events (job_id, from_stage, to_stage, reason, at) VALUES (?, ?, ?, ?, ?)')
        .run(id, job.stage, 'applied', reason, at);
      this.db.prepare(`INSERT INTO app_locks (job_id, state, holder, acquired_at, updated_at) VALUES (?, 'submitted', 'external', ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET state='submitted', updated_at=excluded.updated_at`).run(id, at, at);
      return true;
    });
  }

  history(id) {
    return this.db.prepare('SELECT from_stage, to_stage, reason, at FROM stage_events WHERE job_id = ? ORDER BY id').all(id);
  }

  // ── stage checkpoints ─────────────────────────────────────────────

  stageResult(jobId, stage) {
    const row = this.db.prepare('SELECT * FROM stage_results WHERE job_id = ? AND stage = ?').get(jobId, stage);
    if (!row) return null;
    return { ...row, output: row.output_json ? JSON.parse(row.output_json) : null };
  }

  /**
   * Run `fn` for (job, stage) unless it already succeeded for the same input.
   * Failures are recorded and retried on the next call until maxAttempts.
   * Returns { status: 'done' | 'skipped' | 'failed' | 'exhausted', output, error }.
   */
  async runStage(jobId, stage, input, fn, { maxAttempts = 3 } = {}) {
    const inputHash = hashInput(input);
    const prev = this.stageResult(jobId, stage);
    if (prev?.status === 'done' && prev.input_hash === inputHash) {
      return { status: 'skipped', output: prev.output };
    }
    const sameInputFailures = prev?.status === 'failed' && prev.input_hash === inputHash ? prev.attempts : 0;
    if (sameInputFailures >= maxAttempts) {
      return { status: 'exhausted', output: null, error: prev.error };
    }
    const startedAt = this.now();
    try {
      const output = await fn();
      this.db.prepare(`INSERT INTO stage_results (job_id, stage, status, input_hash, output_json, attempts, error, started_at, finished_at)
        VALUES (?, ?, 'done', ?, ?, ?, NULL, ?, ?)
        ON CONFLICT(job_id, stage) DO UPDATE SET status='done', input_hash=excluded.input_hash,
          output_json=excluded.output_json, attempts=excluded.attempts, error=NULL,
          started_at=excluded.started_at, finished_at=excluded.finished_at`)
        .run(jobId, stage, inputHash, JSON.stringify(output ?? null), sameInputFailures + 1, startedAt, this.now());
      return { status: 'done', output };
    } catch (err) {
      const message = String(err?.message ?? err).slice(0, 500);
      this.db.prepare(`INSERT INTO stage_results (job_id, stage, status, input_hash, output_json, attempts, error, started_at, finished_at)
        VALUES (?, ?, 'failed', ?, NULL, ?, ?, ?, ?)
        ON CONFLICT(job_id, stage) DO UPDATE SET status='failed', input_hash=excluded.input_hash,
          attempts=excluded.attempts, error=excluded.error, started_at=excluded.started_at, finished_at=excluded.finished_at`)
        .run(jobId, stage, inputHash, sameInputFailures + 1, message, startedAt, this.now());
      return { status: 'failed', output: null, error: message };
    }
  }

  failedStages() {
    return this.db.prepare(`SELECT s.job_id, s.stage, s.attempts, s.error, j.company, j.title
      FROM stage_results s JOIN jobs j ON j.id = s.job_id WHERE s.status = 'failed' ORDER BY s.finished_at`).all();
  }

  /** Clear a failed checkpoint so the next run retries it from attempt 1. */
  resetStage(jobId, stage) {
    this.db.prepare("DELETE FROM stage_results WHERE job_id = ? AND stage = ? AND status = 'failed'").run(jobId, stage);
  }

  // ── evidence ──────────────────────────────────────────────────────

  /** Replace the evidence of one kind for a job (a re-screen supersedes it). */
  replaceEvidence(jobId, kind, items) {
    const at = this.now();
    this.tx(() => {
      this.db.prepare('DELETE FROM evidence WHERE job_id = ? AND kind = ?').run(jobId, kind);
      const ins = this.db.prepare('INSERT INTO evidence (job_id, kind, rule_id, verdict, quote, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const e of items) {
        if (!e.source) throw new StoreError('bad_evidence', `evidence ${e.rule_id} has no source`);
        ins.run(jobId, kind, e.rule_id, e.verdict, e.quote ?? null, e.source, at);
      }
    });
  }

  evidence(jobId, kind) {
    return this.db.prepare('SELECT rule_id, verdict, quote, source, created_at FROM evidence WHERE job_id = ? AND kind = ? ORDER BY id')
      .all(jobId, kind);
  }

  // ── application lock (duplicate prevention) ───────────────────────

  /**
   * Claim the right to work on an application. Refused when another holder is
   * mid-application or when the application was already submitted. A stale
   * in_progress lock (crashed session) is taken over only after `staleMs`.
   */
  acquireApplicationLock(jobId, holder, { staleMs = 2 * 60 * 60 * 1000 } = {}) {
    return this.tx(() => {
      const at = this.now();
      const lock = this.db.prepare('SELECT * FROM app_locks WHERE job_id = ?').get(jobId);
      if (!lock) {
        this.db.prepare("INSERT INTO app_locks (job_id, state, holder, acquired_at, updated_at) VALUES (?, 'in_progress', ?, ?, ?)")
          .run(jobId, holder, at, at);
        return { ok: true };
      }
      if (lock.state === 'submitted') return { ok: false, reason: 'already_submitted', since: lock.updated_at };
      if (lock.holder === holder) return { ok: true, resumed: true };
      const age = Date.parse(at) - Date.parse(lock.updated_at);
      if (Number.isFinite(age) && age >= staleMs) {
        this.db.prepare('UPDATE app_locks SET holder = ?, acquired_at = ?, updated_at = ? WHERE job_id = ?').run(holder, at, at, jobId);
        return { ok: true, tookOverFrom: lock.holder };
      }
      return { ok: false, reason: 'in_progress', holder: lock.holder };
    });
  }

  releaseApplicationLock(jobId, holder) {
    this.db.prepare("DELETE FROM app_locks WHERE job_id = ? AND holder = ? AND state = 'in_progress'").run(jobId, holder);
  }

  /** Record that the candidate submitted. Permanent: the job can never be locked again. */
  markSubmitted(jobId, holder) {
    const at = this.now();
    this.db.prepare(`INSERT INTO app_locks (job_id, state, holder, acquired_at, updated_at) VALUES (?, 'submitted', ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET state='submitted', holder=excluded.holder, updated_at=excluded.updated_at`)
      .run(jobId, holder, at, at);
  }

  applicationLock(jobId) {
    return this.db.prepare('SELECT * FROM app_locks WHERE job_id = ?').get(jobId) ?? null;
  }

  // ── JD cache (one copy per job; later stages reuse it) ────────────

  saveJd(jobId, text, method = null) {
    this.db.prepare(`INSERT INTO jd_cache (job_id, text, method, fetched_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET text = excluded.text, method = excluded.method, fetched_at = excluded.fetched_at`)
      .run(jobId, text, method, this.now());
  }

  getJd(jobId) {
    return this.db.prepare('SELECT text, method, fetched_at FROM jd_cache WHERE job_id = ?').get(jobId) ?? null;
  }

  // ── networking log ────────────────────────────────────────────────

  addTouch({ jobId = null, trackerNum = null, company, contact = null, contactType = null, channel, direction = 'out', note = null, draftId = null, at = null }) {
    if (!company) throw new StoreError('bad_touch', 'company is required');
    if (!TOUCH_CHANNELS.includes(channel)) throw new StoreError('bad_touch', `channel must be one of ${TOUCH_CHANNELS.join(', ')}`);
    if (!['out', 'in'].includes(direction)) throw new StoreError('bad_touch', 'direction must be out or in');
    const r = this.db.prepare(`INSERT INTO touches (job_id, tracker_num, company, contact, contact_type, channel, direction, note, draft_id, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(jobId, trackerNum, company, contact, contactType, channel, direction, note, draftId, at ?? this.now());
    return Number(r.lastInsertRowid);
  }

  /** Touches for a job, a tracker row, or a company (case-insensitive), newest first. */
  touches({ jobId = null, trackerNum = null, company = null, limit = 200 } = {}) {
    const where = [];
    const args = [];
    if (jobId != null) { where.push('job_id = ?'); args.push(jobId); }
    if (trackerNum != null) { where.push('tracker_num = ?'); args.push(trackerNum); }
    if (company) { where.push('lower(company) = lower(?)'); args.push(company); }
    const sql = `SELECT * FROM touches ${where.length ? `WHERE ${where.join(' OR ')}` : ''} ORDER BY at DESC, id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, limit);
  }

  // ── drafts (approval queue for messages; never sent from here) ────

  /**
   * Create a draft unless one with the same dedupe key already exists.
   * Returns { id, created }.
   */
  createDraft({ kind, jobId = null, trackerNum = null, company = null, role = null, channel, recipient = null, subject = null, body, dedupeKey = null, basis = null }) {
    if (!DRAFT_KINDS.includes(kind)) throw new StoreError('bad_draft', `kind must be one of ${DRAFT_KINDS.join(', ')}`);
    if (!body || !String(body).trim()) throw new StoreError('bad_draft', 'body is required');
    return this.tx(() => {
      if (dedupeKey) {
        const existing = this.db.prepare('SELECT id FROM drafts WHERE dedupe_key = ?').get(dedupeKey);
        if (existing) return { id: existing.id, created: false };
      }
      const at = this.now();
      const r = this.db.prepare(`INSERT INTO drafts (kind, job_id, tracker_num, company, role, channel, recipient, subject, body, status, dedupe_key, basis_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
        .run(kind, jobId, trackerNum, company, role, channel, recipient, subject, body, dedupeKey, basis == null ? null : JSON.stringify(basis), at, at);
      return { id: Number(r.lastInsertRowid), created: true };
    });
  }

  getDraft(id) {
    const d = this.db.prepare('SELECT * FROM drafts WHERE id = ?').get(id);
    return d ? { ...d, basis: d.basis_json ? JSON.parse(d.basis_json) : null } : null;
  }

  listDrafts({ status = null, limit = 200 } = {}) {
    const rows = status
      ? this.db.prepare('SELECT * FROM drafts WHERE status = ? ORDER BY id LIMIT ?').all(status, limit)
      : this.db.prepare('SELECT * FROM drafts ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map(d => ({ ...d, basis: d.basis_json ? JSON.parse(d.basis_json) : null }));
  }

  /** Edit a pending or approved draft; an edit sends it back to pending review. */
  editDraft(id, { subject, body, recipient }) {
    const d = this.getDraft(id);
    if (!d) throw new StoreError('no_draft', `no draft #${id}`);
    if (!['pending', 'approved'].includes(d.status)) throw new StoreError('bad_transition', `draft #${id} is ${d.status}`);
    this.db.prepare("UPDATE drafts SET subject = ?, body = ?, recipient = ?, status = 'pending', updated_at = ? WHERE id = ?")
      .run(subject ?? d.subject, body ?? d.body, recipient ?? d.recipient, this.now(), id);
  }

  /** pending → approved | rejected; approved → sent (the user sent it themselves) | rejected. */
  setDraftStatus(id, status) {
    const d = this.getDraft(id);
    if (!d) throw new StoreError('no_draft', `no draft #${id}`);
    const allowed = { pending: ['approved', 'rejected', 'superseded'], approved: ['sent', 'rejected', 'pending', 'superseded'] };
    if (!(allowed[d.status] ?? []).includes(status)) throw new StoreError('bad_transition', `draft #${id}: ${d.status} → ${status} is not allowed`);
    const at = this.now();
    this.db.prepare('UPDATE drafts SET status = ?, updated_at = ?, sent_at = CASE WHEN ? = \'sent\' THEN ? ELSE sent_at END WHERE id = ?')
      .run(status, at, status, at, id);
    return { ...d, status };
  }

  draftCounts() {
    return Object.fromEntries(this.db.prepare('SELECT status, COUNT(*) AS n FROM drafts GROUP BY status').all().map(r => [r.status, r.n]));
  }

  // ── runs and settings ─────────────────────────────────────────────

  startRun(kind) {
    const r = this.db.prepare("INSERT INTO runs (kind, started_at, status) VALUES (?, ?, 'running')").run(kind, this.now());
    return Number(r.lastInsertRowid);
  }

  finishRun(id, status, summary = null) {
    this.db.prepare('UPDATE runs SET finished_at = ?, status = ?, summary_json = ? WHERE id = ?')
      .run(this.now(), status, summary == null ? null : JSON.stringify(summary), id);
  }

  /** Runs left `running` by a crash are marked interrupted on the next start. */
  markInterruptedRuns() {
    return Number(this.db.prepare("UPDATE runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
      .run(this.now()).changes);
  }

  recentRuns(limit = 20) {
    return this.db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit)
      .map(r => ({ ...r, summary: r.summary_json ? JSON.parse(r.summary_json) : null }));
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  setSetting(key, value) {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  stageCounts() {
    return Object.fromEntries(this.db.prepare('SELECT stage, COUNT(*) AS n FROM jobs GROUP BY stage').all().map(r => [r.stage, r.n]));
  }
}
