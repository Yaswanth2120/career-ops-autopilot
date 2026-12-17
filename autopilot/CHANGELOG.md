# Autopilot changelog

## 0.6.0 (2026-12-03): Phase 6 insight and upkeep

- `analytics`: funnel by ATS/channel, fit priority, eligibility class and
  resume version, joined with tracker outcomes; recorded model spend;
  small-sample warning. `--since`, `--json`.
- `digest`: needs-you list, new high-priority jobs, interview-prep triggers,
  schedule health → `data/digests/<date>.md`; counts-only macOS notification.
- `dashboard`: self-contained local HTML (no scripts, strict CSP).
- `prune`: rebuildable caches, old CV diagnostics, old run rows; `VACUUM`.
- `cycle` ends with `prune --if-due` (weekly) and `digest --notify-if-actionable`.
- Generated CVs record `cv_version` (hash of `cv.md`) for resume analytics.

## 0.5.0 (2026-12-03): Phase 5 communication

- Gmail replies: `gmail auth` (Desktop OAuth on a loopback port, PKCE,
  `gmail.readonly` only, refresh token to `.env` mode 600) and
  `replies fetch` (DMARC-authenticated messages that match a tracker row →
  `data/reply-candidates.json`; nothing else stored). `replies review` and
  `replies paste` hand off to `reply-watch.mjs` and `paste-reply.mjs`.
- Follow-ups: `followups draft` turns due `followup-cadence.mjs` entries into
  template drafts (follow-up 1 and 2, interview thank-you; none when cold).
- Draft queue: `drafts` list / show / edit / approve / reject / sent. Approval
  is linted; `sent` writes the canonical `data/follow-ups.md` row.
- Networking log: `network log / show / draft` (`touches` table; outreach
  drafts need a contact you name).
- `cycle` now ends with `replies fetch --if-connected` and `followups draft`.
- Docs: macOS privacy note. Scheduled runs from `~/Desktop` fail with
  `Operation not permitted`.

## 0.4.0 (2026-11-28): Phase 4 application assistance

- `apply <#>`: approval, duplicate (store lock and tracker status), liveness
  and single-session checks, then opens the web UI's assisted form
  (`--start-ui` starts it). `applied <#>` writes Applied through
  `set-status.mjs` and locks the job permanently; `abandon <#>` releases it.
- `run` reconciles with the tracker: applications recorded anywhere are
  locked; stale apply sessions are released.

## 0.3.0 (2026-11-28): Phase 3 application preparation

- Headless evaluate and CV workers built on the web app's own modules
  (`buildPrompt`, `claudeCliArgs` + `verifyClaudeArgs`, report and CV
  envelopes, `persistEvaluation`, `materializeTailoredCv`, `renderAndMarkPdf`):
  the agent never holds a write tool or Bash; posting-guard runs first.
- `prepare <#>` / `prepare --auto` (off by default; `materials.max_per_run`),
  checkpointed per step, links existing tracker rows instead of re-evaluating,
  stops below 4.0. CV render gates (page budget, voice, fact check) retried
  with every earlier gate message, max 3 attempts; failed drafts kept in
  `output/diagnostics/`.
- Approval queue: `queue`, `approve`, `redo`, `skip`.
- `--help` on the CLI; repo conventions (`localToday`, `isMainModule`,
  `getProfilePath`, `loadYaml`).

## 0.2.0 (2026-11-28): Phase 2 discovery, screening and ranking

- Eligibility screen hardened against 361 real postings: false alarms from
  privacy boilerplate, export-license wording, "BS, MS, or PhD" lists and
  "our clients" fixed; run-on quotes centered on the match; ruleset changes
  re-screen blocked jobs; a failed fetch reuses the cached JD.
- Location check against `portals.yml` (outside target → verify).
- JD fetching: amazon.jobs search API and page JSON-LD fallbacks; closed
  postings move to `expired`. H-1B lookups use the recorded DOL entity.
- Deterministic fit score (0-100) with configurable weights, thresholds and
  role priority; `rank`, `top`, `show`.
- GitHub job lists (SimplifyJobs format) with ETag caching: `discover github`.
- `cycle` (scan → GitHub → screen → rank) is now what the schedule runs
  (`io.career-ops.autopilot.cycle`, replacing the scan-only job).
- User config (not committed): `portals.yml` title filter adds MLOps, AI/ML
  infrastructure, ML platform and back-end spellings.

## 0.1.0 (2026-11-28): Phase 1 foundation

- Repository audit and `IMPLEMENTATION_PLAN.md`.
- Workflow store `data/autopilot.db`: jobs, stage checkpoints with retry
  limits, evidence, stage history, run log, duplicate-application lock.
- Verified answer bank `data/answer-bank.yml` with sources; immigration, legal,
  EEO and salary questions always pause; inverted sponsorship phrasing refused.
- `scheduled-run.sh`: single-instance lock, pause switch, network wait,
  timestamped rotated logs, hard time limit, signal forwarding.
- `cli.mjs`: `status`, `pause`, `resume`, `answers`, `failed`, `retry`,
  `schedule`.
- User config (not committed): `portals.yml` location filter now keeps "Remote
  US", city-only US locations (San Francisco, Seattle, Sunnyvale…) and the
  Chinese spellings of San Jose and Seattle, which were being dropped.
