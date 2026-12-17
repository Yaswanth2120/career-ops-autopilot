import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../../autopilot/cli.mjs';
import { renderPlist } from '../../autopilot/lib/schedule.mjs';

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-cli-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'config', 'profile.yml'), [
    'candidate:',
    '  full_name: "Alex Example"',
    '  email: "alex@example.com"',
    '  github: "github.com/alex-example"',
    'location:',
    '  visa_status: "F-1 OPT"',
    '  needs_sponsorship: true',
  ].join('\n'));
  return dir;
}
function ctx(dir) {
  let stdout = '', stderr = '';
  return {
    dataRoot: dir,
    stdout: { write: s => { stdout += s; } },
    stderr: { write: s => { stderr += s; } },
    get out() { return stdout; },
    get err() { return stderr; },
  };
}

test('answers init seeds unverified entries, is idempotent, and file is private', async () => {
  const dir = sandbox();
  try {
    let c = ctx(dir);
    assert.equal(await main(['answers', 'init'], c), 0);
    assert.match(c.out, /Added \d+ draft answers/);
    const file = join(dir, 'data', 'answer-bank.yml');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    c = ctx(dir);
    await main(['answers', 'init'], c);
    assert.match(c.out, /Nothing new/);
    c = ctx(dir);
    assert.equal(await main(['answers', 'check'], c), 0);
    c = ctx(dir);
    assert.equal(await main(['answers', 'verify', 'github'], c), 0);
    assert.match(readFileSync(file, 'utf8'), /verified: true/);
    c = ctx(dir);
    await main(['answers', 'lookup', 'GitHub', 'profile'], c);
    const r = JSON.parse(c.out);
    assert.equal(r.answer, 'https://github.com/alex-example');
    assert.equal(r.pause_for_review, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pause/resume toggles the flag the scheduled wrapper reads', async () => {
  const dir = sandbox();
  try {
    await main(['pause'], ctx(dir));
    assert.ok(existsSync(join(dir, 'data', 'autopilot.paused')));
    const c = ctx(dir);
    await main(['status'], c);
    assert.match(c.out, /Automation: PAUSED/);
    await main(['resume'], ctx(dir));
    assert.equal(existsSync(join(dir, 'data', 'autopilot.paused')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rendered plist is valid XML, escapes paths, and rejects bad times', () => {
  const xml = renderPlist({ label: 'x.test', wrapper: '/a & b/run.sh', task: 'scan', nodeBin: '/opt/node/bin/node', workingDirectory: '/repo', logDir: '/logs' });
  assert.match(xml, /\/a &amp; b\/run.sh/);
  assert.match(xml, /<key>Hour<\/key><integer>8<\/integer>/);
  assert.match(xml, /\/opt\/node\/bin:/);
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-plist-'));
  try {
    const f = join(dir, 'p.plist');
    writeFileSync(f, xml);
    const lint = spawnSync('plutil', ['-lint', f], { encoding: 'utf8' });
    if (lint.error?.code !== 'ENOENT') assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.throws(() => renderPlist({ label: 'x', wrapper: 'w', task: 't', nodeBin: '/n', workingDirectory: '/', logDir: '/', times: [{ Hour: 25, Minute: 0 }] }), /bad schedule/);
});

test('cycle runs scan, discover and run in order and reports each step', async () => {
  const dir = sandbox();
  try {
    writeFileSync(join(dir, 'data', 'pipeline.md'), '## Pending\n');
    const c = ctx(dir);
    const order = [];
    c.deps = {
      runScan: async () => { order.push('scan'); return 0; },
      fetchListings: async () => { order.push('discover'); return { status: 'unchanged' }; },
      screen: { fetchJd: async () => null, sponsorLookup: async () => null, candidate: {} },
      rank: { cv: '', candidate: { years: 3 }, contacts: { get: () => [] } },
      comm: { cadence: () => { order.push('cadence'); return { metadata: { totalTracked: 0 }, entries: [] }; } },
      notify: () => order.push('notify'),
    };
    assert.equal(await main(['cycle'], c), 0);
    assert.deepEqual(order.filter(x => x !== 'notify'), ['scan', 'discover', 'cadence']);
    assert.ok(existsSync(join(dir, 'data', 'digests')), 'the cycle ends with a digest');
    assert.match(c.out, /cycle done: scan ok · discover ok · run ok · prepare ok · replies ok · followups ok · prune ok · digest ok/);
    assert.match(c.out, /Gmail not connected; skipped/);
    assert.match(c.out, /Auto-prepare is off/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('apply opens the assisted form for an approved job; applied records it once', async () => {
  const { openStore } = await import('../../autopilot/lib/store.mjs');
  const dir = sandbox();
  try {
    const store = await openStore(join(dir, 'data', 'autopilot.db'));
    const { id } = store.upsertJob({ url: 'https://boards.greenhouse.io/acme/jobs/1', company: 'Acme', title: 'ML Engineer' });
    for (const st of ['eligibility_review', 'qualified', 'resume_generated', 'awaiting_approval', 'ready_to_apply']) store.setStage(id, st);
    store.updateJob(id, { tracker_num: 12 });
    store.close();
    const opened = [];
    const statuses = [];
    const c = ctx(dir);
    c.deps = { apply: {
      trackerRows: () => [], liveness: async () => 'active', uiUp: async () => true,
      startUi: () => { throw new Error('UI already up'); }, waitForUi: async () => true,
      openUrl: u => opened.push(u),
      setStatus: async (num, state) => { statuses.push([num, state]); return { ok: true }; },
    } };
    assert.equal(await main(['apply', String(id)], c), 0);
    assert.deepEqual(opened, ['http://127.0.0.1:3000/pipeline/12/apply']);
    assert.match(c.out, /click Submit yourself/);
    assert.equal(await main(['applied', String(id)], c), 0);
    assert.deepEqual(statuses, [[12, 'Applied']]);
    const again = ctx(dir); again.deps = c.deps;
    assert.equal(await main(['apply', String(id)], again), 1);
    assert.match(again.err, /already submitted|will not apply twice/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
