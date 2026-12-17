import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreFit, jdSkills, cvSections, DEFAULT_WEIGHTS } from '../../autopilot/lib/fit-score.mjs';
import { findSkills } from '../../autopilot/lib/skills-vocab.mjs';

// Fictional CV.
const CV = `# Alex Example

## Work Experience

### Example Corp -- Remote
- Built a RAG pipeline with Python, LangChain and Pinecone that cut search time 30%
- Deployed PyTorch models with TensorRT on edge devices
- Wrote REST APIs in FastAPI backed by PostgreSQL and Redis

## Projects

- **Quant Lab** -- llama.cpp quantization and evaluation platform for LLMs in Python
- **Gateway** -- Spring Boot API gateway with JWT auth and rate limiting, Docker

## Skills

Python, Java, SQL, PyTorch, Docker, AWS
`;

const JD = `About the role
We build LLM products for enterprise customers. You will design retrieval systems and ship them.

What you bring:
- 2+ years of experience building production software
- Strong Python and experience with LLMs and RAG
- Experience with Kubernetes and Go, services

Nice to have:
- Experience with TensorRT or vLLM
- Familiarity with Rust
`;

const NOW = Date.parse('2026-11-28T00:00:00Z');
const job = (over = {}) => ({ title: 'AI Engineer', company: 'Acme', posted_at: '2026-11-26', ...over });

test('vocabulary: word boundaries and ambiguous names', () => {
  assert.deepEqual(findSkills('Java and JavaScript'), ['Java', 'JavaScript']);
  assert.deepEqual(findSkills('JavaScript only'), ['JavaScript']);
  assert.ok(!findSkills('Let us go to the store').includes('Go'));
  assert.ok(findSkills('Golang services').includes('Go'));
  assert.ok(findSkills('Python, Go, and Rust').includes('Go'));
  assert.ok(findSkills('C++ and CUDA kernels').includes('C++'));
  assert.ok(!findSkills('a dragon').includes('RAG'));
});

test('jdSkills separates required and nice-to-have', () => {
  const { required, preferred } = jdSkills(JD);
  assert.ok(required.includes('Python') && required.includes('Kubernetes') && required.includes('Go'));
  assert.ok(preferred.includes('TensorRT') && preferred.includes('Rust') && preferred.includes('vLLM'));
  assert.ok(!preferred.includes('Python'));
});

test('cvSections finds experience, projects and skills', () => {
  const s = cvSections(CV);
  assert.match(s.experience, /RAG pipeline/);
  assert.match(s.projects, /Quant Lab/);
  assert.match(s.skills, /Docker, AWS/);
});

test('score is explainable: matched/missing skills, relevant bullets and projects, evidence sources', () => {
  const r = scoreFit({ jd: JD, cv: CV, job: job(), candidate: { years: 3 } }, { now: NOW });
  assert.ok(r.score >= 0 && r.score <= 100);
  assert.ok(r.matched_skills.includes('Python') && r.matched_skills.includes('RAG') && r.matched_skills.includes('TensorRT'));
  assert.deepEqual(r.missing_required.sort(), ['Go', 'Kubernetes'].sort());
  assert.ok(r.missing_skills.includes('Rust'));
  assert.ok(r.relevant_experience.some(b => /RAG pipeline/.test(b)));
  assert.ok(r.relevant_projects.includes('Quant Lab'));
  assert.equal(r.components.role.score, 100);
  assert.equal(r.components.recency.score, 100);
  assert.equal(r.components.network.score, 0);
  assert.ok(r.evidence.every(e => e.source));
  assert.match(r.disclaimer, /not a hiring probability/);
});

test('deterministic: same input, same output', () => {
  const input = { jd: JD, cv: CV, job: job(), candidate: { years: 3 } };
  assert.deepEqual(scoreFit(input, { now: NOW }), scoreFit(input, { now: NOW }));
});

test('weights and thresholds are configurable', () => {
  const input = { jd: JD, cv: CV, job: job(), candidate: { years: 3 } };
  const base = scoreFit(input, { now: NOW });
  const onlyRole = scoreFit(input, { now: NOW, weights: { skills: 0, experience: 0, projects: 0, role: 1, recency: 0, network: 0 } });
  assert.equal(onlyRole.score, 100);
  assert.equal(scoreFit(input, { now: NOW, thresholds: { high: 1, review: 0 } }).priority, 'high');
  assert.equal(scoreFit(input, { now: NOW, thresholds: { high: 101, review: 100 } }).priority, 'low');
  assert.deepEqual(base.weights, DEFAULT_WEIGHTS);
});

test('years: required above band scores low; preferred-only met scores high', () => {
  const senior = scoreFit({ jd: JD.replace('2+ years', 'Requires 8+ years'), cv: CV, job: job(), candidate: { years: 3 } }, { now: NOW });
  const pref = scoreFit({ jd: JD.replace('2+ years of experience building production software', 'Typically 2+ years preferred'), cv: CV, job: job(), candidate: { years: 3 } }, { now: NOW });
  assert.ok(senior.components.experience.score < 40, String(senior.components.experience.score));
  assert.ok(pref.components.experience.score > senior.components.experience.score);
  assert.ok(senior.mandatory_gaps.some(g => /asks 8\+/.test(g)));
});

test('role alignment: priority order, family fallback, intern and level caps', () => {
  const s = t => scoreFit({ jd: JD, cv: CV, job: job({ title: t }), candidate: { years: 3, roles: ['Machine Learning Engineer', 'Software Engineer'] } }, { now: NOW }).components.role.score;
  assert.equal(s('Senior ML Engineer'), 100, 'ML alias matches priority 1');
  assert.equal(s('Software Engineer, Backend'), 96);
  assert.equal(s('Data Platform Developer'), 60);
  assert.equal(s('Account Executive'), 20);
  assert.equal(s('Machine Learning Engineer Intern'), 10);
  assert.equal(s('Staff Software Engineer'), 30);
});

test('recency bands and unknown date', () => {
  const r = d => scoreFit({ jd: JD, cv: CV, job: job({ posted_at: d }), candidate: { years: 3 } }, { now: NOW }).components.recency.score;
  assert.equal(r('2026-11-27'), 100);
  assert.equal(r('2026-11-22'), 85);
  assert.equal(r('2026-11-16'), 65);
  assert.equal(r('2026-11-01'), 40);
  assert.equal(r('2026-09-01'), 15);
  assert.equal(r(null), 50);
});

test('network contact raises the score; ineligible jobs are told to skip', () => {
  const a = scoreFit({ jd: JD, cv: CV, job: job(), candidate: { years: 3 } }, { now: NOW });
  const b = scoreFit({ jd: JD, cv: CV, job: job(), candidate: { years: 3 }, contactsAtCompany: ['Sam Lee'] }, { now: NOW });
  assert.ok(b.score > a.score);
  const c = scoreFit({ jd: JD, cv: CV, job: job(), candidate: { years: 3 }, eligibility: { class: 'explicitly_ineligible', summary: 'Ineligible: requires citizenship' } }, { now: NOW });
  assert.match(c.recommended_action, /^Skip: Ineligible: requires citizenship/);
});

test('unreadable JD gives a low-confidence neutral skills score', () => {
  const r = scoreFit({ jd: 'Apply now', cv: CV, job: job(), candidate: { years: 3 } }, { now: NOW });
  assert.equal(r.confidence, 'low');
  assert.equal(r.components.skills.score, 50);
});

test('regressions: small skill samples shrink, frontend titles cap, generic "agents" ignored', () => {
  const few = scoreFit({ jd: `${JD.split('What you bring')[0]}Requirements:\n- Python and RAG\n`, cv: CV, job: job(), candidate: { years: 3 } }, { now: NOW });
  assert.ok(few.components.skills.score < 90, `2/2 skills should not score ${few.components.skills.score}`);
  const ux = scoreFit({ jd: JD, cv: CV, job: job({ title: 'Software Engineer, Discovery UX' }), candidate: { years: 3, roles: ['Software Engineer'] } }, { now: NOW });
  assert.ok(ux.components.role.score <= 45);
  const ml = scoreFit({ jd: JD, cv: CV, job: job({ title: 'Software Engineer, ML Platform UI' }), candidate: { years: 3, roles: ['Software Engineer'] } }, { now: NOW });
  assert.ok(ml.components.role.score > 45, 'AI/ML in the title keeps the role score');
  assert.ok(!findSkills('Support customer service agents at scale').includes('AI agents'));
  assert.ok(findSkills('Build AI agents with tool use').includes('AI agents'));
});
