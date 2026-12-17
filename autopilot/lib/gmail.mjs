// autopilot/lib/gmail.mjs — read-only Gmail reply ingestion.
//
// Turns employer replies in the user's inbox into reply candidates for the
// existing reply-watch.mjs review (data/reply-candidates.json). It never
// sends, labels, archives, or deletes mail: the only scope it asks for is
// gmail.readonly, and the only Gmail endpoints it calls are messages.list and
// messages.get.
//
// Privacy: a message is kept only when it is DMARC-authenticated AND
// reply-matcher.mjs ties it to a tracker row. Everything else is marked seen
// (by Gmail id alone) and dropped, so personal mail never lands on disk.
//
// Email text is untrusted input. It is truncated, stripped of control
// characters, and only ever read by the deterministic keyword classifier in
// reply-matcher.mjs; no model reads it here.
//
// Credentials: GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN in
// the data root's .env (the same keys the bundled gmail plugin uses). The
// loopback consent helper below writes the refresh token there, mode 600.

import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { isAuthenticEmail, getMessageBody } from '../../plugins/gmail/_helpers.mjs';
import { localToday } from '../../lib/local-today.mjs';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const ENV_KEYS = ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN'];

const BODY_LIMIT = 2000;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤﻿]/g;

export class GmailError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GmailError';
    this.code = code;
  }
}

// ── .env handling ──────────────────────────────────────────────────

/** Minimal KEY=value reader for the keys this module needs (no expansion). */
export function readEnvFile(file) {
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Credentials from the environment first, then the data root's .env. */
export function loadCredentials(env, envFile) {
  const file = readEnvFile(envFile);
  const pick = k => (env?.[k] || file[k] || '').trim();
  return { clientId: pick('GMAIL_CLIENT_ID'), clientSecret: pick('GMAIL_CLIENT_SECRET'), refreshToken: pick('GMAIL_REFRESH_TOKEN') };
}

export function missingCredentials(creds) {
  return [['GMAIL_CLIENT_ID', creds.clientId], ['GMAIL_CLIENT_SECRET', creds.clientSecret], ['GMAIL_REFRESH_TOKEN', creds.refreshToken]]
    .filter(([, v]) => !v).map(([k]) => k);
}

/**
 * Set KEY=value lines in an .env file, replacing existing keys in place and
 * keeping every other line. The file ends up mode 600.
 */
export function writeEnvVars(file, vars) {
  for (const [k, v] of Object.entries(vars)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new GmailError('bad_env_key', `bad .env key ${k}`);
    if (/[\r\n]/.test(String(v))) throw new GmailError('bad_env_value', `${k} contains a newline`);
  }
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  if (lines.length && lines.at(-1) === '') lines.pop();
  const done = new Set();
  const next = lines.map(line => {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && m[1] in vars) { done.add(m[1]); return `${m[1]}=${vars[m[1]]}`; }
    return line;
  });
  for (const [k, v] of Object.entries(vars)) if (!done.has(k)) next.push(`${k}=${v}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${next.join('\n')}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

// ── OAuth ──────────────────────────────────────────────────────────

export async function accessToken({ clientId, clientSecret, refreshToken }, fetchFn = globalThis.fetch) {
  const res = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
  });
  if (!res.ok) {
    // Never echo the response body: on some errors it repeats request fields.
    const code = res.status === 400 || res.status === 401 ? 'auth_failed' : 'token_http';
    throw new GmailError(code, `Gmail token refresh failed (HTTP ${res.status}). Re-run: node autopilot/cli.mjs gmail auth`);
  }
  const data = await res.json();
  if (!data.access_token) throw new GmailError('auth_failed', 'Gmail token refresh returned no access token');
  if (data.scope && !scopeIsReadOnly(data.scope)) {
    throw new GmailError('scope_too_broad', `the token grants more than gmail.readonly (${data.scope}); re-run gmail auth`);
  }
  return data.access_token;
}

/** True when every granted scope is read-only Gmail (or the harmless openid/email ones). */
export function scopeIsReadOnly(scopeString) {
  const ok = new Set([GMAIL_SCOPE, 'openid', 'email', 'https://www.googleapis.com/auth/userinfo.email']);
  return String(scopeString).split(/\s+/).filter(Boolean).every(s => ok.has(s));
}

export function pkcePair() {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildAuthUrl({ clientId, redirectUri, state, challenge }) {
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GMAIL_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

/**
 * Desktop-app consent flow on a 127.0.0.1 loopback port (Google's documented
 * flow for installed apps). Resolves { refreshToken, scope }. The user signs in
 * in their own browser; nothing here sees their password.
 */
export async function loopbackAuth({ clientId, clientSecret, fetchFn = globalThis.fetch, onUrl, timeoutMs = 5 * 60_000, port = 0 }) {
  if (!clientId || !clientSecret) throw new GmailError('no_client', 'set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env first');
  const state = randomBytes(16).toString('hex');
  const { verifier, challenge } = pkcePair();

  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const redirectUri = `http://127.0.0.1:${server.address().port}/`;

  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new GmailError('timeout', 'no consent within the time limit')), timeoutMs);
      server.on('request', (req, res) => {
        const u = new URL(req.url, redirectUri);
        if (u.pathname !== '/') { res.writeHead(404).end(); return; }
        const done = (status, msg, err, value) => {
          res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(msg);
          clearTimeout(timer);
          if (err) reject(err); else resolve(value);
        };
        if (u.searchParams.get('state') !== state) return done(400, 'State mismatch. Close this tab and run gmail auth again.', new GmailError('state_mismatch', 'OAuth state mismatch'));
        if (u.searchParams.get('error')) return done(400, 'Consent was not granted. You can close this tab.', new GmailError('denied', `consent not granted (${u.searchParams.get('error')})`));
        const c = u.searchParams.get('code');
        if (!c) return done(400, 'No authorization code.', new GmailError('no_code', 'no authorization code'));
        done(200, 'career-ops has read-only Gmail access. You can close this tab.', null, c);
      });
      Promise.resolve(onUrl?.(buildAuthUrl({ clientId, redirectUri, state, challenge }))).catch(() => {});
    });

    const res = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri }).toString(),
    });
    if (!res.ok) throw new GmailError('exchange_failed', `code exchange failed (HTTP ${res.status})`);
    const data = await res.json();
    if (!data.refresh_token) throw new GmailError('no_refresh_token', 'Google returned no refresh token; remove the app at myaccount.google.com/permissions and retry');
    if (data.scope && !scopeIsReadOnly(data.scope)) throw new GmailError('scope_too_broad', `granted scopes exceed gmail.readonly: ${data.scope}`);
    return { refreshToken: data.refresh_token, scope: data.scope ?? GMAIL_SCOPE };
  } finally {
    server.close();
  }
}

// ── reading replies ────────────────────────────────────────────────

/** Inbox mail newer than N days, without promotions, social, chats, or the user's own sent mail. */
export function buildQuery(days = 14) {
  const d = Number(days);
  if (!Number.isInteger(d) || d <= 0 || d > 365) throw new GmailError('bad_days', `days must be 1-365 (got ${days})`);
  return `newer_than:${d}d -in:sent -in:chats -in:drafts -category:promotions -category:social`;
}

export function cleanText(s, limit = BODY_LIMIT) {
  return String(s ?? '')
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(CONTROL, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

const header = (headers, name) => headers.find(h => h.name?.toLowerCase() === name)?.value ?? '';

/** One Gmail message → the candidate shape reply-watch.mjs reads. */
export function toCandidate(msg) {
  const headers = msg.payload?.headers ?? [];
  const ms = Number(msg.internalDate);
  return {
    message_id: `gmail:${msg.id}`,
    from: cleanText(header(headers, 'from'), 300),
    subject: cleanText(header(headers, 'subject'), 300),
    body_snippet: cleanText(getMessageBody(msg.payload) || msg.snippet || ''),
    received_at: Number.isFinite(ms) && ms > 0 ? localToday(new Date(ms)) : null,
    signal: null,
    source: 'gmail',
  };
}

/**
 * Fetch recent inbox messages and keep only authenticated ones that match a
 * tracker row.
 *
 * @param {object} o
 * @param {{clientId,clientSecret,refreshToken}} o.creds
 * @param {Function} o.fetchFn         fetch-compatible
 * @param {Set<string>} o.seen         Gmail ids already handled (mutated: new ids are added)
 * @param {Function} o.match           (candidate) → match result from reply-matcher, or null
 * @param {number} [o.days]
 * @param {number} [o.maxMessages]     cap per run (memory and quota)
 */
export async function fetchReplyCandidates({ creds, fetchFn = globalThis.fetch, seen = new Set(), match, days = 14, maxMessages = 150 }) {
  const missing = missingCredentials(creds);
  if (missing.length) throw new GmailError('no_credentials', `missing ${missing.join(', ')} in .env (see autopilot/docs/SETUP.md → Gmail)`);
  const token = await accessToken(creds, fetchFn);
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const get = async url => {
    const res = await fetchFn(url, auth);
    if (!res.ok) throw new GmailError('gmail_http', `Gmail API HTTP ${res.status}`);
    return res.json();
  };

  const q = encodeURIComponent(buildQuery(days));
  const ids = [];
  let pageToken = null;
  do {
    const data = await get(`${GMAIL_API}/messages?q=${q}&maxResults=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`);
    for (const m of data.messages ?? []) if (!seen.has(m.id)) ids.push(m.id);
    pageToken = data.nextPageToken;
  } while (pageToken && ids.length < maxMessages);

  const tally = { listed: ids.length, fetched: 0, kept: 0, spoofed: 0, unmatched: 0, errors: 0, capped: Math.max(0, ids.length - maxMessages) };
  const candidates = [];
  for (const id of ids.slice(0, maxMessages)) {
    let msg;
    try {
      msg = await get(`${GMAIL_API}/messages/${encodeURIComponent(id)}?format=full`);
    } catch {
      tally.errors++;
      continue; // not marked seen: the next run tries again
    }
    tally.fetched++;
    seen.add(id);
    if (!isAuthenticEmail(msg.payload?.headers ?? [])) { tally.spoofed++; continue; }
    const cand = toCandidate(msg);
    const m = match(cand);
    if (!m || m.signals?.includes('no-match')) { tally.unmatched++; continue; }
    candidates.push({ ...cand, match: { application_num: m.application_num ?? null, application_nums: m.application_nums ?? null, confidence: m.confidence, signals: m.signals ?? [] } });
    tally.kept++;
  }
  return { candidates, tally };
}

/** Append candidates to the reply-candidates JSON array, skipping message ids already there. */
export function mergeCandidates(existing, incoming) {
  const have = new Set(existing.map(c => c?.message_id));
  const added = incoming.filter(c => !have.has(c.message_id));
  return { merged: [...existing, ...added], added: added.length };
}
