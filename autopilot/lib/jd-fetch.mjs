// autopilot/lib/jd-fetch.mjs — get a posting's JD text without a browser.
//
// Order: the ATS public API (jd-years.mjs fetchJdText: Greenhouse, Ashby,
// Lever, …) → amazon.jobs search API by job id → the page's own schema.org
// JobPosting or main text (lib/jd-page-fetch.mjs). No scraping behind logins,
// no bot-check evasion: a page that refuses us is reported as unreadable.
//
// Returns { text, method } | { closed: true, evidence } | null.

import { fetchJdText } from '../../jd-years.mjs';
import { fetchJdFromPage } from '../../lib/jd-page-fetch.mjs';
import { DEFAULT_USER_AGENT } from '../../user-agent.mjs';

const AMAZON_ID = /^https?:\/\/(?:www\.)?amazon\.jobs\/(?:[a-z-]+\/)?jobs\/(\d+)/i;

export async function fetchAmazonJd(url, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const m = String(url).match(AMAZON_ID);
  if (!m) return null;
  const id = m[1];
  const res = await fetchImpl(`https://www.amazon.jobs/en/search.json?base_query=${id}&result_limit=10`, {
    headers: { 'user-agent': DEFAULT_USER_AGENT, accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const body = await res.json();
  const job = (body?.jobs ?? []).find(j => String(j.id_icims) === id);
  if (!job) return null;
  const text = [job.title, job.description, 'BASIC QUALIFICATIONS', job.basic_qualifications, 'PREFERRED QUALIFICATIONS', job.preferred_qualifications]
    .filter(Boolean).join('\n\n');
  return text.trim() ? { text, method: 'amazon-search-api' } : null;
}

export async function fetchJd(url, deps = {}) {
  const api = deps.fetchJdText ?? fetchJdText;
  const amazon = deps.fetchAmazonJd ?? fetchAmazonJd;
  const page = deps.fetchJdFromPage ?? fetchJdFromPage;
  try {
    const t = await api(url);
    if (t && t.trim()) return { text: t, method: 'ats-api' };
  } catch { /* fall through */ }
  try {
    const a = await amazon(url);
    if (a) return a;
  } catch { /* fall through */ }
  try {
    const p = await page(url);
    if (p?.closed) return { closed: true, evidence: p.evidence ?? 'page says the posting is closed' };
    if (p?.text && p.text.trim()) return { text: p.text, method: `page:${p.method ?? 'html'}` };
  } catch { /* fall through */ }
  return null;
}
