import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  writeEnvVars, readEnvFile, loadCredentials, missingCredentials, scopeIsReadOnly, buildQuery, buildAuthUrl,
  toCandidate, cleanText, fetchReplyCandidates, mergeCandidates, accessToken, loopbackAuth, GMAIL_SCOPE,
} from '../../autopilot/lib/gmail.mjs';
import { draftForEntry, outreachDraft, lintDraft, appendFollowupRow, FOLLOWUPS_HEADER } from '../../autopilot/lib/followups.mjs';
import { generateFollowupDrafts, recordSent, ingestReplies } from '../../autopilot/lib/communication.mjs';
import { openStore } from '../../autopilot/lib/store.mjs';
import { parseFollowups } from '../../followup-cadence.mjs';
import { main } from '../../autopilot/cli.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'autopilot-comm-'));
const b64 = s => Buffer.from(s).toString('base64url');
const DMARC_PASS = { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@acme.com; spf=pass; dmarc=pass (p=REJECT) header.from=acme.com' };

function gmailMessage(id, { from = 'Recruiting <jobs@acme.com>', subject, body, auth = true, date = Date.UTC(2026, 11, 1, 15) }) {
  return {
    id,
    internalDate: String(date),
    payload: {
      mimeType: 'text/plain',
      headers: [{ name: 'From', value: from }, { name: 'Subject', value: subject }, ...(auth ? [DMARC_PASS] : [])],
      body: { data: b64(body) },
    },
  };
}

/** Fake Google: token endpoint + messages.list + messages.get; records every URL. */
function fakeGoogle(messages, { tokenStatus = 200, scope = GMAIL_SCOPE, failGet = new Set() } = {}) {
  const calls = [];
  const json = (status, data) => ({ ok: status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
  const fetchFn = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body, auth: init.headers?.Authorization });
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
      return tokenStatus === 200 ? json(200, { access_token: 'at-1', scope, expires_in: 3600 }) : json(tokenStatus, { error: 'invalid_grant', client_secret: 'LEAKED' });
    }
    const u = new URL(url);
    if (u.pathname.endsWith('/messages')) return json(200, { messages: messages.map(m => ({ id: m.id })) });
    const id = decodeURIComponent(u.pathname.split('/').pop());
    if (failGet.has(id)) return json(500, {});
    return json(200, messages.find(m => m.id === id));
  };
  return { fetchFn, calls };
}

const CREDS = { clientId: 'cid', clientSecret: 'secret', refreshToken: 'rt' };
const matchAcme = cand => (/acme/i.test(`${cand.from} ${cand.subject}`)
  ? { application_num: 3, confidence: 'high', signals: ['company-domain'] }
  : { application_num: null, confidence: 'low', signals: ['no-match'] });

// ── .env and OAuth ─────────────────────────────────────────────────

test('writeEnvVars replaces a key in place, keeps other lines, and leaves the file mode 600', () => {
  const dir = tmp();
  try {
    const f = join(dir, '.env');
    writeFileSync(f, '# keys\nOPENAI_API_KEY=abc\nGMAIL_REFRESH_TOKEN=old\nexport GMAIL_CLIENT_ID="cid"\n', { mode: 0o644 });
    writeEnvVars(f, { GMAIL_REFRESH_TOKEN: 'new-token', GMAIL_EXTRA: 'x' });
    const s = readFileSync(f, 'utf8');
    assert.equal(s, '# keys\nOPENAI_API_KEY=abc\nGMAIL_REFRESH_TOKEN=new-token\nexport GMAIL_CLIENT_ID="cid"\nGMAIL_EXTRA=x\n');
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.equal(readEnvFile(f).GMAIL_CLIENT_ID, 'cid');
    assert.throws(() => writeEnvVars(f, { GMAIL_REFRESH_TOKEN: 'a\nEVIL=1' }), /newline/);
    const creds = loadCredentials({ GMAIL_CLIENT_SECRET: 'from-env' }, f);
    assert.deepEqual(creds, { clientId: 'cid', clientSecret: 'from-env', refreshToken: 'new-token' });
    assert.deepEqual(missingCredentials({ clientId: 'a', clientSecret: '', refreshToken: '' }), ['GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only the read-only Gmail scope is requested or accepted', async () => {
  const url = new URL(buildAuthUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:5/', state: 's', challenge: 'c' }));
  assert.equal(url.searchParams.get('scope'), GMAIL_SCOPE);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(scopeIsReadOnly(GMAIL_SCOPE), true);
  assert.equal(scopeIsReadOnly(`${GMAIL_SCOPE} https://www.googleapis.com/auth/gmail.send`), false);
  assert.equal(scopeIsReadOnly('https://mail.google.com/'), false);
  const broad = fakeGoogle([], { scope: 'https://mail.google.com/' });
  await assert.rejects(accessToken(CREDS, broad.fetchFn), /more than gmail.readonly/);
});

test('a failed token refresh never echoes the response body', async () => {
  const g = fakeGoogle([], { tokenStatus: 400 });
  await assert.rejects(accessToken(CREDS, g.fetchFn), err => {
    assert.match(err.message, /HTTP 400/);
    assert.doesNotMatch(err.message, /LEAKED|invalid_grant/);
    return true;
  });
});

test('loopback consent: state is checked, PKCE verifier and code are exchanged, refresh token returned', async () => {
  const tokenCalls = [];
  const fetchFn = async (url, init) => {
    tokenCalls.push(new URLSearchParams(init.body));
    return { ok: true, status: 200, json: async () => ({ refresh_token: 'rt-new', scope: GMAIL_SCOPE, access_token: 'x' }) };
  };
  let seenUrl;
  const r = await loopbackAuth({
    clientId: 'cid', clientSecret: 'sec', fetchFn, timeoutMs: 5000,
    onUrl: async u => {
      seenUrl = new URL(u);
      const redirect = new URL(seenUrl.searchParams.get('redirect_uri'));
      assert.equal(redirect.hostname, '127.0.0.1');
      const res = await fetch(`${redirect.origin}/?code=abc&state=${seenUrl.searchParams.get('state')}`);
      assert.equal(res.status, 200);
    },
  });
  assert.deepEqual(r, { refreshToken: 'rt-new', scope: GMAIL_SCOPE });
  assert.equal(tokenCalls[0].get('code'), 'abc');
  assert.equal(tokenCalls[0].get('grant_type'), 'authorization_code');
  assert.ok(tokenCalls[0].get('code_verifier').length >= 43);

  await assert.rejects(loopbackAuth({
    clientId: 'cid', clientSecret: 'sec', fetchFn, timeoutMs: 5000,
    onUrl: async u => {
      const redirect = new URL(new URL(u).searchParams.get('redirect_uri'));
      await fetch(`${redirect.origin}/?code=abc&state=forged`);
    },
  }), /state mismatch/i);
});

// ── reading replies ────────────────────────────────────────────────

test('query excludes sent mail, chats, promotions and social; days are bounded', () => {
  assert.equal(buildQuery(7), 'newer_than:7d -in:sent -in:chats -in:drafts -category:promotions -category:social');
  assert.throws(() => buildQuery(0));
  assert.throws(() => buildQuery('7d; rm'));
});

test('message text is de-HTMLed, stripped of hidden characters, and truncated', () => {
  assert.equal(cleanText('<p>Hi&nbsp;Alex,</p><style>.x{}</style>​we‮ loved'), 'Hi Alex, we loved');
  assert.equal(cleanText('x'.repeat(5000)).length, 2000);
  const c = toCandidate(gmailMessage('m1', { subject: 'Interview: ML Engineer', body: 'Can we schedule a call?' }));
  assert.equal(c.message_id, 'gmail:m1');
  assert.equal(c.subject, 'Interview: ML Engineer');
  assert.equal(c.body_snippet, 'Can we schedule a call?');
  assert.match(c.received_at, /^2026-12-0[12]$/);
});

test('only authenticated messages that match a tracker row are kept; the rest are marked seen but not stored', async () => {
  const msgs = [
    gmailMessage('a', { subject: 'Next steps for ML Engineer at Acme', body: 'We would like to schedule an interview.' }),
    gmailMessage('b', { from: 'Mom <mom@family.com>', subject: 'Dinner Sunday', body: 'personal' }),
    gmailMessage('c', { subject: 'Acme offer', body: 'spoofed', auth: false }),
    gmailMessage('d', { subject: 'Acme update', body: 'transient' }),
    gmailMessage('old', { subject: 'Acme', body: 'already handled' }),
  ];
  const g = fakeGoogle(msgs, { failGet: new Set(['d']) });
  const seen = new Set(['old']);
  const { candidates, tally } = await fetchReplyCandidates({ creds: CREDS, fetchFn: g.fetchFn, seen, match: matchAcme, days: 14 });
  assert.deepEqual(candidates.map(c => c.message_id), ['gmail:a']);
  assert.equal(candidates[0].match.application_num, 3);
  assert.deepEqual({ ...tally }, { listed: 4, fetched: 3, kept: 1, spoofed: 1, unmatched: 1, errors: 1, capped: 0 });
  assert.ok(seen.has('a') && seen.has('b') && seen.has('c'));
  assert.ok(!seen.has('d'), 'a failed fetch is retried next run');
  assert.ok(!g.calls.some(c => c.url.includes('/messages/old')), 'seen ids are not re-fetched');
  // Read-only: only token POST and GETs on messages.
  for (const c of g.calls) {
    if (c.url.startsWith('https://oauth2')) continue;
    assert.equal(c.method, 'GET');
    assert.match(c.url, /^https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages/);
    assert.doesNotMatch(c.url, /send|modify|trash|delete|labels/);
  }
});

test('missing credentials fail before any network call', async () => {
  let called = false;
  await assert.rejects(fetchReplyCandidates({ creds: { clientId: 'x' }, fetchFn: async () => { called = true; }, match: matchAcme }), /missing GMAIL_CLIENT_SECRET/);
  assert.equal(called, false);
});

test('ingestReplies merges without duplicates and remembers seen ids across runs', async () => {
  const store = await openStore(':memory:');
  const g = fakeGoogle([gmailMessage('a', { subject: 'Acme interview', body: 'schedule' })]);
  let file = [{ message_id: 'paste-1', subject: 'pasted' }];
  const io = { readCandidates: () => file, writeCandidates: async arr => { file = arr; } };
  const r1 = await ingestReplies({ store, creds: CREDS, fetchFn: g.fetchFn, match: matchAcme, ...io });
  assert.equal(r1.added, 1);
  assert.deepEqual(file.map(c => c.message_id), ['paste-1', 'gmail:a']);
  const r2 = await ingestReplies({ store, creds: CREDS, fetchFn: g.fetchFn, match: matchAcme, ...io });
  assert.equal(r2.listed, 0);
  assert.equal(r2.added, 0);
  assert.equal(mergeCandidates(file, [{ message_id: 'gmail:a' }]).added, 0);
  store.close();
});

// ── follow-up drafts ───────────────────────────────────────────────

const ENTRY = {
  num: 3, company: 'Acme', role: 'ML Engineer', status: 'applied', appliedDate: '2026-11-20', appDateSource: 'notes',
  urgency: 'overdue', followupCount: 0, contacts: [{ name: 'Dana Lee', email: 'dana@acme.com' }], nextFollowupDate: '2026-11-27',
};

test('first follow-up uses only tracker facts, a saved contact and a cv.md project, and passes the lint', () => {
  const d = draftForEntry(ENTRY, { candidateName: 'Alex Example', projects: ['RAG Search Engine'] });
  assert.equal(d.kind, 'followup');
  assert.equal(d.recipient, 'dana@acme.com');
  assert.equal(d.channel, 'email');
  assert.match(d.body, /^Hi Dana,/);
  assert.match(d.body, /ML Engineer role at Acme on November 20/);
  assert.match(d.body, /RAG Search Engine/);
  assert.match(d.body, /Alex Example$/);
  assert.deepEqual(lintDraft(d), []);
  assert.doesNotMatch(d.body, /\d+\s*(years|%)/, 'no numbers that are not in the tracker');
});

test('drafts follow the cadence: second is shorter, cold gets none, interview gets a thank-you, not-due gets none', () => {
  const second = draftForEntry({ ...ENTRY, followupCount: 1, contacts: [] }, { candidateName: 'Alex Example' });
  assert.equal(second.dedupeKey, 'followup:3:1');
  assert.equal(second.recipient, null);
  assert.equal(second.channel, 'linkedin');
  assert.match(second.body, /^Hi there,/);
  assert.equal(draftForEntry({ ...ENTRY, followupCount: 2 }, { candidateName: 'A' }), null);
  assert.equal(draftForEntry({ ...ENTRY, urgency: 'waiting' }, { candidateName: 'A' }), null);
  assert.equal(draftForEntry({ ...ENTRY, status: 'rejected' }, { candidateName: 'A' }), null);
  const ty = draftForEntry({ ...ENTRY, status: 'interview', urgency: 'urgent' }, { candidateName: 'Alex Example' });
  assert.equal(ty.kind, 'thankyou');
  assert.match(ty.body, /Thank you for taking the time/);
});

test('outreach needs a user-named contact and stays within LinkedIn\'s 300 characters', () => {
  assert.throws(() => outreachDraft({ company: 'Acme', role: 'X', candidateName: 'A' }), /never guesses/);
  const d = outreachDraft({ contactName: 'Dana Lee', company: 'Acme', role: 'Machine Learning Engineer, Large Scale Inference Platform', candidateName: 'Alex Example', projects: ['A Very Long Project Name '.repeat(8)] });
  assert.ok(d.body.length <= 300);
  assert.match(d.body, /^Hi Dana,/);
  assert.deepEqual(lintDraft(d), []);
  assert.ok(lintDraft({ kind: 'followup', body: 'Just checking in on [Company]' }).length >= 2);
});

test('follow-ups.md rows: canonical header, sequential numbers, directives below the table preserved, parseable by the cadence engine', () => {
  const dir = tmp();
  try {
    const f = join(dir, 'data', 'follow-ups.md');
    assert.equal(appendFollowupRow(f, { appNum: 3, date: '2026-12-03', company: 'Acme', role: 'ML | Engineer', channel: 'Email', contact: 'dana@acme.com', notes: 'Follow-up 1' }), 1);
    assert.ok(readFileSync(f, 'utf8').startsWith(FOLLOWUPS_HEADER));
    writeFileSync(f, `${readFileSync(f, 'utf8')}\n- next #3 2026-12-10 (set 2026-12-03)\n`);
    assert.equal(appendFollowupRow(f, { appNum: 3, date: '2026-12-10', company: 'Acme', role: 'ML Engineer', channel: 'LinkedIn', contact: '', notes: 'Follow-up 2' }), 2);
    const s = readFileSync(f, 'utf8');
    assert.ok(s.trimEnd().endsWith('- next #3 2026-12-10 (set 2026-12-03)'));
    const rows = parseFollowups(s);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].role, 'ML / Engineer');
    assert.equal(String(rows[1].appNum), '3');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── store queue + orchestration ────────────────────────────────────

test('draft queue: dedupe, allowed transitions only, edits return to pending', async () => {
  const store = await openStore(':memory:');
  const a = store.createDraft({ kind: 'followup', channel: 'email', body: 'hello', dedupeKey: 'k1' });
  assert.equal(a.created, true);
  assert.equal(store.createDraft({ kind: 'followup', channel: 'email', body: 'again', dedupeKey: 'k1' }).created, false);
  assert.throws(() => store.setDraftStatus(a.id, 'sent'), /pending → sent is not allowed/);
  store.setDraftStatus(a.id, 'approved');
  store.editDraft(a.id, { body: 'edited' });
  assert.equal(store.getDraft(a.id).status, 'pending');
  store.setDraftStatus(a.id, 'rejected');
  assert.throws(() => store.setDraftStatus(a.id, 'approved'));
  assert.throws(() => store.createDraft({ kind: 'spam', channel: 'email', body: 'x' }), /kind must be/);
  assert.throws(() => store.addTouch({ company: 'Acme', channel: 'carrier-pigeon' }), /channel must be/);
  store.close();
});

test('generateFollowupDrafts queues due drafts once and supersedes ones no longer due', async () => {
  const store = await openStore(':memory:');
  const { id: jobId } = store.upsertJob({ url: 'https://boards.greenhouse.io/acme/jobs/1', company: 'Acme', title: 'ML Engineer' });
  store.updateJob(jobId, { tracker_num: 3 });
  await store.runStage(jobId, 'fit', { v: 1 }, () => ({ relevant_projects: ['RAG Search Engine'] }));
  let t = generateFollowupDrafts({ store, entries: [ENTRY, { ...ENTRY, num: 4, followupCount: 2, urgency: 'cold' }], candidateName: 'Alex Example' });
  assert.deepEqual(t, { due: 1, created: 1, existing: 0, cold: 1, superseded: 0 });
  const [d] = store.listDrafts({ status: 'pending' });
  assert.equal(d.job_id, jobId);
  assert.match(d.body, /RAG Search Engine/);
  t = generateFollowupDrafts({ store, entries: [ENTRY], candidateName: 'Alex Example' });
  assert.equal(t.existing, 1);
  // Follow-up recorded elsewhere → count advanced → old draft superseded, new one queued.
  t = generateFollowupDrafts({ store, entries: [{ ...ENTRY, followupCount: 1 }], candidateName: 'Alex Example' });
  assert.equal(t.superseded, 1);
  assert.equal(t.created, 1);
  assert.throws(() => generateFollowupDrafts({ store, entries: [], candidateName: null }), /full_name/);
  store.close();
});

test('recordSent requires approval, writes the follow-ups row, and logs a touch', async () => {
  const dir = tmp();
  const store = await openStore(':memory:');
  try {
    generateFollowupDrafts({ store, entries: [ENTRY], candidateName: 'Alex Example' });
    const [d] = store.listDrafts({ status: 'pending' });
    const file = join(dir, 'follow-ups.md');
    const withLock = fn => fn();
    await assert.rejects(recordSent({ store, draftId: d.id, followupsFile: file, withLock, today: '2026-12-03' }), /approve it/);
    assert.equal(existsSync(file), false);
    store.setDraftStatus(d.id, 'approved');
    const r = await recordSent({ store, draftId: d.id, followupsFile: file, withLock, today: '2026-12-03' });
    assert.equal(r.followupNum, 1);
    const rows = parseFollowups(readFileSync(file, 'utf8'));
    assert.equal(rows[0].contact, 'dana@acme.com');
    assert.equal(rows[0].channel, 'Email');
    assert.equal(store.getDraft(d.id).status, 'sent');
    const [touch] = store.touches({ trackerNum: 3 });
    assert.equal(touch.direction, 'out');
    assert.equal(touch.draft_id, d.id);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ── CLI ────────────────────────────────────────────────────────────

function sandbox() {
  const dir = tmp();
  mkdirSync(join(dir, 'config'), { recursive: true });
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'config', 'profile.yml'), 'candidate:\n  full_name: "Alex Example"\n');
  return dir;
}
function ctx(dir, comm = {}) {
  let stdout = '', stderr = '';
  return {
    dataRoot: dir, env: {}, today: '2026-12-03',
    deps: { comm: { cadence: () => ({ metadata: { totalTracked: 1 }, entries: [ENTRY] }), withFollowupsLock: fn => fn(), interactive: async () => 0, ...comm } },
    stdout: { write: s => { stdout += s; } },
    stderr: { write: s => { stderr += s; } },
    get out() { return stdout; },
    get err() { return stderr; },
  };
}

test('CLI: followups draft → drafts show → approve → sent, end to end, without sending anything', async () => {
  const dir = sandbox();
  try {
    let c = ctx(dir);
    assert.equal(await main(['followups', 'draft'], c), 0);
    assert.match(c.out, /1 due, 1 new draft/);
    c = ctx(dir);
    assert.equal(await main(['drafts'], c), 0);
    const id = c.out.match(/^\s*(\d+)\s+pending/m)[1];
    c = ctx(dir);
    await main(['drafts', 'show', id], c);
    assert.match(c.out, /To: dana@acme\.com/);
    c = ctx(dir);
    assert.equal(await main(['drafts', 'sent', id], c), 1);
    assert.match(c.err, /approve it/);
    c = ctx(dir);
    assert.equal(await main(['drafts', 'approve', id], c), 0);
    assert.match(c.out, /Send it yourself/);
    c = ctx(dir);
    assert.equal(await main(['drafts', 'sent', id, '--contact', 'Dana Lee'], c), 0);
    assert.match(readFileSync(join(dir, 'data', 'follow-ups.md'), 'utf8'), /\| 1 \| 3 \| 2026-12-03 \| Acme \| ML Engineer \| Email \| Dana Lee \|/);
    c = ctx(dir);
    await main(['status'], c);
    assert.match(c.out, /Drafts: 0 pending · 0 approved \(not yet sent\) · 1 sent/);
    assert.match(c.out, /Gmail replies: not connected/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: approve refuses a draft that fails the lint unless forced; edit sends it back to pending', async () => {
  const dir = sandbox();
  try {
    await main(['followups', 'draft'], ctx(dir));
    const body = join(dir, 'body.txt');
    writeFileSync(body, 'Hi Dana, just checking in on [Company].');
    let c = ctx(dir);
    assert.equal(await main(['drafts', 'edit', '1', '--body-file', body], c), 0);
    c = ctx(dir);
    assert.equal(await main(['drafts', 'approve', '1'], c), 1);
    assert.match(c.err, /banned phrase/);
    c = ctx(dir);
    assert.equal(await main(['drafts', 'approve', '1', '--force'], c), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: network log/show/draft; contacts are never guessed', async () => {
  const dir = sandbox();
  try {
    const store = await openStore(join(dir, 'data', 'autopilot.db'));
    const { id } = store.upsertJob({ url: 'https://jobs.lever.co/acme/1', company: 'Acme', title: 'AI Engineer' });
    store.close();
    let c = ctx(dir);
    assert.equal(await main(['network', 'log', String(id), '--channel', 'linkedin', '--contact', 'Dana Lee', '--type', 'recruiter', '--note', 'connected'], c), 0);
    c = ctx(dir);
    assert.equal(await main(['network', 'log', 'Acme', '--channel', 'email', '--in', '--note', 'replied'], c), 0);
    c = ctx(dir);
    await main(['network', 'show', 'acme'], c);
    assert.match(c.out, /← email/);
    assert.match(c.out, /→ linkedin Dana Lee \(recruiter\)/);
    c = ctx(dir);
    assert.equal(await main(['network', 'draft', String(id)], c), 64);
    assert.match(c.err, /never guesses/);
    c = ctx(dir);
    assert.equal(await main(['network', 'draft', String(id), '--contact', 'Dana Lee'], c), 0);
    assert.match(c.out, /Queued outreach draft #1/);
    c = ctx(dir);
    assert.equal(await main(['network', 'log', 'Acme', '--channel', 'fax'], c), 64);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: replies fetch without credentials fails clearly, or skips quietly inside the cycle; review never invents candidates', async () => {
  const dir = sandbox();
  try {
    let c = ctx(dir);
    assert.equal(await main(['replies', 'fetch'], c), 1);
    assert.match(c.err, /gmail auth/);
    c = ctx(dir);
    assert.equal(await main(['replies', 'fetch', '--if-connected'], c), 0);
    let ran = false;
    c = ctx(dir, { interactive: async () => { ran = true; return 0; } });
    assert.equal(await main(['replies', 'review'], c), 0);
    assert.equal(ran, false, 'reply-watch.mjs would seed mock candidates when the file is missing');
    assert.match(c.out, /No reply candidates yet/);
    c = ctx(dir);
    assert.equal(await main(['gmail', 'auth'], c), 1);
    assert.match(c.err, /GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: replies fetch with credentials writes matched candidates to the data root', async () => {
  const dir = sandbox();
  try {
    writeFileSync(join(dir, '.env'), 'GMAIL_CLIENT_ID=cid\nGMAIL_CLIENT_SECRET=sec\nGMAIL_REFRESH_TOKEN=rt\n');
    const g = fakeGoogle([gmailMessage('a', { subject: 'Acme interview', body: 'schedule' }), gmailMessage('b', { from: 'x@y.com', subject: 'hi', body: 'personal' })]);
    const file = join(dir, 'data', 'reply-candidates.json');
    const c = ctx(dir, { fetchFn: g.fetchFn, match: async () => matchAcme, writeCandidates: async arr => writeFileSync(file, JSON.stringify(arr)) });
    const prev = process.env.CAREER_OPS_REPLY_CANDIDATES;
    delete process.env.CAREER_OPS_REPLY_CANDIDATES;
    try {
      assert.equal(await main(['replies', 'fetch', '--days', '7'], c), 0, c.err);
    } finally { if (prev !== undefined) process.env.CAREER_OPS_REPLY_CANDIDATES = prev; }
    assert.match(c.out, /1 matched a tracker row/);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved.map(x => x.message_id), ['gmail:a']);
    assert.ok(!JSON.stringify(saved).includes('personal'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
