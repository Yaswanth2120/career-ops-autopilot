import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, utimesSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../autopilot/lib/store.mjs';
import { computeAnalytics, formatAnalytics, sourceFamily, outcomeOf, buildDigest, formatDigest } from '../../autopilot/lib/analytics.mjs';
import { renderDashboard } from '../../autopilot/lib/dashboard.mjs';
import { prune } from '../../autopilot/lib/maintenance.mjs';
import { main } from '../../autopilot/cli.mjs';

const NOW = '2026-12-03T20:00:00.000Z';

async function seeded() {
  let t = Date.parse('2026-12-01T12:00:00.000Z');
  const store = await openStore(':memory:', { now: () => new Date(t += 1000).toISOString() });
  const add = (n, source, fields) => {
    const { id } = store.upsertJob({ url: `https://x.example.com/${n}`, company: `Co${n}`, title: `Engineer ${n}`, source });
    store.updateJob(id, fields);
    return id;
  };
  const a = add(1, 'greenhouse', { eligibility: 'potentially_eligible', priority: 'high', tracker_num: 10, fit_score: 88 });
  const b = add(2, 'careers-x.icims.com', { eligibility: 'requires_verification', priority: 'review', tracker_num: 11, fit_score: 70 });
  const c = add(3, 'github:SimplifyJobs/New-Grad-Positions', { eligibility: 'explicitly_ineligible', priority: null });
  const d = add(4, 'greenhouse', { eligibility: 'potentially_eligible', priority: 'high', fit_score: 82 });
  store.setStage(a, 'eligibility_review');
  store.setStage(a, 'qualified');
  store.setStage(d, 'eligibility_review');
  store.setStage(d, 'qualified');
  await store.runStage(a, 'evaluate', { v: 1 }, () => ({ ok: true, costUsd: 0.5 }));
  await store.runStage(a, 'cv_pdf', { v: 1 }, () => ({ ok: true, costUsd: 0.25, cv_version: 'abc123' }));
  await store.runStage(b, 'evaluate', { v: 1 }, () => ({ ok: true, costUsd: 0.4 }));
  // b was applied and later rejected: the submitted lock says it was an application.
  store.acquireApplicationLock(b, 'test');
  store.markSubmitted(b, 'test');
  store.replaceEvidence(c, 'eligibility', [{ rule_id: 'citizenship_required', verdict: 'blocker', quote: 'US citizens only', source: 'jd' }]);
  return { store, ids: { a, b, c, d } };
}

const TRACKER = [
  { num: 10, company: 'Co1', role: 'Engineer 1', status: 'Interview' },
  { num: 11, company: 'Co2', role: 'Engineer 2', status: 'Rejected' },
  { num: 12, company: 'Manual Inc', role: 'SDE', status: 'Applied' },
  { num: 13, company: 'Other', role: 'MLE', status: 'Evaluated' },
];

test('sources collapse into ATS families; github lists stay a channel', () => {
  assert.equal(sourceFamily('careers-gdms.icims.com'), 'icims');
  assert.equal(sourceFamily('edel.fa.us2.oraclecloud.com'), 'oracle');
  assert.equal(sourceFamily('github:SimplifyJobs/New-Grad-Positions'), 'github:simplifyjobs/new-grad-positions');
  assert.equal(sourceFamily('careers.roblox.com'), 'company site');
  assert.equal(sourceFamily(null), 'unknown');
});

test('outcomes: Rejected counts as an application only with evidence it was submitted', () => {
  assert.deepEqual(outcomeOf({}, { status: 'Rejected' }, false), { applied: false, heard_back: false, interview: false, offer: false, rejected: false });
  assert.equal(outcomeOf({}, { status: 'Rejected' }, true).heard_back, true);
  assert.equal(outcomeOf({}, { status: 'Offer' }, false).interview, true);
});

test('analytics joins the store with tracker outcomes, resume versions and recorded cost', async () => {
  const { store } = await seeded();
  const a = computeAnalytics(store, TRACKER, { today: '2026-12-03' });
  assert.equal(a.totals.discovered, 4);
  assert.equal(a.totals.eligible, 3);
  assert.equal(a.totals.high, 2);
  assert.equal(a.totals.prepared, 2);
  assert.equal(a.totals.applied, 2);     // interview row + submitted-then-rejected
  assert.equal(a.totals.heard_back, 2);
  assert.equal(a.totals.interview, 1);
  assert.equal(a.totals.response_rate, 100);
  assert.equal(a.totals.small_sample, true);
  assert.match(a.note, /Only 2 application/);
  const gh = a.by_family.find(r => r.key === 'greenhouse');
  assert.deepEqual([gh.discovered, gh.applied, gh.interview], [2, 1, 1]);
  assert.ok(a.by_family.some(r => r.key === 'icims' && r.rejected === 1));
  assert.deepEqual(a.by_resume_version.map(r => [r.key, r.applied]).sort(), [['abc123', 1], ['not autopilot-generated', 1]]);
  assert.deepEqual(a.manual && [a.manual.discovered, a.manual.applied], [2, 1]);
  assert.deepEqual(a.eligibility_blockers, [{ rule_id: 'citizenship_required', n: 1 }]);
  assert.equal(a.cost.usd, 1.15);
  assert.equal(a.cost.paid_runs, 3);
  const text = formatAnalytics(a);
  assert.match(text, /Funnel by ATS \/ channel/);
  assert.match(text, /Model spend recorded: \$1\.15/);
  const later = computeAnalytics(store, TRACKER, { since: '2027-01-01', today: '2026-12-03' });
  assert.equal(later.totals.discovered, 0);
  assert.equal(later.manual, null);
  store.close();
});

test('digest lists what needs the user, interview-prep triggers, schedule health, and new high-priority jobs', async () => {
  const { store, ids } = await seeded();
  store.createDraft({ kind: 'followup', channel: 'email', body: 'hi', dedupeKey: 'k' });
  let d = buildDigest({ store, trackerRows: TRACKER, prepFiles: [], replyCandidates: 2, unverifiedAnswers: 3, nowIso: NOW, lastDigestAt: '2026-11-30T00:00:00.000Z' });
  const text = d.needs.join('\n');
  assert.match(text, /1 message draft/);
  assert.match(text, /2 email reply candidate/);
  assert.match(text, /3 unverified answer-bank entries/);
  assert.match(text, /Interview with Co1 \(#10\) has no prep file: \/career-ops interview-prep Co1/);
  assert.match(text, /No discovery run recorded yet/);
  assert.deepEqual(d.fresh.map(j => j.id).sort(), [ids.a, ids.d].sort());
  assert.equal(d.actionable, true);

  // A prep file for the company clears the trigger; a recent run clears the schedule warning.
  const runId = store.startRun('run');
  store.finishRun(runId, 'ok');
  d = buildDigest({ store, trackerRows: TRACKER, prepFiles: ['co1-engineer-1.md'], nowIso: '2026-12-01T13:00:00.000Z', lastDigestAt: '2026-12-01T12:59:00.000Z' });
  assert.ok(!d.needs.some(n => /Interview with Co1/.test(n)));
  assert.ok(!d.needs.some(n => /discovery run/.test(n)));
  assert.equal(d.fresh.length, 0, 'nothing new since the last digest');
  assert.equal(d.interviews[0].prepared, true);

  // Stale schedule.
  d = buildDigest({ store, trackerRows: [], nowIso: '2026-12-05T13:00:00.000Z' });
  assert.ok(d.needs.some(n => /h ago; scheduled runs may be failing/.test(n)));
  const md = formatDigest(d, '2026-12-05');
  assert.match(md, /^# career-ops digest 2026-12-05/);
  assert.match(md, /## Needs you/);
  store.close();
});

test('dashboard escapes posting text, neutralizes non-http links, and allows no scripts', async () => {
  const { store } = await seeded();
  const analytics = computeAnalytics(store, TRACKER, { today: '2026-12-03' });
  const digest = buildDigest({ store, trackerRows: TRACKER, nowIso: NOW });
  const evil = { id: 9, company: '<script>alert(1)</script>', title: '"><img src=x onerror=alert(1)>', fit_score: 90, priority: 'high', eligibility: 'potentially_eligible', stage: 'qualified', url: 'javascript:alert(1)' };
  const html = renderDashboard({ analytics, digest, shortlist: [evil], queue: [evil], drafts: [], runs: store.recentRuns(5), generated: 'now' });
  assert.ok(!html.includes('<script>alert'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('href="javascript:'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
  assert.ok(!/<script\b/i.test(html), 'no script tags at all');
  assert.match(html, /prefers-color-scheme: dark/);
  store.close();
});

test('prune removes only rebuildable autopilot data, older than the threshold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-prune-'));
  try {
    const nowMs = Date.parse(NOW);
    let t = nowMs - 60 * 864e5;
    const store = await openStore(join(dir, 'data', 'autopilot.db'), { now: () => new Date(t).toISOString() });
    const out = store.upsertJob({ url: 'https://x.example.com/old', company: 'Old' }).id;
    store.setStage(out, 'eligibility_review');
    store.setStage(out, 'ineligible');
    store.saveJd(out, 'old JD');
    const live = store.upsertJob({ url: 'https://x.example.com/live', company: 'Live' }).id;
    store.setStage(live, 'eligibility_review');
    store.setStage(live, 'qualified');
    store.saveJd(live, 'live JD');
    t = nowMs - 200 * 864e5;
    store.finishRun(store.startRun('scan'), 'ok');
    t = nowMs;
    store.finishRun(store.startRun('scan'), 'ok');

    const cache = join(dir, 'data', 'cache', 'autopilot');
    const diag = join(dir, 'output', 'diagnostics');
    mkdirSync(cache, { recursive: true });
    mkdirSync(diag, { recursive: true });
    const old = (nowMs - 45 * 864e5) / 1000;
    for (const [f, aged] of [[join(cache, 'github-a.json'), true], [join(cache, 'github-b.json'), false], [join(diag, 'autopilot-cv-007-attempt1.html'), true], [join(diag, '007-acme-cover-draft.md'), true]]) {
      writeFileSync(f, 'x'.repeat(100));
      if (aged) utimesSync(f, old, old);
    }

    const dry = prune({ store, dataRoot: dir, days: 30, dryRun: true, nowMs });
    assert.deepEqual([dry.jd_cache, dry.http_cache, dry.diagnostics, dry.runs], [1, 1, 1, 1]);
    assert.equal(readdirSync(cache).length, 2, 'dry run deletes nothing');

    prune({ store, dataRoot: dir, days: 30, nowMs });
    assert.equal(store.getJd(out), null);
    assert.equal(store.getJd(live).text, 'live JD');
    assert.deepEqual(readdirSync(cache), ['github-b.json']);
    assert.deepEqual(readdirSync(diag), ['007-acme-cover-draft.md'], 'the user\'s cover-letter draft is never touched');
    assert.equal(store.recentRuns(10).length, 1);
    assert.throws(() => prune({ store, dataRoot: dir, days: 0 }), /days/);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── CLI ────────────────────────────────────────────────────────────

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-cli6-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'config', 'profile.yml'), 'candidate:\n  full_name: "Alex Example"\n');
  return dir;
}
function ctx(dir, extra = {}) {
  let stdout = '', stderr = '';
  const notes = [];
  return {
    dataRoot: dir, env: {}, today: '2026-12-03', nowIso: NOW, nowLabel: 'test',
    deps: { trackerRows: TRACKER, notify: m => notes.push(m), comm: { openUrl: () => {} }, ...extra },
    notes,
    stdout: { write: s => { stdout += s; } },
    stderr: { write: s => { stderr += s; } },
    get out() { return stdout; },
    get err() { return stderr; },
  };
}

test('CLI: digest writes the dated file and notifies with counts only, only when actionable', async () => {
  const dir = sandbox();
  try {
    let c = ctx(dir);
    assert.equal(await main(['digest', '--notify-if-actionable', '--quiet'], c), 0);
    const file = join(dir, 'data', 'digests', '2026-12-03.md');
    assert.match(readFileSync(file, 'utf8'), /Interview with Co1/);
    assert.equal(c.notes.length, 1);
    assert.match(c.notes[0], /^\d+ item\(s\) need you · \d+ new high-priority job\(s\)$/);
    assert.doesNotMatch(c.notes[0], /Co1/);
    c = ctx(dir, { trackerRows: [] });
    const store = await openStore(join(dir, 'data', 'autopilot.db'));
    store.finishRun(store.startRun('run'), 'ok');
    store.close();
    c.nowIso = new Date().toISOString();
    assert.equal(await main(['digest', '--notify-if-actionable', '--quiet'], c), 0);
    assert.equal(c.notes.length, 0, 'nothing actionable → no notification');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: analytics --json, dashboard file is private, prune runs weekly when --if-due', async () => {
  const dir = sandbox();
  try {
    let c = ctx(dir);
    assert.equal(await main(['analytics', '--json'], c), 0);
    const a = JSON.parse(c.out);
    assert.equal(a.manual.discovered, 4);
    c = ctx(dir);
    assert.equal(await main(['analytics', '--since', 'yesterday'], c), 64);
    c = ctx(dir);
    assert.equal(await main(['dashboard'], c), 0);
    const html = join(dir, 'data', 'autopilot-dashboard.html');
    assert.equal(statSync(html).mode & 0o777, 0o600);
    c = ctx(dir);
    c.nowMs = Date.parse(NOW);
    assert.equal(await main(['prune', '--if-due'], c), 0);
    assert.match(c.out, /^Prune:/);
    c = ctx(dir);
    c.nowMs = Date.parse(NOW) + 2 * 864e5;
    await main(['prune', '--if-due'], c);
    assert.match(c.out, /not due/);
    c = ctx(dir);
    c.nowMs = Date.parse(NOW) + 8 * 864e5;
    await main(['prune', '--if-due'], c);
    assert.match(c.out, /^Prune:/);
    assert.ok(existsSync(html), 'prune never removes the dashboard');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
