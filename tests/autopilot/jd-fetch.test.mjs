import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchJd, fetchAmazonJd } from '../../autopilot/lib/jd-fetch.mjs';

const amazonBody = { jobs: [{ id_icims: '42', title: 'SDE II', description: 'Build things.', basic_qualifications: '3+ years', preferred_qualifications: 'C++' }] };
const fakeFetch = body => async () => ({ ok: true, json: async () => body });

test('amazon: reads the search API by job id and ignores other ids', async () => {
  const r = await fetchAmazonJd('https://www.amazon.jobs/en/jobs/42/sde-ii', { fetchImpl: fakeFetch(amazonBody) });
  assert.equal(r.method, 'amazon-search-api');
  assert.match(r.text, /BASIC QUALIFICATIONS\n\n3\+ years/);
  assert.equal(await fetchAmazonJd('https://www.amazon.jobs/en/jobs/43/x', { fetchImpl: fakeFetch(amazonBody) }), null);
  assert.equal(await fetchAmazonJd('https://example.com/jobs/42', { fetchImpl: fakeFetch(amazonBody) }), null);
});

test('fetchJd falls through API → amazon → page and reports closure', async () => {
  const none = async () => null;
  const throws = async () => { throw new Error('x'); };
  assert.deepEqual(await fetchJd('u', { fetchJdText: async () => 'api text', fetchAmazonJd: throws, fetchJdFromPage: throws }), { text: 'api text', method: 'ats-api' });
  assert.equal((await fetchJd('u', { fetchJdText: throws, fetchAmazonJd: async () => ({ text: 'a', method: 'amazon-search-api' }), fetchJdFromPage: none })).method, 'amazon-search-api');
  assert.deepEqual(await fetchJd('u', { fetchJdText: none, fetchAmazonJd: none, fetchJdFromPage: async () => ({ closed: true, evidence: 'HTTP 404' }) }), { closed: true, evidence: 'HTTP 404' });
  assert.equal((await fetchJd('u', { fetchJdText: none, fetchAmazonJd: none, fetchJdFromPage: async () => ({ text: 'page', method: 'jsonld' }) })).method, 'page:jsonld');
  assert.equal(await fetchJd('u', { fetchJdText: none, fetchAmazonJd: none, fetchJdFromPage: none }), null);
});
