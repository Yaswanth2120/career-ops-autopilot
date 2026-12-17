import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../autopilot/lib/store.mjs';
import { parsePendingRows, ingest, screen } from '../../autopilot/lib/stages.mjs';

const BODY = 'We are building production machine learning systems. You will design retrieval pipelines, own model serving, and work with product teams to ship features used by millions of customers every day. ';
const PIPELINE = [
  '## Pending',
  '- [ ] https://job-boards.greenhouse.io/acme/jobs/1 | Acme | ML Engineer | Remote US | posted: 2026-11-20 | yrs: 2+',
  '- [ ] https://jobs.ashbyhq.com/bolt/2 | Bolt | AI Engineer | New York',
  '- [ ] https://jobs.lever.co/gov/3 | GovCo | Software Engineer',
  '- [x] https://done.example.com/4 | Done | Old',
  '- [ ] not-a-url | Broken',
  '',
].join('\n');
const JDS = {
  'https://job-boards.greenhouse.io/acme/jobs/1': `${BODY}Visa sponsorship is available.`,
  'https://jobs.ashbyhq.com/bolt/2': `${BODY}Requires Python.`,
  'https://jobs.lever.co/gov/3': `${BODY}Must be a U.S. citizen with an active security clearance.`,
};

test('parsePendingRows reads positional and labeled cells, skips done and bad rows', () => {
  const rows = parsePendingRows(PIPELINE);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { url: 'https://job-boards.greenhouse.io/acme/jobs/1', company: 'Acme', title: 'ML Engineer', location: 'Remote US', comp: null, posted_at: '2026-11-20', yrs: '2+' });
  assert.equal(rows[2].location, null);
});

test('ingest is idempotent and screen classifies, stores evidence, moves stages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-stages-'));
  try {
    writeFileSync(join(dir, 'pipeline.md'), PIPELINE);
    const store = await openStore(':memory:');
    assert.deepEqual(ingest(store, join(dir, 'pipeline.md')), { seen: 3, created: 3 });
    assert.deepEqual(ingest(store, join(dir, 'pipeline.md')), { seen: 3, created: 0 });
    assert.equal(store.getJob(1).source, 'greenhouse');

    let fetches = 0;
    const deps = {
      fetchJd: async url => { fetches++; return JDS[url] ?? null; },
      sponsorLookup: async c => (c === 'Bolt' ? { tier: 'strong', entity: 'BOLT INC' } : null),
      candidate: { years: 3, stretchYears: 2 },
    };
    const t1 = await screen(store, deps);
    assert.equal(t1.screened, 3);
    assert.equal(t1.explicitly_ineligible, 1);
    assert.equal(t1.potentially_eligible, 2);
    const gov = store.findJobByUrl('https://jobs.lever.co/gov/3');
    assert.equal(gov.stage, 'ineligible');
    assert.ok(store.evidence(gov.id, 'eligibility').some(e => e.rule_id === 'citizenship_required' && /U.S. citizen|US citizen/.test(e.quote)));
    assert.equal(store.findJobByUrl('https://jobs.ashbyhq.com/bolt/2').stage, 'eligibility_review');

    // Second run: same JDs → skipped, no re-screen, ineligible jobs not revisited.
    const t2 = await screen(store, deps);
    assert.equal(t2.screened, 0);
    assert.equal(t2.skipped, 2);
    assert.equal(fetches, 5);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unreadable JD is screened as requires_verification, not failed', async () => {
  const store = await openStore(':memory:');
  store.upsertJob({ url: 'https://x.example.com/jobs/9', company: 'X' });
  const deps = { fetchJd: async () => null, sponsorLookup: async () => ({ tier: 'strong' }), candidate: {} };
  const t = await screen(store, deps);
  assert.equal(t.failed, 0);
  assert.equal(t.unreadable, 1);
  assert.equal(t.requires_verification, 1);
  assert.ok(store.evidence(1, 'eligibility').some(e => e.rule_id === 'jd_unreadable'));
  store.close();
});

test('a closed posting moves to expired with its evidence; fetch errors become unreadable', async () => {
  const store = await openStore(':memory:');
  store.upsertJob({ url: 'https://x.example.com/jobs/1', company: 'X' });
  store.upsertJob({ url: 'https://x.example.com/jobs/2', company: 'X' });
  const deps = {
    fetchJd: async url => { if (url.endsWith('/1')) return { closed: true, evidence: 'HTTP 410' }; throw new Error('boom'); },
    sponsorLookup: async () => null,
    candidate: {},
  };
  const t = await screen(store, deps);
  assert.equal(t.closed, 1);
  assert.equal(store.getJob(1).stage, 'expired');
  assert.equal(store.evidence(1, 'eligibility')[0].quote, 'HTTP 410');
  assert.equal(store.getJob(2).eligibility, 'requires_verification');
  store.close();
});

test('a location outside the filter downgrades potentially_eligible to verify', async () => {
  const store = await openStore(':memory:');
  store.upsertJob({ url: 'https://x.example.com/jobs/1', company: 'X', location: 'EMEA Remote' });
  const deps = {
    fetchJd: async () => `${BODY}Visa sponsorship is available.`,
    sponsorLookup: async () => null,
    locationAllowed: loc => /United States|US/.test(loc),
    candidate: {},
  };
  await screen(store, deps);
  assert.equal(store.getJob(1).eligibility, 'requires_verification');
  assert.ok(store.evidence(1, 'eligibility').some(e => e.rule_id === 'location_outside_target'));
  store.close();
});

test('loadEntityMap reads company → DOL entity from target-company tables', async () => {
  const { loadEntityMap } = await import('../../autopilot/lib/stages.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-entity-'));
  try {
    writeFileSync(join(dir, 't.md'), '| # | Company | DOL filing entity | LCAs |\n|---|---|---|---|\n| 3 | Microsoft | Microsoft Corporation | 58783 |\n| 145 | Instacart | Maplebear Inc. | 1101 |\n');
    const m = loadEntityMap([join(dir, 't.md'), join(dir, 'missing.md')]);
    assert.equal(m.get('microsoft'), 'Microsoft Corporation');
    assert.equal(m.get('instacart'), 'Maplebear Inc.');
    assert.equal(m.has('company'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rank scores screened jobs, moves stages, reuses the cached JD, and is idempotent', async () => {
  const { rank, loadContacts } = await import('../../autopilot/lib/stages.mjs');
  const store = await openStore(':memory:');
  const good = store.upsertJob({ url: 'https://x.example.com/jobs/1', company: 'Acme', title: 'Machine Learning Engineer', posted_at: '2026-11-27' }).id;
  const weak = store.upsertJob({ url: 'https://x.example.com/jobs/2', company: 'Other', title: 'Account Executive', posted_at: '2026-09-01' }).id;
  const jdGood = `${BODY}\nRequirements:\n- 2+ years of experience\n- Python, PyTorch, RAG and LLMs\n`;
  const jdWeak = `${BODY}\nRequirements:\n- 10+ years of enterprise sales\n- Salesforce\n`;
  await screen(store, { fetchJd: async url => (url.endsWith('/1') ? jdGood : jdWeak), sponsorLookup: async () => ({ tier: 'strong' }), candidate: { years: 3 } });
  const cv = '## Work Experience\n- Built RAG with Python and LLMs\n- Trained PyTorch models\n## Projects\n- **Lab** -- LLMs in Python\n## Skills\nPython, PyTorch\n';
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-contacts-'));
  try {
    writeFileSync(join(dir, 'contacts.tsv'), 'Sam Lee\tAcme\tpeer\tEngineer\t\t\t\t-\t\n');
    let fetches = 0;
    const deps = { cv, candidate: { years: 3, roles: ['Machine Learning Engineer'] }, contacts: loadContacts(join(dir, 'contacts.tsv')), now: Date.parse('2026-11-28'), fetchJd: async () => { fetches++; return null; } };
    const t = await rank(store, deps);
    assert.equal(t.ranked, 2);
    assert.equal(fetches, 0, 'JD came from the cache');
    const g = store.getJob(good);
    assert.equal(g.stage, 'qualified');
    assert.ok(['high', 'review'].includes(g.priority), g.priority);
    assert.ok(g.fit_score >= 65, String(g.fit_score));
    assert.ok(store.evidence(good, 'fit').some(e => e.rule_id === 'network:Sam Lee' && e.source === 'data/contacts.tsv'));
    assert.equal(store.getJob(weak).stage, 'low_priority');
    const t2 = await rank(store, deps);
    assert.equal(t2.ranked, 0);
    assert.equal(t2.skipped, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); store.close(); }
});

test('a ruleset change re-screens ineligible jobs and can release a false positive', async () => {
  const store = await openStore(':memory:');
  const { id } = store.upsertJob({ url: 'https://x.example.com/jobs/77', company: 'X' });
  store.setStage(id, 'eligibility_review');
  store.setStage(id, 'ineligible', 'old rule');
  // Simulate a result recorded by an older ruleset.
  await store.runStage(id, 'eligibility', 'old', async () => ({ class: 'explicitly_ineligible', ruleset: 'eligibility-old', summary: 'x', evidence: [] }));
  store.updateJob(id, { eligibility: 'explicitly_ineligible' });
  const t = await screen(store, { fetchJd: async () => `${BODY}This position does not require a security clearance.`, sponsorLookup: async () => ({ tier: 'strong' }), candidate: {} });
  assert.equal(t.screened, 1);
  assert.equal(store.getJob(id).stage, 'eligibility_review');
  assert.equal(store.getJob(id).eligibility, 'potentially_eligible');
  assert.match(store.history(id).at(-1).reason, /re-screened/);
  store.close();
});

test('a transient fetch failure reuses the cached JD instead of losing evidence', async () => {
  const store = await openStore(':memory:');
  store.upsertJob({ url: 'https://x.example.com/jobs/5', company: 'X' });
  const jd = `${BODY}Must be a U.S. citizen.`;
  await screen(store, { fetchJd: async () => jd, sponsorLookup: async () => null, candidate: {} });
  assert.equal(store.getJob(1).stage, 'ineligible');
  store.db.prepare("UPDATE stage_results SET output_json = json_set(output_json, '$.ruleset', 'old')").run();
  const t = await screen(store, { fetchJd: async () => null, sponsorLookup: async () => null, candidate: {} });
  assert.equal(t.unreadable, 0);
  assert.equal(store.getJob(1).stage, 'ineligible');
  store.close();
});

test('prepareJob: evaluate → CV → awaiting approval, checkpointed and resumable', async () => {
  const { prepareJob, decide } = await import('../../autopilot/lib/stages.mjs');
  const store = await openStore(':memory:');
  const { id } = store.upsertJob({ url: 'https://x.example.com/jobs/1', company: 'Acme', title: 'ML Engineer' });
  store.setStage(id, 'eligibility_review'); store.setStage(id, 'qualified');
  store.saveJd(id, `${BODY}Python`);
  let evals = 0, pdfs = 0, pdfFail = true;
  const deps = {
    trackerRows: () => [],
    findDuplicates: () => [],
    evaluate: async () => { evals++; return { ok: true, num: '012', reportFile: '012-acme-2026-11-28.md', score: '4.4/5', costUsd: 0.5, tokens: 100 }; },
    cvPdf: async () => { pdfs++; if (pdfFail) return { ok: false, message: 'render failed: fact gate' }; return { ok: true, pdf: 'output/012.pdf', costUsd: 0.2, tokens: 50 }; },
  };
  const first = await prepareJob(store, id, deps);
  assert.equal(first.status, 'failed');
  assert.equal(first.step, 'cv_pdf');
  assert.match(first.message, /fact gate/);
  pdfFail = false;
  const second = await prepareJob(store, id, deps);
  assert.equal(second.status, 'awaiting_approval');
  assert.equal(evals, 1, 'evaluation not repeated on resume');
  assert.equal(pdfs, 2);
  assert.equal(store.getJob(id).tracker_num, 12);
  assert.equal((await prepareJob(store, id, deps)).status, 'already_prepared');
  decide(store, id, 'approve');
  assert.equal(store.getJob(id).stage, 'ready_to_apply');
  assert.throws(() => decide(store, id, 'approve'), /not awaiting approval/);
  store.close();
});

test('prepareJob links an existing tracker row instead of re-evaluating, and stops below 4.0', async () => {
  const { prepareJob } = await import('../../autopilot/lib/stages.mjs');
  const store = await openStore(':memory:');
  const { id } = store.upsertJob({ url: 'https://x.example.com/jobs/2', company: 'Acme', title: 'ML Engineer' });
  store.setStage(id, 'eligibility_review'); store.setStage(id, 'qualified');
  const deps = {
    trackerRows: () => [{ num: 4, company: 'Acme', role: 'ML Engineer', score: '3.4/5', status: 'Evaluated' }],
    findDuplicates: () => [{ num: 4, reason: 'same-title', detail: 'same company, same title', status: 'Evaluated' }],
    evaluate: async () => { throw new Error('must not evaluate a duplicate'); },
    cvPdf: async () => { throw new Error('must not build a CV below 4.0'); },
  };
  const r = await prepareJob(store, id, deps);
  assert.equal(r.status, 'below_apply_line');
  assert.equal(store.getJob(id).stage, 'low_priority');
  assert.match(store.history(id).at(-1).reason, /below 4/);
  store.close();
});

test('prepareJob refuses ineligible jobs and surfaces a gated evaluation without spending more', async () => {
  const { prepareJob } = await import('../../autopilot/lib/stages.mjs');
  const store = await openStore(':memory:');
  const a = store.upsertJob({ url: 'https://x.example.com/jobs/3', company: 'Gov' }).id;
  store.updateJob(a, { eligibility: 'explicitly_ineligible' });
  assert.equal((await prepareJob(store, a, {})).status, 'ineligible');
  const b = store.upsertJob({ url: 'https://x.example.com/jobs/4', company: 'Co' }).id;
  store.setStage(b, 'eligibility_review'); store.setStage(b, 'qualified');
  let evals = 0;
  const deps = { trackerRows: () => [], findDuplicates: () => [], evaluate: async () => { evals++; return { ok: false, gated: true, message: 'needs_confirmation: dealbreaker "no sponsorship"' }; }, cvPdf: async () => { throw new Error('no'); } };
  assert.equal((await prepareJob(store, b, deps)).status, 'needs_you');
  assert.equal((await prepareJob(store, b, deps)).status, 'needs_you');
  assert.equal(evals, 1, 'gated result is checkpointed, not re-run');
  store.close();
});
