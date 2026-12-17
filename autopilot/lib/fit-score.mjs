// autopilot/lib/fit-score.mjs — deterministic, explainable 0-100 fit score.
//
// The score estimates fit between the candidate and the posting. It is not a
// hiring probability, and it never decides eligibility: work authorization is
// screened separately (eligibility.mjs) and reported beside the score.
//
// Components (weights configurable, default from the plan):
//   skills      30  JD skills found in cv.md (required count double preferred)
//   experience  25  stated years vs. the candidate's, plus CV bullets that use
//                   the JD's skills
//   projects    15  JD skills demonstrated in the CV's Projects section
//   role        15  title vs. the candidate's target roles, in priority order
//   recency     10  posting age
//   network      5  a saved contact at the company (data/contacts.tsv)
//
// Same inputs → same output. Every component carries evidence with a source.

import { findSkills, lineMentioning } from './skills-vocab.mjs';
import { parseYearsRequirement } from '../../jd-years.mjs';

export const SCORE_VERSION = 'fit-2026-11-28.2';

export const DEFAULT_WEIGHTS = Object.freeze({ skills: 30, experience: 25, projects: 15, role: 15, recency: 10, network: 5 });
export const DEFAULT_THRESHOLDS = Object.freeze({ high: 80, review: 65 });

export const DEFAULT_ROLES = Object.freeze([
  'AI Engineer', 'Machine Learning Engineer', 'Generative AI Engineer', 'Applied AI Engineer', 'LLM Engineer',
  'AI Infrastructure Engineer', 'MLOps Engineer', 'Python Backend Engineer', 'Software Engineer', 'Backend Software Engineer',
]);

// Title words that count as the same family when no target title matches.
const FAMILY = /\b(ai|ml|machine learning|llm|genai|generative|applied scien|deep learning|nlp|computer vision|inference|mlops|backend|back-end|platform|infrastructure|software|developer|sde|swe)\b/i;
const ROLE_ALIASES = [[/\bml\b/gi, 'machine learning'], [/\bswe\b|\bsde\b/gi, 'software engineer'], [/\bgen ?ai\b/gi, 'generative ai'], [/\bback-end\b/gi, 'backend'], [/\bsoftware development engineer\b/gi, 'software engineer'], [/\bsoftware developer\b/gi, 'software engineer']];

const clamp = n => Math.max(0, Math.min(100, Math.round(n)));
const norm = s => ROLE_ALIASES.reduce((t, [re, rep]) => t.replace(re, rep), String(s ?? '').toLowerCase()).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Split cv.md into sections by `## ` headings (lowercased keys). */
export function cvSections(cvText) {
  const out = {};
  let key = '_top';
  for (const line of String(cvText ?? '').split('\n')) {
    const h = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (h && /^##\s/.test(line)) { key = h[1].toLowerCase(); out[key] = ''; continue; }
    out[key] = (out[key] ?? '') + line + '\n';
  }
  const pick = re => Object.entries(out).filter(([k]) => re.test(k)).map(([, v]) => v).join('\n');
  return {
    all: String(cvText ?? ''),
    experience: pick(/experience|employment|work history/),
    projects: pick(/project/),
    skills: pick(/skill|technolog|stack/),
  };
}

/** JD skills split into required and preferred, by the nearest heading. */
export function jdSkills(jdText) {
  const required = new Set();
  const preferred = new Set();
  let mode = 'required';
  for (const line of String(jdText ?? '').split('\n')) {
    const t = line.trim();
    if (/^(#{1,4}\s|\*\*|[A-Z][A-Za-z ,/&'-]{2,60}:?$)/.test(t) || /:\s*$/.test(t)) {
      if (/preferred|nice[- ]to[- ]have|bonus|plus|desired|ideal(?:ly)?|extra credit/i.test(t)) mode = 'preferred';
      else if (/requir|qualif|must|what you|you have|you bring|minimum|basic|responsib|about the role|what you'll do/i.test(t)) mode = 'required';
    }
    for (const s of findSkills(t)) {
      if (mode === 'preferred' && !required.has(s)) preferred.add(s);
      else { required.add(s); preferred.delete(s); }
    }
  }
  return { required: [...required], preferred: [...preferred] };
}

function postedDays(postedAt, now) {
  if (!postedAt) return null;
  const t = Date.parse(postedAt);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((now - t) / 86400000));
}

/**
 * @param {object} input
 * @param {string} input.jd
 * @param {string} input.cv              cv.md text
 * @param {{title?: string, company?: string, posted_at?: string}} input.job
 * @param {{years?: number, roles?: string[]}} input.candidate
 * @param {string[]} [input.contactsAtCompany]  names of saved contacts there
 * @param {{class: string, summary?: string, evidence?: object[]}} [input.eligibility]
 * @param {object} [opts]  { weights, thresholds, now }
 */
export function scoreFit({ jd, cv, job = {}, candidate = {}, contactsAtCompany = [], eligibility = null }, opts = {}) {
  const weights = { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds ?? {}) };
  const now = opts.now ?? Date.now();
  const totalWeight = Object.values(weights).reduce((a, b) => a + b, 0) || 1;
  const sec = cvSections(cv);
  const cvSkills = new Set(findSkills(sec.all));
  const { required, preferred } = jdSkills(jd);
  const jdAll = [...required, ...preferred];
  const jdReadable = String(jd ?? '').trim().length >= 200;
  const components = {};
  const evidence = [];

  // ── skills ──
  const matched = jdAll.filter(s => cvSkills.has(s));
  const missing = jdAll.filter(s => !cvSkills.has(s));
  const missingRequired = required.filter(s => !cvSkills.has(s));
  if (!jdReadable || jdAll.length === 0) {
    components.skills = { score: 50, note: jdReadable ? 'no named technologies found in the JD' : 'JD unreadable', confidence: 'low' };
  } else {
    const wsum = required.length * 2 + preferred.length;
    const got = required.filter(s => cvSkills.has(s)).length * 2 + preferred.filter(s => cvSkills.has(s)).length;
    // Shrink small samples toward 50%: 3/3 named skills is weaker evidence
    // than 12/12 (adds SKILL_PRIOR weight-points at a 50% match rate).
    const SKILL_PRIOR = 4;
    components.skills = { score: clamp(((got + SKILL_PRIOR * 0.5) / (wsum + SKILL_PRIOR)) * 100), note: `${matched.length}/${jdAll.length} JD skills in cv.md (${required.length} required, ${preferred.length} preferred)` };
  }
  for (const s of matched) evidence.push({ component: 'skills', verdict: 'match', item: s, quote: lineMentioning(cv, s), source: 'cv.md' });
  for (const s of missing) evidence.push({ component: 'skills', verdict: required.includes(s) ? 'missing_required' : 'missing_preferred', item: s, quote: lineMentioning(jd, s), source: 'job description' });

  // ── experience ──
  let yearsScore = 70;
  let yearsNote = 'no years requirement stated';
  const req = jdReadable ? parseYearsRequirement(jd) : null;
  const years = Number(candidate.years);
  if (req?.status === 'stated' && req.min != null && Number.isFinite(years)) {
    if (req.min <= years) { yearsScore = 100; yearsNote = `asks ${req.display}, you have ${years}`; }
    else if (req.min <= years + 1) { yearsScore = 70; yearsNote = `asks ${req.display}, you have ${years} (1-year stretch)`; }
    else if (req.min <= years + 2) { yearsScore = 45; yearsNote = `asks ${req.display}, you have ${years} (2-year stretch)`; }
    else { yearsScore = 10; yearsNote = `asks ${req.display}, you have ${years}`; }
    evidence.push({ component: 'experience', verdict: yearsScore >= 70 ? 'match' : 'gap', item: `years: ${req.display}`, quote: req.mentions?.find(m => m.kind === 'required')?.quote ?? null, source: 'job description' });
  } else if (req?.status === 'preferred-only' && Number.isFinite(years)) {
    const floors = (req.mentions ?? []).filter(m => m.kind === 'preferred' && Number.isFinite(m.floor)).map(m => m.floor);
    if (floors.length) {
      const floor = Math.min(...floors);
      yearsScore = floor <= years ? 90 : floor <= years + 2 ? 60 : 35;
      yearsNote = `prefers ${req.display}, you have ${years}`;
    }
  }
  const bullets = sec.experience.split('\n').map(l => l.trim()).filter(l => /^[-*]\s/.test(l));
  const relevantBullets = bullets.filter(b => findSkills(b).some(s => jdAll.includes(s)));
  for (const b of relevantBullets.slice(0, 5)) evidence.push({ component: 'experience', verdict: 'relevant', item: 'experience bullet', quote: b.replace(/^[-*]\s+/, '').slice(0, 220), source: 'cv.md' });
  const bulletScore = clamp(relevantBullets.length * 25);
  components.experience = { score: clamp(yearsScore * 0.7 + bulletScore * 0.3), note: `${yearsNote}; ${relevantBullets.length} CV bullets use the JD's skills` };

  // ── projects ──
  const projectBlocks = sec.projects.split(/\n(?=(?:###\s|\*\*|[-*]\s+\*\*))/).map(b => b.trim()).filter(Boolean);
  const projectSkills = new Set(findSkills(sec.projects));
  const projHits = jdAll.filter(s => projectSkills.has(s));
  const relevantProjects = projectBlocks
    .map(b => ({ name: (b.match(/^(?:###\s*|[-*]\s+)?\*{0,2}([^*\n|:–—]+)/)?.[1] ?? b.slice(0, 40)).trim(), skills: findSkills(b).filter(s => jdAll.includes(s)) }))
    .filter(p => p.skills.length);
  for (const p of relevantProjects.slice(0, 4)) evidence.push({ component: 'projects', verdict: 'relevant', item: p.name, quote: p.skills.join(', '), source: 'cv.md' });
  components.projects = jdAll.length
    ? { score: clamp((projHits.length / Math.min(jdAll.length, 6)) * 100), note: `${projHits.length} JD skills shown in projects` }
    : { score: 50, note: 'no JD skills to compare', confidence: 'low' };

  // ── role ──
  const roles = (candidate.roles?.length ? candidate.roles : DEFAULT_ROLES);
  const title = norm(job.title);
  let roleScore = 20;
  let roleNote = 'title outside target roles';
  const idx = roles.findIndex(r => title.includes(norm(r)));
  if (idx >= 0) {
    roleScore = clamp(100 - Math.min(idx, 5) * 4);
    roleNote = `matches target role "${roles[idx]}" (priority ${idx + 1})`;
  } else if (FAMILY.test(title)) {
    roleScore = 60;
    roleNote = 'same role family as your targets';
  }
  // Frontend / mobile titles sit outside AI, ML and backend archetypes unless
  // the title itself says otherwise.
  if (/\b(frontend|front end|ux|ui|ios|android|mobile|web|design engineer)\b/.test(title) && !/\b(ai|machine learning|llm|backend|platform|infrastructure|data|ml)\b/.test(title)) {
    roleScore = Math.min(roleScore, 45);
    roleNote += '; frontend/mobile focus';
  }
  if (/\b(intern|internship|co-?op)\b/.test(title)) { roleScore = Math.min(roleScore, 10); roleNote += '; internship'; }
  if (/\b(staff|principal|director|head of|vp|manager|lead)\b/.test(title)) { roleScore = Math.min(roleScore, 30); roleNote += '; above your level'; }
  components.role = { score: roleScore, note: roleNote };
  evidence.push({ component: 'role', verdict: roleScore >= 60 ? 'match' : 'gap', item: job.title ?? '(no title)', quote: roleNote, source: 'posting title' });

  // ── recency ──
  const days = postedDays(job.posted_at, now);
  const recScore = days == null ? 50 : days <= 3 ? 100 : days <= 7 ? 85 : days <= 14 ? 65 : days <= 30 ? 40 : 15;
  components.recency = { score: recScore, note: days == null ? 'posting date unknown' : `posted ${days} day${days === 1 ? '' : 's'} ago` };

  // ── network ──
  components.network = contactsAtCompany.length
    ? { score: 100, note: `saved contact${contactsAtCompany.length > 1 ? 's' : ''}: ${contactsAtCompany.slice(0, 3).join(', ')}` }
    : { score: 0, note: 'no saved contact at this company' };
  if (contactsAtCompany.length) evidence.push({ component: 'network', verdict: 'match', item: contactsAtCompany.join(', '), quote: null, source: 'data/contacts.tsv' });

  const score = clamp(Object.entries(weights).reduce((sum, [k, w]) => sum + (components[k]?.score ?? 0) * w, 0) / totalWeight);
  const priority = score >= thresholds.high ? 'high' : score >= thresholds.review ? 'review' : 'low';
  const gaps = [
    ...missingRequired.map(s => `missing required skill: ${s}`),
    ...(components.experience.score < 50 ? [yearsNote] : []),
    ...((eligibility?.evidence ?? []).filter(e => e.verdict === 'gap').map(e => e.label)),
  ];
  const confidence = Object.values(components).some(c => c.confidence === 'low') ? 'low' : 'normal';

  let action;
  if (eligibility?.class === 'explicitly_ineligible') action = `Skip: ${eligibility.summary ?? 'work-authorization blocker'}`;
  else if (priority === 'high' && eligibility?.class === 'potentially_eligible') action = 'Prepare materials (run a full evaluation, then tailor the CV)';
  else if (priority === 'high') action = 'Confirm sponsorship / E-Verify with the recruiter, then prepare materials';
  else if (priority === 'review') action = 'Review manually: read the gaps below before spending an evaluation';
  else action = 'Low priority: apply only with a specific reason or a referral';

  return {
    version: SCORE_VERSION,
    score,
    priority,
    confidence,
    weights,
    components,
    matched_skills: matched,
    missing_skills: missing,
    missing_required: missingRequired,
    relevant_experience: relevantBullets.slice(0, 5).map(b => b.replace(/^[-*]\s+/, '')),
    relevant_projects: relevantProjects.map(p => p.name),
    mandatory_gaps: gaps,
    eligibility: eligibility ? { class: eligibility.class, summary: eligibility.summary } : null,
    recommended_action: action,
    evidence,
    disclaimer: 'Estimated fit, not a hiring probability.',
  };
}
