import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, urlKey, canTransition, StoreError } from '../../autopilot/lib/store.mjs';

function clock(start = '2026-01-01T00:00:00.000Z') {
  let t = Date.parse(start);
  const now = () => new Date(t).toISOString();
  now.advance = ms => { t += ms; };
  return now;
}

const JOB = { url: 'https://job-boards.greenhouse.io/acme/jobs/123', company: 'Acme', title: 'ML Engineer', source: 'greenhouse' };

test('urlKey folds tracking params, fragments, host case and trailing slash', () => {
  const a = urlKey('https://WWW.Example.com/jobs/1/?utm_source=x&gh_src=y#apply');
  const b = urlKey('https://example.com/jobs/1');
  assert.equal(a, b);
  assert.notEqual(urlKey('https://example.com/jobs/1?id=2'), urlKey('https://example.com/jobs/1?id=3'));
  assert.throws(() => urlKey('not a url'), StoreError);
});

test('upsertJob is idempotent and fills blanks without overwriting', async () => {
  const s = await openStore(':memory:', { now: clock() });
  const first = s.upsertJob({ url: JOB.url, company: 'Acme' });
  const second = s.upsertJob({ ...JOB, url: `${JOB.url}?utm_campaign=z`, company: 'Other' });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.id, second.id);
  const job = s.getJob(first.id);
  assert.equal(job.company, 'Acme', 'existing value kept');
  assert.equal(job.title, 'ML Engineer', 'blank filled');
  assert.equal(s.listJobs().length, 1);
  s.close();
});

test('stage transitions follow the map and are logged', async () => {
  const s = await openStore(':memory:', { now: clock() });
  const { id } = s.upsertJob(JOB);
  assert.equal(canTransition('discovered', 'applied'), false);
  assert.throws(() => s.setStage(id, 'applied'), /cannot move/);
  assert.equal(s.setStage(id, 'eligibility_review'), true);
  assert.equal(s.setStage(id, 'eligibility_review'), false, 'same stage is a no-op');
  s.setStage(id, 'qualified', 'fit 82');
  s.setStage(id, 'expired', 'liveness: closed');
  assert.throws(() => s.setStage(id, 'qualified'), /cannot move/, 'expired is terminal');
  assert.deepEqual(s.history(id).map(h => h.to_stage), ['discovered', 'eligibility_review', 'qualified', 'expired']);
  assert.throws(() => s.setStage(id, 'nonsense'), /unknown stage/);
  s.close();
});

test('runStage skips completed work for the same input and reruns on new input', async () => {
  const s = await openStore(':memory:', { now: clock() });
  const { id } = s.upsertJob(JOB);
  let calls = 0;
  const fn = async () => { calls++; return { verdict: 'ok' }; };
  assert.equal((await s.runStage(id, 'eligibility', 'jd-v1', fn)).status, 'done');
  const again = await s.runStage(id, 'eligibility', 'jd-v1', fn);
  assert.equal(again.status, 'skipped');
  assert.deepEqual(again.output, { verdict: 'ok' });
  assert.equal(calls, 1);
  assert.equal((await s.runStage(id, 'eligibility', 'jd-v2', fn)).status, 'done');
  assert.equal(calls, 2);
  s.close();
});

test('runStage retries failures up to maxAttempts, then stops; resetStage re-arms', async () => {
  const s = await openStore(':memory:', { now: clock() });
  const { id } = s.upsertJob(JOB);
  let calls = 0;
  const boom = async () => { calls++; throw new Error('network down'); };
  for (let i = 0; i < 2; i++) assert.equal((await s.runStage(id, 'verify', 'x', boom, { maxAttempts: 2 })).status, 'failed');
  const ex = await s.runStage(id, 'verify', 'x', boom, { maxAttempts: 2 });
  assert.equal(ex.status, 'exhausted');
  assert.match(ex.error, /network down/);
  assert.equal(calls, 2, 'no third call once exhausted');
  assert.equal(s.failedStages().length, 1);
  s.resetStage(id, 'verify');
  assert.equal((await s.runStage(id, 'verify', 'x', async () => 'ok', { maxAttempts: 2 })).status, 'done');
  assert.equal(s.failedStages().length, 0);
  s.close();
});

test('application lock prevents duplicates and survives a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-store-'));
  const path = join(dir, 'autopilot.db');
  const now = clock();
  try {
    let s = await openStore(path, { now });
    const { id } = s.upsertJob(JOB);
    assert.deepEqual(s.acquireApplicationLock(id, 'run-1'), { ok: true });
    assert.equal(s.acquireApplicationLock(id, 'run-2').reason, 'in_progress');
    assert.equal(s.acquireApplicationLock(id, 'run-1').resumed, true);
    s.close();

    // Restart: the lock is on disk.
    s = await openStore(path, { now });
    assert.equal(s.acquireApplicationLock(id, 'run-3').reason, 'in_progress');
    now.advance(3 * 60 * 60 * 1000);
    assert.equal(s.acquireApplicationLock(id, 'run-3').tookOverFrom, 'run-1', 'stale lock taken over');
    s.markSubmitted(id, 'run-3');
    s.close();

    s = await openStore(path, { now });
    const refused = s.acquireApplicationLock(id, 'run-4');
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'already_submitted');
    s.releaseApplicationLock(id, 'run-3');
    assert.equal(s.applicationLock(id).state, 'submitted', 'release never clears a submission');
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evidence requires a source and a re-screen replaces it', async () => {
  const s = await openStore(':memory:', { now: clock() });
  const { id } = s.upsertJob(JOB);
  s.replaceEvidence(id, 'eligibility', [{ rule_id: 'a', verdict: 'x', quote: 'q', source: 'jd' }]);
  s.replaceEvidence(id, 'eligibility', [{ rule_id: 'b', verdict: 'y', source: 'jd' }]);
  assert.deepEqual(s.evidence(id, 'eligibility').map(e => e.rule_id), ['b']);
  assert.throws(() => s.replaceEvidence(id, 'eligibility', [{ rule_id: 'c', verdict: 'z' }]), /no source/);
  assert.deepEqual(s.evidence(id, 'eligibility').map(e => e.rule_id), ['b'], 'failed replace rolled back');
  s.close();
});

test('runs: crashed runs are marked interrupted; settings persist', async () => {
  const s = await openStore(':memory:', { now: clock() });
  const r1 = s.startRun('screen');
  s.finishRun(r1, 'ok', { screened: 3 });
  s.startRun('screen');
  assert.equal(s.markInterruptedRuns(), 1);
  assert.deepEqual(s.recentRuns().map(r => r.status), ['interrupted', 'ok']);
  assert.equal(s.recentRuns()[1].summary.screened, 3);
  assert.equal(s.getSetting('weights', null), null);
  s.setSetting('weights', { skills: 30 });
  assert.deepEqual(s.getSetting('weights'), { skills: 30 });
  s.close();
});
