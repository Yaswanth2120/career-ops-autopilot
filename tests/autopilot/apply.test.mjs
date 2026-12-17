import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../autopilot/lib/store.mjs';
import { startApplication, recordApplied, abandonApplication, reconcileApplications } from '../../autopilot/lib/stages.mjs';

function clock(start = '2026-11-28T10:00:00.000Z') {
  let t = Date.parse(start);
  const now = () => new Date(t).toISOString();
  now.advance = ms => { t += ms; };
  return now;
}

async function approvedJob(now = clock()) {
  const store = await openStore(':memory:', { now });
  const { id } = store.upsertJob({ url: 'https://boards.greenhouse.io/acme/jobs/1', company: 'Acme', title: 'ML Engineer' });
  for (const st of ['eligibility_review', 'qualified', 'resume_generated', 'awaiting_approval', 'ready_to_apply']) store.setStage(id, st);
  store.updateJob(id, { tracker_num: 12 });
  return { store, id, now };
}

const deps = (over = {}) => ({ trackerRows: () => [{ num: 12, status: 'Evaluated' }], liveness: async () => 'active', holder: 'session-a', ...over });

test('start → submit → never again: the full duplicate-prevention path', async () => {
  const { store, id } = await approvedJob();
  const s1 = await startApplication(store, id, deps());
  assert.equal(s1.ok, true);
  assert.equal(store.getJob(id).stage, 'application_in_progress');
  const other = await startApplication(store, id, deps({ holder: 'session-b' }));
  assert.equal(other.ok, false);
  assert.equal(other.reason, 'in_progress');
  assert.equal((await startApplication(store, id, deps())).resumed, true, 'same session resumes');

  const calls = [];
  const r = await recordApplied(store, id, { setStatus: async (num, state, note) => { calls.push([num, state, note]); return { ok: true }; } });
  assert.equal(r.ok, true);
  assert.deepEqual(calls[0].slice(0, 2), [12, 'Applied']);
  assert.equal(store.getJob(id).stage, 'applied');
  const again = await startApplication(store, id, deps({ holder: 'session-c' }));
  assert.equal(again.reason, 'already_applied');
  assert.equal((await recordApplied(store, id, { setStatus: async () => { throw new Error('must not write twice'); } })).already, true);
  store.close();
});

test('refuses unapproved jobs, closed postings, and jobs the tracker already shows as applied', async () => {
  const store = await openStore(':memory:');
  const { id } = store.upsertJob({ url: 'https://x.example.com/1', company: 'X' });
  assert.equal((await startApplication(store, id, deps())).reason, 'not_approved');
  store.close();

  const a = await approvedJob();
  const closed = await startApplication(a.store, a.id, deps({ liveness: async () => 'closed' }));
  assert.equal(closed.reason, 'closed');
  assert.equal(a.store.getJob(a.id).stage, 'expired');
  a.store.close();

  const b = await approvedJob();
  const r = await startApplication(b.store, b.id, deps({ trackerRows: () => [{ num: 12, status: 'Interview' }] }));
  assert.equal(r.reason, 'already_applied');
  assert.equal(b.store.getJob(b.id).stage, 'applied');
  assert.equal(b.store.applicationLock(b.id).state, 'submitted');
  b.store.close();
});

test('a failed tracker write does not mark the job applied', async () => {
  const { store, id } = await approvedJob();
  await startApplication(store, id, deps());
  const r = await recordApplied(store, id, { setStatus: async () => ({ ok: false, message: 'tracker locked' }) });
  assert.equal(r.ok, false);
  assert.equal(store.getJob(id).stage, 'application_in_progress');
  assert.notEqual(store.applicationLock(id).state, 'submitted');
  store.close();
});

test('abandon releases the lock; reconcile locks external applications and releases stale sessions', async () => {
  const { store, id, now } = await approvedJob();
  await startApplication(store, id, deps());
  abandonApplication(store, id);
  assert.equal(store.getJob(id).stage, 'ready_to_apply');
  assert.equal(store.applicationLock(id), null);

  await startApplication(store, id, deps());
  now.advance(3 * 60 * 60 * 1000);
  assert.deepEqual(reconcileApplications(store, [{ num: 12, status: 'Evaluated' }]), { locked: 0, released: 1 });
  assert.equal(store.getJob(id).stage, 'ready_to_apply');

  assert.deepEqual(reconcileApplications(store, [{ num: 12, status: 'Applied' }]), { locked: 1, released: 0 });
  assert.equal(store.getJob(id).stage, 'applied');
  assert.match(store.history(id).at(-1).reason, /tracker #12 is Applied/);
  assert.deepEqual(reconcileApplications(store, [{ num: 12, status: 'Applied' }]), { locked: 0, released: 0 }, 'idempotent');
  store.close();
});
