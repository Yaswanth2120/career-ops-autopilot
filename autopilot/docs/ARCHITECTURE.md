# Autopilot architecture

## Where it sits

```
launchd ──► autopilot/bin/scheduled-run.sh ──► scan.mjs (existing) ──► data/pipeline.md
                    │                    └──► autopilot/cli.mjs ──► data/autopilot.db
                    ▼
            data/logs/autopilot-*.log
```

Autopilot adds files; it does not change upstream career-ops files. All of
`autopilot/` and `IMPLEMENTATION_PLAN.md` are declared in
`config/local-paths.txt`, so `update-system.mjs apply` never touches them and
the path-coverage guard accepts them.

## Storage

| File | Layer | Holds |
|---|---|---|
| `data/applications.md` | user (existing) | Applications: source of truth, unchanged |
| `data/autopilot.db` | user (new) | Workflow state: jobs, stage checkpoints, evidence, stage events, runs, application locks |
| `data/answer-bank.yml` | user (new) | Verified form answers with sources |
| `data/autopilot.paused` | user (new) | Present = scheduled runs skip |
| `data/logs/autopilot-<task>.log` | user (new) | Timestamped run logs, rotated |

`data/autopilot.db` uses `node:sqlite` (built into Node 22.13+), WAL mode and
a 5 s busy timeout. No new npm dependency.

### Tables

- `jobs`: one row per posting, unique on a canonical URL key (host
  lowercased, `www.` dropped, fragment and tracking parameters removed).
- `stage_results`: one checkpoint per (job, stage) with an input hash.
  `runStage` skips a stage already done for the same input and retries a failed
  one up to `maxAttempts`, then reports `exhausted` until `retry` clears it.
- `evidence`: per-job eligibility/fit evidence. Every row needs a `source`.
- `stage_events`: append-only stage history.
- `runs`: run log; runs still `running` at the next start are marked
  `interrupted`.
- `app_locks`: the duplicate-application guard. `in_progress` locks are
  per-holder and taken over only when stale (2 h); `submitted` is permanent.
- `drafts`: the message approval queue (`followup`, `thankyou`, `outreach`).
  `pending → approved → sent`, or `rejected` / `superseded`; unique on a
  dedupe key such as `followup:<tracker #>:<follow-ups sent>`.
- `touches`: the networking log, one row per contact in either direction,
  tied to a job, a tracker row, or just a company.

### Workflow stages

`discovered → eligibility_review → qualified | low_priority | ineligible →
resume_generated → awaiting_approval → ready_to_apply →
application_in_progress → applied`, plus `expired` / `withdrawn` from any
non-terminal stage. Transitions outside this map are refused. After `applied`,
the existing tracker (`set-status.mjs`) owns the status.

## Answer bank

`lookup(question)` classifies the question deterministically (sponsorship is
checked before work authorization, so "authorized to work without
sponsorship" is a sponsorship question), finds the longest matching pattern,
and returns `pause_for_review: true` when:

- the category is work authorization, sponsorship, legal, EEO, salary or
  background check, always;
- the entry is not verified yet;
- the question contains a phrase in the entry's `refuse_if` list. The
  needs-sponsorship answer refuses "without …" phrasings, whose honest answer
  is the opposite;
- nothing matches (then `answer` is `null`).

## Scheduled runs

`scheduled-run.sh <task>` exit codes: `0` ok or paused, `75` another run holds
the lock, `69` no network after the wait, `124` time limit, otherwise the
task's own code. `schedule install` writes
`~/Library/LaunchAgents/io.career-ops.autopilot.cycle.plist` with an explicit
PATH and node binary, `Nice 10`, low-priority I/O, and background process type.

## Eligibility screen (`lib/eligibility.mjs`)

Deterministic regular expressions over the JD, one sentence at a time, after
normalizing HTML, curly quotes, zero-width characters and abbreviation periods
("U.S." → "US", so "U.S. citizen" stays one sentence). Ruleset version
`RULESET_VERSION` is part of the stage input: bumping it re-screens every job,
including ones previously blocked, so a rule fix can release a false positive.

| Class | When |
|---|---|
| `explicitly_ineligible` | A blocker sentence: future sponsorship refused, F-1/OPT excluded, U.S. citizenship, citizenship or permanent residency, security clearance (incl. "ability to obtain"), ITAR "U.S. person" |
| `potentially_eligible` | No blocker, no concern, and a positive: sponsorship offered, OPT welcome, or a strong DOL H-1B history |
| `requires_verification` | Everything else, including silent postings, unreadable JDs, plain "no sponsorship" (fine on OPT now; ask about later H-1B), "for any employer" / "ongoing basis" wording, export control mentions, C2C/1099, client-site placement, outside your location filter |

Negated requirements ("does not require a security clearance") and
known boilerplate (privacy notices about contractor roles, export-license
"sponsorship") are excluded per rule. E-Verify is reported separately
(`mentioned` / `unknown`) and never decides the class. Mandatory gaps (years
above band, PhD required) are reported beside the class.

H-1B history comes from `plugins/h1b-sponsor/check.mjs`, looked up by the DOL
filing entity recorded in `data/target-companies*.md` when there is one (a bare
"Microsoft" otherwise resolves to an unrelated small filer).

Validated on 361 real postings (2026-11-28): every blocker was a real
requirement; four false-alarm patterns found on the first pass were fixed and
pinned by regression tests.

## Fit score (`lib/fit-score.mjs`, `lib/skills-vocab.mjs`)

0-100, same input → same output. Components and default weights: skills 30,
experience 25, projects 15, role 15, recency 10, network 5 (normalized, so any
non-negative weights work). Skills come from a fixed vocabulary of ~80 named
technologies matched with word boundaries; required skills count double
preferred ones (nearest heading decides), and small samples shrink toward 50%
so "3 of 3" is not a perfect score. Experience uses `jd-years.mjs`. Role
alignment follows your role priority list; frontend/mobile, internship and
staff/principal titles are capped. Network is a saved contact in
`data/contacts.tsv`. Bands: ≥80 high, 65-79 review, below low.

The score is a cheap pre-filter, not the evaluation: the LLM evaluation in
`modes/oferta.md` still makes the call.

## Discovery: GitHub job lists (`lib/github-lists.mjs`)

Reads `.github/scripts/listings.json` from SimplifyJobs-format repos over
raw.githubusercontent.com with `If-None-Match`. Keeps active, visible,
recent, US, title-filter-passing listings; writes them through the scanner's
own `appendToPipeline` / `appendToScanHistory` (same locks and dedup). Listings
whose `sponsorship` field says "U.S. Citizenship is Required" are recorded in
the store as ineligible with that field as the source, not dropped silently.

## Materials and approval (`lib/evaluate-worker.mjs`, `lib/cv-worker.mjs`, `prepareJob`)

`prepare <#>` (or `prepare --auto` from the cycle, when `materials.auto` is on)
runs the same headless workers the web app's `/api/run` runs, by importing the
web app's own plain modules. Nothing about the permission policy or the
persistence rules is reimplemented here.

```text
prepareJob
  1. evaluate   tracker already has this opening? → link that row, no new run
                else posting-guard.mjs → buildPrompt('evaluate') →
                claude -p (claudeCliArgs: Read/Glob/Grep/WebFetch/WebSearch;
                Write, Edit, MultiEdit, NotebookEdit, Bash, Task denied by name;
                no MCP servers) → <<report-md>> envelope →
                persistEvaluation (reserve number → report + tracker TSV →
                merge-tracker → release)
  2. stop       evaluation below 4.0 → low_priority, no CV
  3. cv_pdf     buildPrompt('pdf') → claude -p (Read/Glob/Grep only) →
                <<cv-json>> → materializeTailoredCv (title + structure checks)
                → writeCvHtml → renderAndMarkPdf (generate-pdf.mjs, whose
                fact gate blocks invented metrics, tools and titles)
  4. queue      resume_generated → awaiting_approval
```

Each step is a checkpointed stage (`evaluate`, `cv_pdf`), so an interrupted or
failed run resumes after the last finished step and never pays for an
evaluation twice; each step retries at most twice, then waits for
`retry <#> <stage>`. A gated evaluation (dealbreaker, agency question) is
recorded and surfaced (`needs_you`), not retried.

Decisions: `approve` → `ready_to_apply` (you then fill and submit the form
yourself; career-ops `apply` mode can fill it and stops before Submit),
`redo` → back to `qualified` with the CV checkpoint cleared, `skip` →
`low_priority`.

Only the `claude` CLI is supported for materials: it is the one runtime whose
argv the web app's `verifyClaudeArgs` can certify as fenced. Other CLIs are
refused, not run with weaker permissions.

## Application assistance (`startApplication`, `recordApplied`, `reconcileApplications`)

Form filling is the web app's apply engine (`web/src/lib/apply/`, on
`/pipeline/<tracker #>/apply`): a visible Playwright browser launched by the
web server, a label-based submit guard, a hand-off gate for citizenship, EEO,
legal and unknown questions, CAPTCHA and login-wall detection. It is
TypeScript bound to the Next.js runtime, so autopilot drives the steps around
it instead of re-implementing it.

```text
apply <#>     not approved? → refuse
              store lock 'submitted' or tracker row Applied/Responded/...? → refuse, lock
              check-liveness.mjs → closed? → expired
              acquireApplicationLock (one session per job; stale after 2 h)
              → application_in_progress → open the web UI's apply page
(you)         review every field, answer the paused questions, click Submit
applied <#>   set-status.mjs --report <#> Applied (canonical, locked write)
              → markSubmitted (permanent) → applied
abandon <#>   release the lock → ready_to_apply
run           reconcileApplications: tracker says applied (any path) → lock;
              in-progress session older than 2 h with no submission → released
```

The tracker write happens before the store records the submission, so a
failed `set-status.mjs` leaves the job in progress, never half-applied.

## Communication (`lib/gmail.mjs`, `lib/followups.mjs`, `lib/communication.mjs`)

Phase 5 feeds the repo's existing reply and follow-up machinery rather than
replacing it:

```text
replies fetch   OAuth refresh (gmail.readonly) → messages.list (newer_than:Nd,
                no sent/chats/promotions/social) → messages.get per unseen id
                → DMARC check (plugins/gmail/_helpers.mjs) → reply-matcher.mjs
                → matched only → data/reply-candidates.json (pipeline lock, atomic)
replies review  reply-watch.mjs: classify, propose, ask, set-status.mjs
followups draft followup-cadence.mjs --json → due entries → drafts (pending)
                drafts no longer due → superseded
drafts sent <id> approved only → data/follow-ups.md row (withFollowupsLock)
                → the cadence engine schedules the next follow-up; touch logged
network ...     touches; outreach drafts for a contact you name
```

Seen Gmail ids live in `settings.gmail.seen_ids` (newest 5,000), so each
message is fetched once; a failed fetch is retried next run. The cycle runs
`replies fetch --if-connected` (silent when Gmail is not set up) and
`followups draft`. Neither costs model usage.

## Insight and upkeep (`lib/analytics.mjs`, `lib/dashboard.mjs`, `lib/maintenance.mjs`)

- **Analytics** joins `jobs` with the tracker by `tracker_num`. An application
  is a submitted lock or a tracker status of Applied or later; Rejected counts
  only with a submitted lock (the status alone does not say whether it was
  sent). Sources collapse into ATS families (`sourceFamily`). Resume version is
  the `cv.md` hash recorded with each generated CV (`cv_version`, from
  0.6.0 on; older CVs show `unrecorded`). Tracker rows with no autopilot job
  are reported as `manual (tracker only)`. Fewer than 10 applications → rates
  carry a warning. Recorded spend counts successful paid steps only; failed
  CV attempts are not in the store.
- **Digest** (`data/digests/<date>.md`): approvals, ready-to-apply jobs,
  drafts, reply candidates, failed stages, unverified answers, interviews with
  no `interview-prep/<company>-*.md` (a trigger to run `interview-prep`, never
  an automatic spend), and a warning when the last discovery run is over
  30 h old. The cycle sends a macOS notification only when something is
  actionable, with counts only.
- **Dashboard**: one static HTML file (mode 600), CSP `default-src 'none'`,
  no scripts, every value escaped, non-http links neutralized. Chosen over a
  Next.js page: it needs no 500 MB dev server on an 8 GB machine and leaves
  the owner-reviewed `web/` untouched.
- **Prune**: JD cache of out-of-play jobs (ineligible, low priority, expired,
  withdrawn) older than 30 days, autopilot's HTTP cache files and
  `output/diagnostics/autopilot-cv-*` older than 30 days, run rows older than
  180 days, then `VACUUM`. Nothing the user wrote is touched.
