// autopilot/lib/answer-bank.mjs — verified answers to recurring application
// questions, kept in the user layer at data/answer-bank.yml.
//
// Rules:
//   - Every entry names its `source` (a profile field, cv.md, or
//     "user-stated YYYY-MM-DD"). Entries seeded from config/profile.yml start
//     `verified: false`; only the candidate flips them (`answers verify <id>`).
//   - Questions in PAUSE_CATEGORIES (work authorization, sponsorship, legal
//     declarations, demographics/EEO, salary, background checks) ALWAYS return
//     pause_for_review: true, even with a verified answer. The answer is a
//     draft for the candidate to confirm on the form, never a silent fill.
//   - An unknown question returns no answer. Nothing is invented.

export const CATEGORIES = Object.freeze([
  'sponsorship',
  'work_authorization',
  'legal',
  'eeo',
  'salary',
  'background_check',
  'relocation',
  'start_date',
  'contact',
  'links',
  'referral_source',
  'other',
]);

export const PAUSE_CATEGORIES = new Set(['sponsorship', 'work_authorization', 'legal', 'eeo', 'salary', 'background_check']);

// Ordered: the first matching rule wins. Sponsorship sits before work
// authorization because "authorized to work without sponsorship" is a
// sponsorship question, and its honest answer differs.
const CATEGORY_RULES = [
  ['sponsorship', /\b(sponsor(ship)?|h-?1b|visa status|immigration (status|support)|require (a )?visa|employment[- ]based visa|ead\b|without (requiring )?(current or future )?visa)/i],
  ['work_authorization', /\b(authori[sz]ed to work|legally (authori[sz]ed|eligible|able) to work|eligib(le|ility) to work|right to work|work authori[sz]ation|work permit|citizen(ship)?|permanent resident|green card)/i],
  ['eeo', /\b(gender|race|ethnic|hispanic|latino|veteran|disabilit|sexual orientation|pronoun|transgender|demographic|self[- ]identif)/i],
  ['background_check', /\b(background check|drug (test|screen)|criminal|convicted|felony)/i],
  ['legal', /\b(non[- ]?compete|non[- ]?solicit|agree(ment)?|certify|attest|acknowledge|consent|declare|terms|privacy (notice|policy)|true and (complete|accurate)|18 years|of legal age)/i],
  ['salary', /\b(salary|compensation|pay (expectation|range)|desired (pay|rate)|expected (pay|comp)|current (ctc|pay))/i],
  ['relocation', /\b(relocat|willing to move|commute|on[- ]?site|in[- ]office|hybrid)/i],
  ['start_date', /\b(start date|notice period|when can you (start|begin)|earliest (start|availability)|available to start)/i],
  ['referral_source', /\b(how did you (hear|find)|where did you (hear|find)|referr(ed|al))/i],
  ['links', /\b(linkedin|github|portfolio|website|personal site|url)\b/i],
  ['contact', /\b(first name|last name|full name|legal name|preferred name|e-?mail|phone|mobile|address|city|location)\b/i],
];

export function classifyQuestion(text) {
  const q = String(text ?? '');
  for (const [category, re] of CATEGORY_RULES) if (re.test(q)) return category;
  return 'other';
}

const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Validate a bank (array of entries). Returns a list of problems; empty = valid. */
export function validateBank(entries) {
  const problems = [];
  if (!Array.isArray(entries)) return ['answer bank must be a YAML list of entries'];
  const ids = new Set();
  entries.forEach((e, i) => {
    const where = e?.id ? `entry "${e.id}"` : `entry #${i + 1}`;
    if (!e || typeof e !== 'object') { problems.push(`${where}: not an object`); return; }
    if (!e.id || typeof e.id !== 'string') problems.push(`${where}: missing id`);
    else if (ids.has(e.id)) problems.push(`${where}: duplicate id`);
    else ids.add(e.id);
    if (!CATEGORIES.includes(e.category)) problems.push(`${where}: unknown category "${e.category}"`);
    if (e.answer == null || String(e.answer).trim() === '') problems.push(`${where}: empty answer`);
    if (!e.source || String(e.source).trim() === '') problems.push(`${where}: missing source (where the answer comes from)`);
    if (!Array.isArray(e.patterns) || e.patterns.length === 0) problems.push(`${where}: needs at least one pattern`);
    if (e.verified !== undefined && typeof e.verified !== 'boolean') problems.push(`${where}: verified must be true or false`);
    if (e.refuse_if !== undefined && !Array.isArray(e.refuse_if)) problems.push(`${where}: refuse_if must be a list`);
  });
  return problems;
}

/**
 * Find the answer for a form question.
 * Returns { category, answer, entry, pause_for_review, reasons }.
 * answer is null when nothing in the bank matches; the caller must then pause.
 */
export function lookup(entries, question) {
  const category = classifyQuestion(question);
  const q = norm(question);
  const reasons = [];
  let best = null;
  let bestLen = 0;
  for (const e of entries ?? []) {
    for (const p of e.patterns ?? []) {
      const np = norm(p);
      if (np && q.includes(np) && np.length > bestLen) { best = e; bestLen = np.length; }
    }
  }
  if (!best) {
    reasons.push('no verified answer in the bank for this question');
    return { category, answer: null, entry: null, pause_for_review: true, reasons };
  }
  const refused = (best.refuse_if ?? []).find(r => q.includes(norm(r)));
  if (refused) {
    reasons.push(`question contains "${refused}", which inverts answer "${best.id}": answer it on the form yourself`);
    return { category, answer: null, entry: best, pause_for_review: true, reasons };
  }
  if (PAUSE_CATEGORIES.has(category) || PAUSE_CATEGORIES.has(best.category)) {
    reasons.push(`${PAUSE_CATEGORIES.has(category) ? category : best.category} questions always go to the candidate`);
  }
  if (best.verified !== true) reasons.push(`answer "${best.id}" is not verified yet`);
  return { category, answer: String(best.answer), entry: best, pause_for_review: reasons.length > 0, reasons };
}

/**
 * Draft entries from config/profile.yml. Only fields that exist are used;
 * every entry is verified: false and names the exact field it came from.
 */
export function seedFromProfile(profile) {
  const c = profile?.candidate ?? {};
  const loc = profile?.location ?? {};
  const comp = profile?.compensation ?? {};
  const out = [];
  const add = (id, category, patterns, answer, source, note) => {
    if (answer == null || String(answer).trim() === '') return;
    out.push({ id, category, patterns, answer: String(answer), source, verified: false, ...(note ? { note } : {}) });
  };
  add('full_name', 'contact', ['full name', 'legal name', 'your name'], c.full_name, 'config/profile.yml candidate.full_name');
  add('email', 'contact', ['email', 'e mail'], c.email, 'config/profile.yml candidate.email');
  add('phone', 'contact', ['phone', 'mobile'], c.phone, 'config/profile.yml candidate.phone');
  add('current_location', 'contact', ['current location', 'where are you located', 'city'], c.location, 'config/profile.yml candidate.location');
  const url = v => (v && !/^https?:\/\//i.test(v) ? `https://${v}` : v);
  add('linkedin', 'links', ['linkedin'], url(c.linkedin), 'config/profile.yml candidate.linkedin');
  add('github', 'links', ['github'], url(c.github), 'config/profile.yml candidate.github');
  add('portfolio', 'links', ['portfolio', 'website', 'personal site'], url(c.portfolio_url), 'config/profile.yml candidate.portfolio_url');
  if (typeof loc.needs_sponsorship === 'boolean') {
    add('needs_sponsorship', 'sponsorship',
      ['require sponsorship', 'require visa sponsorship', 'need sponsorship', 'sponsorship now or in the future', 'require immigration sponsorship', 'future require sponsorship'],
      loc.needs_sponsorship ? 'Yes' : 'No', 'config/profile.yml location.needs_sponsorship',
      loc.visa_status ? `Context (location.visa_status): ${loc.visa_status}` : undefined);
    // "Are you authorized to work WITHOUT sponsorship?" asks the inverse: the
    // stored Yes would be the wrong answer. Never offer it for that phrasing.
    out[out.length - 1].refuse_if = ['without', 'no need for', 'not require', 'not need'];
  }
  if (loc.visa_status) {
    add('visa_status', 'sponsorship', ['current visa status', 'visa status', 'immigration status'], loc.visa_status, 'config/profile.yml location.visa_status');
  }
  if (comp.target_range) {
    add('salary_expectation', 'salary', ['salary expectation', 'desired salary', 'expected compensation', 'compensation expectation', 'desired pay'], comp.target_range, 'config/profile.yml compensation.target_range');
  }
  if (comp.location_flexibility) {
    add('relocation', 'relocation', ['relocate', 'relocation', 'willing to move'], comp.location_flexibility, 'config/profile.yml compensation.location_flexibility');
  }
  // Deliberately NOT seeded: "authorized to work in the US" (a legal
  // conclusion the profile does not state as a yes/no), EEO answers,
  // legal declarations, start date. The candidate adds those as user-stated.
  return out;
}

/** Merge seeds into an existing bank without touching entries the user has. */
export function mergeSeeds(existing, seeds) {
  const have = new Set((existing ?? []).map(e => e.id));
  const added = seeds.filter(s => !have.has(s.id));
  return { entries: [...(existing ?? []), ...added], added: added.map(s => s.id) };
}
