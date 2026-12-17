import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectListings, fetchListings, listingsUrl } from '../../autopilot/lib/github-lists.mjs';

const NOW = Date.parse('2026-11-28T00:00:00Z');
const day = d => Math.floor((NOW - d * 86400000) / 1000);
const L = (over = {}) => ({ company_name: 'Acme', title: 'Software Engineer', active: true, is_visible: true, date_posted: day(2), url: 'https://boards.greenhouse.io/acme/jobs/1', locations: ['San Francisco, CA'], sponsorship: 'Other', ...over });

test('selectListings keeps active, recent, US, on-target postings and sets aside citizenship-required ones', () => {
  const listings = [
    L(),
    L({ url: 'https://x.example.com/2', active: false }),
    L({ url: 'https://x.example.com/3', is_visible: false }),
    L({ url: 'https://x.example.com/4', date_posted: day(45) }),
    L({ url: 'https://x.example.com/5', title: 'Hardware Technician' }),
    L({ url: 'https://x.example.com/6', locations: ['Lincoln, UK'] }),
    L({ url: 'http://insecure.example.com/7' }),
    L({ url: 'https://x.example.com/8', sponsorship: 'U.S. Citizenship is Required' }),
    L({ url: 'https://x.example.com/9', locations: ['Remote in USA'], sponsorship: 'Offers Sponsorship' }),
  ];
  const r = selectListings(listings, { repo: 'o/r', now: NOW, titleOk: t => /software/i.test(t) });
  assert.deepEqual(r.offers.map(o => o.url), ['https://boards.greenhouse.io/acme/jobs/1', 'https://x.example.com/9']);
  assert.equal(r.citizenshipRequired.length, 1);
  assert.deepEqual(r.counts, { total: 9, inactive: 2, old: 1, title: 1, location: 1, bad_url: 1, citizenship: 1, kept: 2 });
  assert.equal(r.offers[0].source, 'github:o/r');
  assert.equal(r.offers[0].postedAt, day(2) * 1000);
  assert.equal(r.offers[1].sponsorship, 'Offers Sponsorship');
});

test('fetchListings uses the ETag for incremental fetches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-gh-'));
  try {
    const calls = [];
    const fetchImpl = async (url, { headers }) => {
      calls.push(headers['if-none-match'] ?? null);
      if (headers['if-none-match'] === '"v1"') return { status: 304, ok: false };
      return { status: 200, ok: true, json: async () => [L()], headers: { get: k => (k === 'etag' ? '"v1"' : null) } };
    };
    assert.equal((await fetchListings('o/r', { cacheDir: dir, fetchImpl })).status, 'fresh');
    assert.equal((await fetchListings('o/r', { cacheDir: dir, fetchImpl })).status, 'unchanged');
    assert.deepEqual(calls, [null, '"v1"']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('listingsUrl rejects path tricks', () => {
  assert.equal(listingsUrl('SimplifyJobs/New-Grad-Positions'), 'https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json');
  assert.throws(() => listingsUrl('../../etc'), /bad repo/);
  assert.throws(() => listingsUrl('a/b/c'), /bad repo/);
});
