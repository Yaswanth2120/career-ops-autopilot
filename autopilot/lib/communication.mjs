// autopilot/lib/communication.mjs — Phase 5 orchestration: replies, follow-ups, networking.
//
// Every function takes its I/O as arguments so tests run without Gmail, the
// tracker, or the repo's locks. Nothing here sends a message or changes a
// tracker status: reply proposals go through reply-watch.mjs (which asks
// before every status change), and drafts wait for the user's approval.

import { fetchReplyCandidates, mergeCandidates } from './gmail.mjs';
import { draftForEntry, appendFollowupRow, CHANNEL_LABEL } from './followups.mjs';

const SEEN_KEY = 'gmail.seen_ids';
const SEEN_CAP = 5000;

/**
 * Pull matched replies from Gmail into the reply-candidates file.
 *
 * @param {object} o
 * @param {import('./store.mjs').Store} o.store
 * @param {object} o.creds
 * @param {Function} o.fetchFn
 * @param {Function} o.match            (candidate) → reply-matcher result
 * @param {Function} o.readCandidates   () → existing array
 * @param {Function} o.writeCandidates  async (array) → void (callers lock + write atomically)
 * @param {number} [o.days]
 */
export async function ingestReplies({ store, creds, fetchFn, match, readCandidates, writeCandidates, days = 14, maxMessages = 150 }) {
  const seenList = store.getSetting(SEEN_KEY, []);
  const seen = new Set(seenList);
  const { candidates, tally } = await fetchReplyCandidates({ creds, fetchFn, seen, match, days, maxMessages });
  let added = 0;
  if (candidates.length) {
    const r = mergeCandidates(readCandidates(), candidates);
    added = r.added;
    if (added) await writeCandidates(r.merged);
  }
  // Keep the newest ids; Gmail's newer_than window makes older ones irrelevant.
  const next = [...seen];
  store.setSetting(SEEN_KEY, next.slice(Math.max(0, next.length - SEEN_CAP)));
  return { ...tally, added };
}

/**
 * Turn due cadence entries into pending drafts; supersede drafts that are no
 * longer due (a follow-up was recorded, or the status moved on).
 *
 * @param {object} o
 * @param {import('./store.mjs').Store} o.store
 * @param {object[]} o.entries        followup-cadence.mjs entries
 * @param {string} o.candidateName
 */
export function generateFollowupDrafts({ store, entries, candidateName }) {
  if (!candidateName) throw new Error('candidate.full_name is missing from config/profile.yml');
  const byTracker = new Map();
  for (const j of store.listJobs({ limit: 10000 })) if (j.tracker_num != null) byTracker.set(Number(j.tracker_num), j);

  const tally = { due: 0, created: 0, existing: 0, cold: 0, superseded: 0 };
  const dueKeys = new Set();
  for (const entry of entries) {
    if (entry.urgency === 'cold') { tally.cold++; continue; }
    const job = byTracker.get(Number(entry.num)) ?? null;
    const projects = job ? (store.stageResult(job.id, 'fit')?.output?.relevant_projects ?? []) : [];
    const d = draftForEntry(entry, { candidateName, projects });
    if (!d) continue;
    tally.due++;
    dueKeys.add(d.dedupeKey);
    const r = store.createDraft({
      kind: d.kind,
      jobId: job?.id ?? null,
      trackerNum: Number(entry.num),
      company: entry.company,
      role: entry.role,
      channel: d.channel,
      recipient: d.recipient,
      subject: d.subject,
      body: d.body,
      dedupeKey: d.dedupeKey,
      basis: {
        status: entry.status,
        applied: entry.appliedDate ?? null,
        applied_source: entry.appDateSource ?? null,
        followups_sent: entry.followupCount ?? 0,
        next_due: entry.nextFollowupDate ?? null,
        projects_from_cv: projects.slice(0, 1),
      },
    });
    tally[r.created ? 'created' : 'existing']++;
  }
  for (const d of [...store.listDrafts({ status: 'pending' }), ...store.listDrafts({ status: 'approved' })]) {
    if (!['followup', 'thankyou'].includes(d.kind) || !d.dedupe_key || dueKeys.has(d.dedupe_key)) continue;
    store.setDraftStatus(d.id, 'superseded');
    tally.superseded++;
  }
  return tally;
}

/**
 * Record that the user sent an approved draft themselves: the draft becomes
 * `sent`, the networking log gets a touch, and follow-up/thank-you drafts add
 * the canonical row to data/follow-ups.md (so the cadence engine schedules the
 * next one).
 *
 * @param {object} o
 * @param {Function} o.withLock   async (fn) → fn() under withFollowupsLock
 */
export async function recordSent({ store, draftId, followupsFile, withLock, today, contact = null, note = null }) {
  const d = store.getDraft(draftId);
  if (!d) throw new Error(`no draft #${draftId}`);
  if (d.status !== 'approved') throw new Error(`draft #${draftId} is ${d.status}; approve it before recording a send`);
  let followupNum = null;
  if (['followup', 'thankyou'].includes(d.kind) && d.tracker_num != null) {
    const n = (d.basis?.followups_sent ?? 0) + 1;
    followupNum = await withLock(() => appendFollowupRow(followupsFile, {
      appNum: d.tracker_num,
      date: today,
      company: d.company,
      role: d.role,
      channel: CHANNEL_LABEL[d.channel] ?? 'Other',
      contact: contact ?? d.recipient ?? '',
      notes: note ?? (d.kind === 'thankyou' ? 'Thank-you note (autopilot draft)' : `Follow-up ${n} (autopilot draft #${d.id})`),
    }));
  }
  store.setDraftStatus(draftId, 'sent');
  store.addTouch({
    jobId: d.job_id,
    trackerNum: d.tracker_num,
    company: d.company ?? 'unknown',
    contact: contact ?? d.recipient,
    channel: d.channel,
    direction: 'out',
    note: note ?? `${d.kind} sent (draft #${d.id})`,
    draftId: d.id,
  });
  return { followupNum };
}
