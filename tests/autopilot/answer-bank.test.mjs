import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyQuestion, lookup, seedFromProfile, validateBank, mergeSeeds } from '../../autopilot/lib/answer-bank.mjs';

// Fictional candidate: never real personal data in tests.
const PROFILE = {
  candidate: { full_name: 'Alex Example', email: 'alex@example.com', phone: '+1 555 0100', location: 'Springfield, IL', linkedin: 'linkedin.com/in/alex-example', github: 'github.com/alex-example', portfolio_url: '' },
  location: { visa_status: 'F-1 OPT; will require H-1B sponsorship in the future', needs_sponsorship: true },
  compensation: { target_range: '$100K-140K', location_flexibility: 'Open to relocation anywhere in the US' },
};

test('classifyQuestion: sponsorship wins over work authorization', () => {
  assert.equal(classifyQuestion('Are you legally authorized to work in the United States without visa sponsorship?'), 'sponsorship');
  assert.equal(classifyQuestion('Will you now or in the future require immigration sponsorship for work authorization?'), 'sponsorship');
  assert.equal(classifyQuestion('Are you legally authorized to work in the United States?'), 'work_authorization');
  assert.equal(classifyQuestion('Are you a U.S. citizen or permanent resident?'), 'work_authorization');
  assert.equal(classifyQuestion('Gender identity'), 'eeo');
  assert.equal(classifyQuestion('Are you a protected veteran?'), 'eeo');
  assert.equal(classifyQuestion('I certify that the information provided is true and complete'), 'legal');
  assert.equal(classifyQuestion('What are your salary expectations?'), 'salary');
  assert.equal(classifyQuestion('LinkedIn Profile'), 'links');
  assert.equal(classifyQuestion('Describe a hard bug you fixed'), 'other');
});

test('seedFromProfile only uses fields that exist, all unverified, all sourced', () => {
  const seeds = seedFromProfile(PROFILE);
  assert.deepEqual(validateBank(seeds), []);
  assert.ok(seeds.every(s => s.verified === false && s.source.startsWith('config/profile.yml')));
  assert.equal(seeds.find(s => s.id === 'portfolio'), undefined, 'empty field not seeded');
  assert.equal(seeds.find(s => s.id === 'linkedin').answer, 'https://linkedin.com/in/alex-example');
  assert.equal(seeds.find(s => s.id === 'needs_sponsorship').answer, 'Yes');
  assert.equal(seeds.find(s => /authori[sz]ed/.test(s.id)), undefined, 'no legal yes/no conclusion is seeded');
  assert.equal(seeds.find(s => s.category === 'eeo'), undefined);
});

test('immigration questions always pause, even when verified', () => {
  const bank = seedFromProfile(PROFILE).map(e => ({ ...e, verified: true }));
  const r = lookup(bank, 'Will you now or in the future require visa sponsorship?');
  assert.equal(r.answer, 'Yes');
  assert.equal(r.pause_for_review, true);
  assert.match(r.reasons.join(' '), /always go to the candidate/);
});

test('inverted "without sponsorship" phrasing never gets the stored Yes', () => {
  const bank = seedFromProfile(PROFILE).map(e => ({ ...e, verified: true }));
  for (const q of [
    'Are you authorized to work in the US without requiring visa sponsorship?',
    'Can you work in the US without sponsorship now or in the future?',
    'Do you not require sponsorship?',
  ]) {
    const r = lookup(bank, q);
    assert.equal(r.answer, null, q);
    assert.equal(r.pause_for_review, true);
  }
});

test('verified non-sensitive answers fill without pausing; unverified ones pause', () => {
  const seeds = seedFromProfile(PROFILE);
  assert.equal(lookup(seeds, 'GitHub URL').pause_for_review, true, 'unverified pauses');
  const bank = seeds.map(e => ({ ...e, verified: true }));
  const r = lookup(bank, 'GitHub URL');
  assert.equal(r.answer, 'https://github.com/alex-example');
  assert.equal(r.pause_for_review, false);
});

test('unknown questions get no answer', () => {
  const r = lookup(seedFromProfile(PROFILE), 'Why do you want to work here?');
  assert.equal(r.answer, null);
  assert.equal(r.pause_for_review, true);
});

test('validateBank catches missing source, duplicates, bad category', () => {
  const problems = validateBank([
    { id: 'a', category: 'contact', patterns: ['x'], answer: 'y' },
    { id: 'a', category: 'contact', patterns: ['x'], answer: 'y', source: 's' },
    { id: 'b', category: 'nope', patterns: [], answer: '', source: 's' },
  ]);
  assert.ok(problems.some(p => /missing source/.test(p)));
  assert.ok(problems.some(p => /duplicate id/.test(p)));
  assert.ok(problems.some(p => /unknown category/.test(p)));
  assert.ok(problems.some(p => /empty answer/.test(p)));
  assert.ok(problems.some(p => /at least one pattern/.test(p)));
});

test('mergeSeeds never overwrites the user entry', () => {
  const mine = [{ id: 'email', category: 'contact', patterns: ['email'], answer: 'mine@example.com', source: 'user-stated 2026-01-01', verified: true }];
  const { entries, added } = mergeSeeds(mine, seedFromProfile(PROFILE));
  assert.equal(entries.find(e => e.id === 'email').answer, 'mine@example.com');
  assert.ok(!added.includes('email'));
  assert.ok(added.includes('github'));
});
