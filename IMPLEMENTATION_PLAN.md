# Implementation Plan: career-ops Autopilot

Status: living document. Started 2026-11-28 on branch `autopilot`.

This plan extends the existing career-ops checkout into a semi-autonomous job
application pipeline. It does **not** rebuild career-ops. Almost every module in
the brief already exists in some form; the work is closing specific gaps,
wiring pieces together, and adding the missing deterministic layers.

---

## 1. Ground rules (decisions made up front)

| Decision | Why |
|---|---|
| All new code lives in `autopilot/` (plus this file), declared in `config/local-paths.txt` | `update-system.mjs apply` only rewrites `SYSTEM_PATHS`. New files outside them survive every upstream update. Editing upstream system files would freeze them against upstream fixes (the updater keeps local edits and stops merging) |
| No edits to upstream system files on this branch unless a bug forces it, and then as a separate, upstreamable commit | Keeps `git merge upstream/main` and `update-system.mjs` clean |
| Root `README.md`, `ARCHITECTURE.md`, `SECURITY.md`, `CHANGELOG.md`, `.env.example` stay upstream's | They are upstream system / owner-reviewed files. Autopilot equivalents live in `autopilot/README.md`, `autopilot/docs/{ARCHITECTURE,SETUP,SECURITY,TESTING}.md`, `autopilot/CHANGELOG.md`, `autopilot/.env.example` |
| Personal data stays in the user layer (`data/`, `config/profile.yml`, `cv.md`, `reports/`, `output/`), all gitignored | Data contract; nothing personal is ever committed |
| `data/applications.md` stays the application source of truth; autopilot adds a SQLite *workflow* store at `data/autopilot.db` (node:sqlite, zero new dependencies) for queue, checkpoints, eligibility evidence and run history | The tracker is read by the dashboard, web UI and 60+ scripts; replacing it would break them. Workflow state needs transactions and idempotency that markdown cannot give |
| Canonical tracker states (`templates/states.yml`) are not changed. The brief's pre-application stages (Discovered → Application in progress) are autopilot *workflow stages*; post-application states map onto canonical ones (see §5) | Changing states breaks the Go dashboard, the web UI and every status script |
| The 1-5 LLM evaluation stays. Autopilot adds a **deterministic 0-100 fit score** beside it, with configurable weights and stored evidence | Do not replace working functionality; the brief asks for explainable, reproducible scoring |
| Never submit, never send. Every submit/send stays a human click | AGENTS.md "Ethical Use"; the brief's own human-approval rules |
| No scraping of LinkedIn/Indeed, no CAPTCHA or Cloudflare bypass | Platform terms; AGENTS.md; brief §4A |
| No code reused from external repos (see §3) | Licenses and design conflicts, below |
| AI calls go through existing runners (`claude -p` via `CAREER_OPS_CLI`, `openai-eval.mjs` for OpenAI-compatible endpoints). Deterministic code for everything that does not need a model | Brief §6; no dependency on an open Claude Code session |

---

## 2. Architecture assessment (audit 2026-11-28)

career-ops 1.40.0: Node `.mjs` scripts (≈300 at root), agent-mode prompts in
`modes/`, ~180 job-board providers in `providers/`, a Go TUI in `dashboard/`, a
local Next.js 16 web app in `web/`, 1,241 test files under `tests/`
(`node test-all.mjs`). MIT license. Data is markdown/TSV in the user layer with
a derived SQLite index (`tracker.mjs` → `applications.db`).

### Feature gap analysis

Legend: ✅ exists · 🟡 partial · ❌ missing

| Module | Status | What exists | Gap autopilot closes |
|---|---|---|---|
| A Discovery | 🟡 | `scan.mjs` + providers for Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Wellfound, HN, sitemaps, Amazon/Google/Microsoft; strong dedup (`scan-history.tsv`, fingerprints, repost detection); liveness (`check-liveness.mjs`); retries with `Retry-After` (`providers/_http.mjs`); posting-age, location, workplace and employment-type filters | GitHub job-list repos (SimplifyJobs-style) ❌; Y Combinator jobs 🟡 (companies only); LinkedIn alerts 🟡 (manual .eml drop, no mailbox polling); Indeed ❌ (no permitted API, stays manual); per-source rate limiting 🟡 (concurrency caps only); Workday boards answer with Cloudflare challenges (not bypassed) |
| B Profile | 🟡 | `cv.md`, `config/profile.yml`, `career-profile.mjs` (source-quoted master profile, not yet imported), `validate-profile.mjs` | No reusable **verified answer bank** across applications ❌; `config/cv-facts.json` not created; open-source/certification fields only as CV sections |
| C Targeting | ✅ | `portals.yml` title filter, `modes/_profile.md` archetypes, `config/profile.yml target_roles` | Brief's extra titles (MLOps, AI Infra, Python Backend) to add to the title filter |
| D Eligibility | 🟡 | Scan-time substring `visa_filter`; H-1B DOL index plugin; LLM dealbreaker gate; `jd-years.mjs` | **No deterministic classifier**, no 3-state output, no stored evidence ❌; scan-time drops leave no record; phrase list misses "current or future visa sponsorship", citizenship, clearance (for example a "current or future sponsorship … F-1/OPT" refusal); no E-Verify data |
| E Ranking | 🟡 | LLM 1-5 score with `score_evidence`; deterministic `jd-skill-gap.mjs`, `keyword-match.mjs` not wired into any score | **Deterministic weighted 0-100 fit score** with configurable weights, thresholds and evidence ❌ |
| F Resume | ✅ | HTML→PDF and LaTeX paths, cover letters, `verify-cv-facts.mjs` deterministic fact gate (blocks invented metrics/tools), per-application file naming | Fact gate skippable with `--skip-fact-check`; autopilot will refuse to mark materials ready unless the gate ran and passed |
| G Apply | 🟡 | `modes/apply.md` + web `web/src/lib/apply/` Playwright filler with submit guard, hand-off gate for EEO/citizenship/legal, CAPTCHA detection, duplicate precheck (advisory) | Workday/iCIMS unsupported; browser session not resumable; screenshots not kept as failure evidence; duplicate check advisory only. Autopilot adds a hard duplicate-application lock in the workflow store |
| H Research/networking | 🟡 | `modes/deep.md`, `modes/contacto.md`, `contacts.mjs`, `linkedin-join.mjs` | Networking activity not stored per application; no web UI view |
| I Email | 🟡 | Gmail plugin (OAuth, read-only, job leads only); keyword reply classifier `reply-matcher.mjs`; `reply-watch.mjs` asks before every tracker change | Gmail **reply** ingestion ❌ (needs user OAuth credentials: blocker, built and tested against mocks). No sending, by design |
| J Tracking | 🟡 | `applications.md` + `set-status.mjs` ledger, contacts, follow-ups, interviews | No posting/application URL column, no source, no eligibility field, Date = evaluation date. Autopilot's store carries these per job and links to the tracker row |
| K Follow-up | ✅ | `followup-cadence.mjs`, `followup-seed.mjs`, `modes/followup.md` | Approval queue for drafts (autopilot queue) |
| L Interview prep | ✅ | `modes/interview-prep.md`, `modes/interview/*`, story bank with provenance | Auto-trigger on Interview status |
| M Dashboard | 🟡 | Web: Today, Explore, Scheduled scans, Pipeline + CV Studio diff, Follow-ups, Analytics, Config; Go TUI | Networking, recruiter comms, approval queue, eligibility review, execution logs views |
| N Analytics | 🟡 | `stats.mjs`, funnel, patterns, calibrate, token tracker for API runners | Per-source and per-resume-version performance; interactive Claude runs not costed |
| Scheduling | 🟡 | User launchd plist (scan 3x/day); web scheduled-jobs runner with retries | Plain plist has no lock, no timestamps, no log rotation, no network wait, hardcoded node path; no end-to-end daily workflow |
| AI layer | 🟡 | Separate runners, token tracker, context budgets | No common interface, no schema validation of evaluation output, no prompt versioning, no dollar budget |

### Issues found (to fix or track)

| # | Severity | Issue | Plan |
|---|---|---|---|
| 1 | High (fixed 2026-11-28) | Location filter dropped real US postings ("Remote US", "San Francisco", "Sunnyvale, CA / Bellevue, WA", 圣何塞, 西雅图): substring `allow` with no city/remote spellings | Added US remote spellings and city tokens to `portals.yml` `location_filter.allow`; verified against 15 US and 15 non-US samples |
| 2 | High | Visa filter misses "current or future visa sponsorship", citizenship, clearance; drops leave no record | Phase 2 eligibility classifier, evidence stored, never a silent drop |
| 3 | Medium | `batch-tailor.mjs` passes `--dangerously-skip-permissions` (upstream known debt #2876) | Autopilot never calls it; documented in `autopilot/docs/SECURITY.md` |
| 4 | Medium | `--skip-fact-check` bypasses the fabrication gate | Autopilot readiness check requires a passing fact-gate run |
| 5 | Medium | launchd scan: no single-instance lock, no timestamps, unrotated log, fires before Wi-Fi on wake | Phase 1 hardened wrapper |
| 6 | Low | `data/cache/http` is ~462 MB with a 15-minute TTL that never helps 5-hourly scans | Phase 6: prune job |
| 7 | Low | Tracker has no URL column; dedup falls back to fuzzy match | Autopilot store keys jobs by canonical URL (`url-key.mjs`) |
| 8 | Low | `data/applications.md.bak` stray copy; `.env` mode 644 | Document; tighten `.env` to 600 when keys are added |

---

## 3. External components

| Repo | License | Verdict |
|---|---|---|
| speedyapply/JobSpy | MIT | **Not integrated.** Scrapes LinkedIn, Indeed, Glassdoor, ZipRecruiter with proxy support. Conflicts with those sites' terms and AGENTS.md. Python dependency on an 8 GB laptop for sources we cannot use |
| aerenengineer/OpenApply | MIT | Reference only. 2 commits; its approach (public ATS JSON APIs, never auto-submit, halt on CAPTCHA) matches what career-ops already does |
| ibarrajo/ApplyPilot | AGPL-3.0 | **No code reuse.** AGPL would relicense combined code; it auto-submits with `--bypassPermissions` ("1,000 jobs in 2 days"), which contradicts the brief and career-ops |

---

## 4. Target architecture

```
                 launchd (autopilot/bin/scheduled-run.sh: lock, net-wait, logs)
                                   │
            ┌──────────────────────┴──────────────────────┐
            ▼                                             ▼
   existing scan.mjs ──► data/pipeline.md        autopilot/cli.mjs <stage>
   (providers, dedup,                                     │
    liveness)                                             ▼
                                         data/autopilot.db (node:sqlite)
                                         jobs · stages · evidence · runs · locks
                                                          │
   Stages (each idempotent, checkpointed, resumable):     │
   ingest → verify → eligibility → fit-score → [LLM evaluate via existing
   oferta/auto-pipeline] → materials (existing pdf/cover + fact gate) →
   awaiting-approval → (human) apply-assist → applied → follow-up/interview
                                                          │
                       existing tracker (applications.md, set-status.mjs)
                       existing web UI + Go dashboard read both
```

Modules:

- `autopilot/lib/store.mjs` workflow store: jobs keyed by canonical URL, stage
  checkpoints, append-only run log, application lock.
- `autopilot/lib/eligibility.mjs` deterministic OPT/STEM-OPT classifier →
  `potentially_eligible | requires_verification | explicitly_ineligible`, each
  with quoted evidence, rule id and source.
- `autopilot/lib/fit-score.mjs` weighted 0-100 score from configurable weights
  (`config/autopilot.yml`), reusing `jd-skill-gap.mjs` / `jd-years.mjs`.
- `autopilot/lib/answer-bank.mjs` verified application answers with
  provenance; immigration/legal/EEO entries are always `pause_for_review`.
- `autopilot/bin/scheduled-run.sh` + plist template: hardened scheduling.

---

## 5. Status mapping

| Brief status | Where it lives |
|---|---|
| Discovered, Eligibility review, Qualified, Low priority, Resume generated, Awaiting approval, Ready to apply, Application in progress | Autopilot workflow stage (`data/autopilot.db`) |
| Applied, Recruiter responded, Assessment received, Interview scheduled, Offer received, Rejected | Canonical tracker states Applied, Responded, Assessment, Interview, Offer, Rejected |
| Interview completed, Follow-up required | Derived flags (interview log, `followup-cadence.mjs`) |
| Withdrawn, Expired | Tracker `Discarded` with note `withdrawn` / `expired` |

---

## 6. Phases and acceptance criteria

### Phase 1: Foundation (this session)
- [x] Repository audit (five read-only surveys, license check) → §2, §3
- [x] Fix location filter (issue #1)
- [x] Branch `autopilot`, `config/local-paths.txt` declaring `autopilot/` and this file
- [x] Workflow store with stage checkpoints, run log, application lock. **AC met:** re-running a stage on the same input is skipped; a second lock is refused, survives restart, and a submission is permanent (8 tests)
- [x] Verified answer bank seeded from `config/profile.yml`. **AC met:** every answer carries `source`; work-auth/visa/legal/EEO/salary return `pause_for_review: true`; "authorized … without sponsorship" never gets the stored answer; unknown questions return none (8 tests).
- [x] Hardened scheduled run. **AC met:** concurrent run exits 75; stale lock cleared; pause skips; time limit exits 124; log rotation bounded (7 tests). Installed as `io.career-ops.autopilot.scan`, replacing the plain `io.career-ops.scan` job; verified end to end with a real dry-run scan
- [x] Docs: `autopilot/README.md`, `docs/ARCHITECTURE.md`, `docs/SETUP.md`, `docs/SECURITY.md`, `docs/TESTING.md`, `CHANGELOG.md`, `.env.example`

### Phase 2: Discovery and screening (done 2026-11-28)
- [x] Eligibility classifier with evidence. **AC met:** a real "current or future sponsorship, F-1/OPT" refusal → `explicitly_ineligible` with the quote; silent JD → `requires_verification`; fixtures for citizenship, clearance, "for any employer", E-Verify, "will sponsor". Validated on 361 real postings; 4 false-alarm patterns fixed with regression tests
- [x] Deterministic fit score, weights 30/25/15/15/10/5 and thresholds 80/65 from `config/autopilot.yml`. **AC met:** deterministic; evidence lists matched/missing skills, relevant bullets and projects, gaps, recommended action. On a small hand-evaluated sample it orders postings like the LLM evaluation, except a speech-domain JD
- [x] `ingest`, `screen`, `rank`, `run`, `top`, `show`, `review`
- [x] GitHub job-list source (SimplifyJobs listings.json, ETag incremental). YC: Work at a Startup needs a login, so it stays company seeds only (`seeds/vc-portfolios.mjs`)
- [x] Title filter additions (MLOps, AI/ML infrastructure, ML platform, back-end spellings)
- [x] `cycle` scheduled 3x/day

### Phase 3: Application preparation (done 2026-11-28)
- [x] Materials via headless `claude -p` evaluate and pdf workers built on the web app's audited argv and persistence modules (no write tools in the agent, posting-guard first). **AC met:** live evaluation persisted report + tracker row; live CV renders refused by the page-budget, voice and fact gates exactly as designed
- [x] Readiness requires generate-pdf's fact gate: renders are never called with `--skip-fact-check`; gate failures retried with the gate's own message (max 3 attempts)
- [x] Approval queue: `queue`, `approve`, `redo`, `skip`; `prepare --auto` off by default, capped per run
- [ ] Cover letters: `modes/cover.md` needs the candidate's four Step 6 answers before drafting, so they stay interactive (`/career-ops cover <slug>`)

### Phase 4: Application assistance (done 2026-11-28, using the web apply engine)
- [x] `apply` / `applied` / `abandon` with approval, duplicate, liveness and single-session checks; tracker writes via `set-status.mjs`. **AC met:** tests cover refusal of a second session, of a submitted job, of a tracker-applied job, and recovery from a stale session
- [x] Reconcile with the tracker on every run
- [x] Live: web UI apply page renders for a real tracker row
- [ ] Gaps left in the web engine (owner-reviewed `web/`): Workday/iCIMS unsupported, failure screenshots not persisted, the apply page shows `## Application Answers` (filled answers) not the report's Section H drafts

### Phase 5: Communication (done 2026-12-03; live Gmail blocked on the user's OAuth client)
- Gmail reply ingestion (`autopilot/lib/gmail.mjs`): own read-only reader using the gmail plugin's keys and DMARC helper, loopback consent helper, feeding `reply-matcher.mjs` → `data/reply-candidates.json` → `reply-watch.mjs`. Mock-tested against a fake Google API and a real loopback server; **not run live** (no OAuth client yet)
- Follow-up / thank-you drafts from `followup-cadence.mjs` into a `drafts` approval queue; `drafts sent` writes `data/follow-ups.md`. Live run on a real tracker: no follow-ups due yet
- Networking log (`touches`) and outreach drafts for user-named contacts
- Acceptance: nothing sends; drafts need approval; unmatched or unauthenticated mail never touches disk; tests in `tests/autopilot/communication.test.mjs` (21)

### Phase 6: Scheduling and analytics (done 2026-12-03)
- Daily workflow: the one cycle job (08:00/13:00/18:00) runs scan → screen → rank → materials (if `materials.auto`) → replies → follow-up drafts → weekly prune → digest, notifying only when actionable. One job instead of separate morning/evening jobs: fewer launchd entries, same coverage
- Funnel analytics by ATS/channel, priority, eligibility and resume version (`cv_version` recorded from now on); cache and run-log pruning
- **Changed from plan:** dashboard is a self-contained local HTML file (`dashboard --open`), not Next.js pages in `web/`. Reason: the web dev server costs ~500 MB+ RAM on an 8 GB machine, and `web/` is owner-reviewed upstream. Actions stay in the CLI
- Interview-prep triggers in the digest (no automatic model spend)
- Live run on real data: analytics over a few hundred discovered jobs; digest flagged a failing schedule; dashboard rendered (checked by screenshot, no horizontal scroll at 390 px)

---

## 7. Blockers needing the user

| Item | Needed for |
|---|---|
| Google Cloud OAuth client (Desktop app) + consent | Gmail reply ingestion (Phase 5) |
| Optional API key (Anthropic or OpenAI-compatible) | Unattended LLM stages without `claude -p`; otherwise `claude -p` on the user's plan |
| Final click on every Submit / Send | Always, by design |

---

## 8. Known limitations

- **Scheduled runs fail while the checkout is in `~/Desktop`** (found 2026-12-03):
  macOS privacy protection gives background launchd jobs `Operation not permitted`
  (exit 126). Every scheduled cycle since install failed; only manual runs worked.
  Fix: move the checkout out of `~/Desktop` (recommended) or grant Full Disk Access
  to `/bin/bash`, then `schedule install`. See `autopilot/docs/SETUP.md`.

- macOS launchd cannot run while the laptop sleeps or is off; a missed calendar
  slot runs once on wake. The wrapper waits for network before scanning.
- Workday and custom career sites behind Cloudflare stay manual
  (`data/target-companies-workday.md`).
- LinkedIn and Indeed stay manual (alerts / pasted links).
- E-Verify status is not in any open dataset with a stable API; it is always
  `requires_verification` with a link to e-verify.gov.
- Eligibility output is a screening aid, not legal advice.
