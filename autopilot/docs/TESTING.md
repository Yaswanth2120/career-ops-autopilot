# Autopilot tests

```bash
node --test 'tests/autopilot/*.test.mjs'
```

Runs in about 10 seconds. No network, no real applications, no real email; every
test works in a temporary directory with fictional data.

| File | Covers |
|---|---|
| `store.test.mjs` | URL canonicalization, idempotent upsert, stage transition map, checkpoint skip/retry/exhaust/reset, duplicate-application lock across restarts (stale takeover, permanent submission), evidence source requirement and rollback, interrupted runs |
| `answer-bank.test.mjs` | Question classification, profile seeding (only existing fields, nothing legal concluded), always-pause categories, inverted "without sponsorship" refusal, unknown questions, validation, non-destructive merge |
| `scheduled-run.test.mjs` | Timestamped logging, single-instance lock (exit 75), stale lock recovery, pause file, time limit (exit 124), log rotation bounds, exit-code pass-through |
| `cli.test.mjs` | `answers init/check/verify/lookup` end to end, private file mode, pause/resume, plist rendering, XML escaping, `plutil -lint`, daily cycle step order |
| `eligibility.test.mjs` | Every blocker and concern rule, negation and boilerplate exclusions, real-posting regressions (sponsorship refusals, export-control and privacy boilerplate), HTML/zero-width normalization, run-on quote centering, prompt-injection text has no effect, determinism |
| `fit-score.test.mjs` | Vocabulary boundaries (Java vs JavaScript, Go, agents), required/preferred split, explainability fields, determinism, configurable weights/thresholds, years bands, role priority and caps, recency bands, network, small-sample shrinkage |
| `stages.test.mjs` | Inbox parsing, idempotent ingest, screen → evidence → stage, unreadable JD, closed posting → expired, location downgrade, DOL entity map, rank with cached JD and contacts, ruleset re-screen releasing a false positive, cached JD on fetch failure |
| `jd-fetch.test.mjs` | amazon.jobs search API by id, fallback order, closure reporting |
| `evaluate-worker.test.mjs` | Evaluate argv denies every write tool and Task by name, MCP locked, no blanket flags; envelope → reserve → persist → merge → release order; no envelope / error result / empty JD saves nothing |
| `cv-worker.test.mjs` | pdf argv is local read-only; report lookup ignores reservations; build → save → render order; a failed build renders nothing; gate failures retried with every earlier gate message (max 3), unfixable failures not retried |
| `apply.test.mjs` | start → submit → refuse forever; second session refused, same session resumes; unapproved, closed, tracker-applied jobs refused; failed tracker write leaves the job unapplied; abandon; reconcile locks external applications and releases stale sessions, idempotently |
| `github-lists.test.mjs` | Listing selection counts, citizenship-required set aside, ETag 304 path, repo-name validation |

The upstream suite still applies. On an 8 GB machine, cap its parallelism:

```bash
caffeinate -i node test-all.mjs --quick --jobs 3
```

With the default (one job per core) next to a browser and VS Code, the
machine runs out of RAM, swaps, and suites are killed at their time budget:
on 2026-11-30 that produced 50-109 spurious "killed after Ns" failures and
zero real ones. `caffeinate -i` stops idle sleep from stalling a long run.

## Results

| Date | Command | Result |
|---|---|---|
| 2026-11-28 | `node --test 'tests/autopilot/*.test.mjs'` (Phase 1) | 26 passed, 0 failed |
| 2026-11-28 | `node test-all.mjs --quick` (Phase 1 + eligibility) | 26211 passed, 0 failed, 13 pre-existing warnings |
| 2026-11-28 | `node --test 'tests/autopilot/*.test.mjs'` (Phase 2) | 72 passed, 0 failed |
| 2026-11-28 | `node --test 'tests/autopilot/*.test.mjs'` (Phases 3-4) | 91 passed, 0 failed |

| 2026-11-30 | `node --test 'tests/autopilot/*.test.mjs'` (Phases 2-4) | 94 passed, 0 failed |
| 2026-11-30 | `caffeinate -i node test-all.mjs --quick --jobs 3` | 26225 passed, 0 failed, 14 warnings (none from autopilot) |

### Live checks (real services, 2026-11-28 to 2026-11-30)

| Check | Result |
|---|---|
| `prepare <#>` on a real posting: headless evaluation end to end | Report written with archived JD, tracker row added, reservation released, about $1 of model usage; scored below 4.0 → low_priority, no CV (correct) |
| CV worker on a real report, single attempt | Refused by the page-budget gate (2 pages, limit 1) |
| CV worker on a real report, one retry | Fact gate blocked `tool=redis)`, retry overflowed; led to multi-gate retries and draft diagnostics |
| Web UI `/pipeline/<#>/apply` for a real tracker row | HTTP 200, posting link, tailored CV, work and education copy fields |
| CV worker, 3 attempts with all gate messages | Voice → page budget → fact ("~3 years", derived); each fix broke another gate |
| CV worker with gates stated up front | Still overflowed: the competency grid costs about a third of a page |
| CV worker with grid dropped and a 300-word budget | Missed by 12 and 47 words; third attempt added an unsupported skill. Not yet a passing live render: spill measurement added for the next attempt |
