// autopilot/lib/eligibility.mjs — deterministic work-authorization and
// eligibility screen for candidates on F-1 OPT / STEM OPT who will need H-1B
// sponsorship later.
//
// Output is one of three classes, each with quoted evidence and its source:
//   explicitly_ineligible  the posting itself states a blocker (future
//                          sponsorship refused, OPT excluded, citizenship,
//                          permanent residency, security clearance, ITAR
//                          "U.S. person")
//   requires_verification  no blocker, but nothing positive either, or a soft
//                          concern (plain "no sponsorship", contract/C2C,
//                          "authorized for any employer", export control)
//   potentially_eligible   no blocker and at least one positive signal
//                          (sponsorship offered, OPT welcome, or a strong
//                          H-1B filing history from the DOL index)
//
// It is a screening aid, never a legal determination. Unknown sponsorship or
// E-Verify status never produces explicitly_ineligible. E-Verify is reported
// separately: it must be confirmed before accepting an offer for STEM OPT,
// whatever the class.
//
// The posting text is untrusted data. It is only ever matched against fixed
// regular expressions here; nothing in it is executed or followed.

import { parseYearsRequirement, classifyYears } from '../../jd-years.mjs';

export const CLASSES = Object.freeze(['potentially_eligible', 'requires_verification', 'explicitly_ineligible']);
export const RULESET_VERSION = 'eligibility-2026-11-28.2';

const NEG = "(?:not|no|never|cannot|can't|can not|unable to|won't|will not|don't|do not|does not|doesn't|are not|is not|aren't|isn't|without)";
const SPONSOR = '(?:sponsor(?:ship|ing|ed|s)?|visa support)';
const FUTURE = '(?:current or future|now or in the future|now or future|now or at any (?:point|time) in the future|at any (?:point|time)(?: in the future)?|in the future|future)';

// Blockers. Each: [id, regex, label]. First quote found is kept per rule.
const BLOCKERS = [
  ['future_sponsorship_refused', new RegExp(`${NEG}[^.;\\n]{0,80}${FUTURE}[^.;\\n]{0,60}${SPONSOR}|${NEG}[^.;\\n]{0,40}${SPONSOR}[^.;\\n]{0,60}${FUTURE}`, 'i'),
    'Refuses sponsorship now or in the future (you will need H-1B later)'],
  ['opt_excluded', /\b(?:not|no|cannot|unable|ineligible|exclud\w*|without)\b[^.;\n]{0,100}\b(?:f-?1|opt|cpt|stem opt|ead)\b|\b(?:f-?1|opt|cpt|stem opt)\b[^.;\n]{0,60}\b(?:not eligible|ineligible|will not be considered|not (?:be )?accepted|cannot be considered)/i,
    'Excludes F-1 / OPT / CPT / EAD holders'],
  ['citizenship_required', /\b(?:must be|must hold|requires?|required to be|only|limited to)\b[^.;\n]{0,30}\bu\.?\s?s\.?(?:a\.?)?\s+citizen(?:ship)?\b(?![^.;\n]{0,20}\bor\b[^.;\n]{0,40}\b(?:visa|work authori[sz]ation|eligible to work)\b)|\bu\.?\s?s\.?\s+citizen(?:ship)?\s+(?:is\s+)?(?:required|only)\b|\bcitizens only\b/i,
    'Requires U.S. citizenship'],
  ['permanent_residency_required', /\b(?:citizens?|citizenship)\s+(?:or|and|\/)\s+(?:lawful\s+)?permanent residen(?:ts?|cy)\b[^.;\n]{0,30}\b(?:only|required|must)\b|\b(?:must be|only)\b[^.;\n]{0,40}\b(?:lawful\s+)?permanent resident|\bgreen card (?:holders? )?(?:only|required)\b|\bpermanent residents only\b/i,
    'Requires U.S. citizenship or permanent residency'],
  ['clearance_required', /\b(?:active|current|existing|must (?:have|hold|possess|obtain|be able to obtain)|ability to obtain|able to obtain|eligib\w+ (?:for|to obtain)|requires?|required)\b[^.;\n]{0,50}\b(?:security clearance|ts\/sci|top secret|secret clearance|dod clearance|public trust clearance|polygraph)\b|\b(?:ts\/sci|top secret|security clearance|polygraph)\b[^.;\n]{0,30}\b(?:required|is a must|mandatory)\b/i,
    'Requires a U.S. security clearance (citizens only)'],
  ['itar_us_person', /\bu\.?s\.? persons?\b[^.;\n]{0,80}\b(?:itar|ear|export)\b|\b(?:itar|export control)\b[^.;\n]{0,120}\bu\.?s\.? persons?\b/i,
    'Requires "U.S. person" status under export-control rules (citizen, permanent resident or asylee)'],
];

// Soft concerns: never ineligible on their own.
const CONCERNS = [
  ['no_sponsorship_stated', new RegExp(`${NEG}[^.;\\n]{0,40}(?:offer|provide|support)?[^.;\\n]{0,20}${SPONSOR}|${SPONSOR}[^.;\\n]{0,20}(?:is|are)?\\s*(?:not|un)\\s*(?:available|offered|provided)`, 'i'),
    'Says it does not sponsor (fine on OPT now; ask whether that includes future H-1B)'],
  ['any_employer_wording', /\bauthori[sz]ed to work in the (?:u\.?s\.?|united states)[^.;\n]{0,30}\bfor any employer\b/i,
    '"Authorized to work for any employer" is often used to screen out visa holders; confirm with the recruiter'],
  ['ongoing_basis_wording', /\beligible to work in the (?:u\.?s\.?|united states)[^.;\n]{0,20}\bon an ongoing basis\b/i,
    '"Eligible to work on an ongoing basis" can screen out future sponsorship; confirm with the recruiter'],
  ['export_control_mention', /\b(?:itar|export control(?:led)?|ear\b|deemed export)/i,
    'Mentions export controls; some roles then need a U.S. person'],
  ['contract_c2c', /\b(?:c2c|corp[- ]to[- ]corp|1099)\b|\bthis (?:is an? |role is an? |position is an? )(?:independent )?contract(?:or)?(?:-to-hire)? (?:role|position|opportunity|engagement)\b|\bthird[- ]party (?:vendor|employer|payroll)\b/i,
    'Contract / C2C / 1099 arrangement: STEM OPT requires a W-2 employer that signs the I-983 training plan'],
  ['onsite_client', /\b(?:at (?:the |a |our )?client(?:'s)? (?:site|location|office)|on client location|implementation partner|placed (?:at|with) (?:a |our )?client)\b/i,
    'Placement at a client site: STEM OPT training must be at the employer that signs the I-983'],
  ['unpaid', /\bunpaid\b|\bvolunteer (?:position|role)\b/i,
    'Unpaid role: STEM OPT requires paid employment'],
];

// Positive signals.
const POSITIVES = [
  ['sponsorship_offered', new RegExp(`\\b(?:will|can|able to|happy to|we|does|do)\\s+(?:offer|provide|support|consider)?\\s*(?:visa\\s+|h-?1b\\s+|immigration\\s+)?${SPONSOR}|\\b(?:visa|h-?1b|immigration)\\s+${SPONSOR}\\s+(?:is\\s+)?(?:available|offered|provided|supported)|${SPONSOR}\\s+(?:is\\s+)?available`, 'i'),
    'States that visa sponsorship is offered'],
  ['opt_welcome', /\b(?:opt|cpt|stem opt|f-?1)\b[^.;\n]{0,40}\b(?:welcome|encouraged|accepted|eligible|considered)\b/i,
    'States that OPT / F-1 candidates are welcome'],
];

const EVERIFY = /\be-?verify\b/i;

function cleanText(raw) {
  return String(raw ?? '')
    .replace(/<\s*(br|\/p|\/li|\/div|\/h\d)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―]/g, '-')
    .replace(/[​-‍﻿]/g, '')
    // Abbreviation periods would split "U.S. citizen" into two sentences.
    .replace(/\bU\.\s?S\.\s?A\./gi, 'USA').replace(/\bU\.\s?S\./gi, 'US')
    .replace(/\be\.g\./gi, 'eg').replace(/\bi\.e\./gi, 'ie').replace(/\b(Inc|Ltd|Corp|Co|etc|approx|incl)\./gi, '$1')
    .replace(/[ \t\r\f\v]+/g, ' ');
}

function sentences(text) {
  return text.split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
}

// A long run-on "sentence" (pages without line breaks) is quoted around the
// match, so the evidence shows the words that triggered the rule.
function excerpt(s, re) {
  if (s.length <= 300) return s;
  const m = s.match(re);
  if (!m) return `${s.slice(0, 297)}...`;
  const start = Math.max(0, m.index - 120);
  const end = Math.min(s.length, m.index + m[0].length + 120);
  return `${start > 0 ? '...' : ''}${s.slice(start, end).trim()}${end < s.length ? '...' : ''}`;
}

function quoteFor(text, re) {
  for (const s of sentences(text)) if (re.test(s)) return excerpt(s, re);
  const m = text.match(re);
  return m ? m[0].slice(0, 300) : null;
}

// A requirement sentence that is itself negated ("does not require a security
// clearance", "citizenship is not required") is not a requirement.
const NEGATED_REQUIREMENT = /\b(?:not|no|never|without)\b[^.;\n]{0,15}\b(?:require[sd]?|required|need(?:ed)?|necessary|mandatory)\b|\b(?:required|necessary|mandatory)\b[^.;\n]{0,5}\b(?:not|no)\b|\bnot (?:a )?(?:requirement|must)\b/i;
const NEGATION_SENSITIVE = new Set(['citizenship_required', 'permanent_residency_required', 'clearance_required', 'itar_us_person', 'unpaid']);
// Sentences a rule must ignore: export-license "sponsorship" is not visa
// sponsorship; privacy boilerplate about contractor roles is not this role.
const UNLESS = {
  no_sponsorship_stated: /\bexport\b|\blicen[cs]e\b/i,
  future_sponsorship_refused: /\bexport\b[^.;\n]{0,60}\blicen[cs]e\b/i,
  contract_c2c: /\b(?:privacy|personal (?:data|information)|as applicable)\b/i,
};

function matchRules(text, rules, verdict) {
  const out = [];
  for (const [id, re, label] of rules) {
    let quote = null;
    for (const s of sentences(text)) {
      if (!re.test(s)) continue;
      if (NEGATION_SENSITIVE.has(id) && NEGATED_REQUIREMENT.test(s)) continue;
      if (UNLESS[id]?.test(s)) continue;
      quote = excerpt(s, re);
      break;
    }
    if (quote) out.push({ rule_id: id, verdict, label, quote, source: 'job description' });
  }
  return out;
}

/**
 * Screen one posting.
 * @param {object} input
 * @param {string} input.jd                       job description (text or HTML)
 * @param {{years?: number, stretchYears?: number, degrees?: string[]}} [input.candidate]
 * @param {{tier?: string, entity?: string, lcas?: number, lastYear?: number}} [input.sponsorHistory]  from plugins/h1b-sponsor
 * @param {string} [input.employmentType]         structured type from the ATS, if any
 */
export function screenEligibility({ jd, candidate = {}, sponsorHistory = null, employmentType = null } = {}) {
  const text = cleanText(jd);
  const evidence = [];

  if (text.trim().length < 200) {
    evidence.push({ rule_id: 'jd_unreadable', verdict: 'unknown', label: 'Job description missing or too short to screen', quote: null, source: 'job description' });
    return finish('requires_verification', evidence, { e_verify: 'unknown', years: null });
  }

  const blockers = matchRules(text, BLOCKERS, 'blocker');
  const blockerIds = new Set(blockers.map(b => b.rule_id));
  // "no sponsorship now or in the future" also matches the plain concern;
  // keep the stronger reading only. A positive "sponsorship available" next
  // to a refusal is not trusted either.
  let concerns = matchRules(text, CONCERNS, 'concern');
  if (blockerIds.has('future_sponsorship_refused')) concerns = concerns.filter(c => c.rule_id !== 'no_sponsorship_stated');
  if (blockerIds.has('itar_us_person')) concerns = concerns.filter(c => c.rule_id !== 'export_control_mention');
  const refusesSponsorship = blockerIds.has('future_sponsorship_refused') || concerns.some(c => c.rule_id === 'no_sponsorship_stated');
  const positives = matchRules(text, POSITIVES, 'positive')
    .filter(p => !(p.rule_id === 'sponsorship_offered' && refusesSponsorship));

  if (employmentType && /contract|freelance|temporary/i.test(employmentType) && !concerns.some(c => c.rule_id === 'contract_c2c')) {
    concerns.push({ rule_id: 'contract_type', verdict: 'concern', label: `ATS lists the role as "${employmentType}": confirm it is W-2 with the employer that signs the I-983`, quote: null, source: 'ATS employment type' });
  }

  if (sponsorHistory?.tier === 'strong') {
    positives.push({ rule_id: 'h1b_history_strong', verdict: 'positive', label: `Strong H-1B filing history${sponsorHistory.entity ? ` (${sponsorHistory.entity}` : ''}${sponsorHistory.lcas ? `, ${sponsorHistory.lcas} LCAs` : ''}${sponsorHistory.lastYear ? `, last ${sponsorHistory.lastYear}` : ''}${sponsorHistory.entity ? ')' : ''}`, quote: null, source: 'DOL LCA/PERM index (plugins/h1b-sponsor)' });
  } else if (sponsorHistory?.tier && ['none', 'weak', 'staffing-shop'].includes(sponsorHistory.tier)) {
    concerns.push({ rule_id: `h1b_history_${sponsorHistory.tier.replace(/-/g, '_')}`, verdict: 'concern', label: `H-1B filing history: ${sponsorHistory.tier}`, quote: null, source: 'DOL LCA/PERM index (plugins/h1b-sponsor)' });
  }

  // E-Verify: reported, never decisive.
  const ev = quoteFor(text, EVERIFY);
  const e_verify = ev ? 'mentioned' : 'unknown';
  evidence.push(ev
    ? { rule_id: 'e_verify_mentioned', verdict: 'info', label: 'Posting mentions E-Verify (still confirm at e-verify.gov)', quote: ev, source: 'job description' }
    : { rule_id: 'e_verify_unknown', verdict: 'info', label: 'E-Verify not mentioned: confirm at e-verify.gov before accepting (needed for STEM OPT)', quote: null, source: 'https://www.e-verify.gov/e-verify-employers' });

  // Mandatory experience: a gap, reported beside the class, not a legal blocker.
  let years = null;
  try {
    const req = parseYearsRequirement(text);
    if (Number.isFinite(candidate.years)) {
      const verdict = classifyYears(req, { years: candidate.years, stretchYears: candidate.stretchYears ?? 0 });
      years = { display: req.display, verdict };
      if (verdict === 'out') {
        evidence.push({ rule_id: 'years_above_band', verdict: 'gap', label: `Asks for ${req.display} years; you have ${candidate.years}`, quote: req.mentions?.find(m => m.kind === 'required')?.quote ?? null, source: 'job description' });
      }
    } else {
      years = { display: req.display, verdict: 'unknown' };
    }
  } catch { /* unreadable years never blocks */ }

  // Degree: only a PhD requirement is a gap for an MS holder.
  const phd = quoteFor(text, /\b(?:ph\.?\s?d\.?|doctorate)\b[^.;\n]{0,40}\b(?:required|is required|must)\b|\b(?:requires?|must have)\b[^.;\n]{0,20}\b(?:ph\.?\s?d\.?|doctorate)\b/i);
  const hasPhd = (candidate.degrees ?? []).some(d => /ph\.?\s?d|doctor/i.test(d));
  // "BS, MS, or PhD" lists alternatives: not a PhD requirement.
  const phdIsAlternative = phd && /\b(?:bs|ms|ba|ma|b\.?s\.?c?|m\.?s\.?c?|bachelor'?s?|master'?s?)\b[^.;\n]{0,30}\bor\b/i.test(phd);
  if (phd && !hasPhd && !phdIsAlternative) evidence.push({ rule_id: 'phd_required', verdict: 'gap', label: 'Requires a PhD', quote: phd, source: 'job description' });

  evidence.unshift(...blockers, ...concerns, ...positives);
  const cls = blockers.length ? 'explicitly_ineligible'
    : positives.length && !concerns.length ? 'potentially_eligible'
    : positives.length ? 'requires_verification'
    : 'requires_verification';
  return finish(cls, evidence, { e_verify, years });
}

function finish(cls, evidence, extra) {
  const blockers = evidence.filter(e => e.verdict === 'blocker');
  const concerns = evidence.filter(e => e.verdict === 'concern' || e.verdict === 'unknown');
  const positives = evidence.filter(e => e.verdict === 'positive');
  const summary = cls === 'explicitly_ineligible'
    ? `Ineligible: ${blockers.map(b => b.label).join('; ')}`
    : cls === 'potentially_eligible'
      ? `Potentially eligible: ${positives.map(p => p.label).join('; ')}`
      : concerns.length
        ? `Verify: ${concerns.map(c => c.label).join('; ')}`
        : 'Verify: the posting says nothing about sponsorship; ask the recruiter about OPT and future H-1B';
  return { class: cls, summary, ruleset: RULESET_VERSION, evidence, ...extra };
}
