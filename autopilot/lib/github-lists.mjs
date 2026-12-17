// autopilot/lib/github-lists.mjs — job-list repositories on GitHub as a
// discovery source.
//
// Reads the structured listings file that SimplifyJobs-format repos publish
// (`.github/scripts/listings.json`, raw.githubusercontent.com): public data,
// one HTTP GET, no scraping, no authentication. Only the listing data is used;
// no code is copied from those repositories.
//
// Incremental: the ETag of the last fetch is kept in
// data/cache/autopilot/github-<repo>.json and sent as If-None-Match, so an
// unchanged list costs one 304.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { DEFAULT_USER_AGENT } from '../../user-agent.mjs';

export const DEFAULT_REPOS = Object.freeze(['SimplifyJobs/New-Grad-Positions']);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function listingsUrl(repo, branch = 'dev') {
  if (!REPO_RE.test(repo)) throw new Error(`bad repo name: ${repo}`);
  return `https://raw.githubusercontent.com/${repo}/${branch}/.github/scripts/listings.json`;
}

/**
 * Fetch a repo's listings with ETag caching.
 * Returns { status: 'fresh' | 'unchanged', listings? }.
 */
export async function fetchListings(repo, { cacheDir, fetchImpl = fetch, timeoutMs = 60000 } = {}) {
  const cacheFile = cacheDir ? join(cacheDir, `github-${repo.replace('/', '__')}.json`) : null;
  const cached = cacheFile && existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : null;
  const headers = { 'user-agent': DEFAULT_USER_AGENT, accept: 'application/json' };
  if (cached?.etag) headers['if-none-match'] = cached.etag;
  const res = await fetchImpl(listingsUrl(repo), { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 304) return { status: 'unchanged' };
  if (!res.ok) throw new Error(`${repo}: HTTP ${res.status}`);
  const listings = await res.json();
  if (!Array.isArray(listings)) throw new Error(`${repo}: listings.json is not an array`);
  if (cacheFile) {
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, JSON.stringify({ etag: res.headers?.get?.('etag') ?? null, fetched_at: new Date().toISOString() }));
  }
  return { status: 'fresh', listings };
}

const US_HINT = /\b(USA?|United States|Remote(?! (?:in )?(?:UK|Canada|EU|Europe|India))|[A-Z][a-z]+(?: [A-Z][a-z]+)*, (?:AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY))\b/;

/**
 * Turn listings into scanner-shaped offers.
 * opts: { repo, now, maxAgeDays, titleOk(title), locationOk(location) }
 * Returns { offers, citizenshipRequired, counts }.
 */
export function selectListings(listings, { repo, now = Date.now(), maxAgeDays = 30, titleOk = () => true, locationOk = null } = {}) {
  const counts = { total: listings.length, inactive: 0, old: 0, title: 0, location: 0, bad_url: 0, citizenship: 0, kept: 0 };
  const offers = [];
  const citizenshipRequired = [];
  for (const l of listings) {
    if (!l || l.active !== true || l.is_visible === false) { counts.inactive++; continue; }
    const postedMs = Number(l.date_posted) * 1000;
    if (Number.isFinite(postedMs) && now - postedMs > maxAgeDays * 86400000) { counts.old++; continue; }
    if (!/^https:\/\//.test(String(l.url ?? ''))) { counts.bad_url++; continue; }
    const title = String(l.title ?? '').trim();
    if (!title || !titleOk(title)) { counts.title++; continue; }
    const location = (Array.isArray(l.locations) ? l.locations : []).join(' · ');
    const inUs = locationOk ? locationOk(location) || US_HINT.test(location) : US_HINT.test(location);
    if (!inUs) { counts.location++; continue; }
    const offer = {
      url: l.url,
      company: String(l.company_name ?? '').trim() || null,
      title,
      location,
      postedAt: Number.isFinite(postedMs) ? postedMs : undefined,
      source: `github:${repo}`,
      sponsorship: l.sponsorship ?? null,
    };
    if (l.sponsorship === 'U.S. Citizenship is Required') { counts.citizenship++; citizenshipRequired.push(offer); continue; }
    counts.kept++;
    offers.push(offer);
  }
  return { offers, citizenshipRequired, counts };
}
