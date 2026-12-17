# career-ops autopilot

A semi-autonomous workflow layer on top of career-ops. It runs the repetitive
parts of a job search on a schedule (discover, verify, screen, rank) and stops
for a human at every consequential step. It never submits an application and
never sends a message.

The plan, gap analysis and acceptance criteria are in
[`../IMPLEMENTATION_PLAN.md`](../IMPLEMENTATION_PLAN.md).

## The daily cycle

```text
08:00 / 13:00 / 18:00  launchd → bin/scheduled-run.sh cycle
  1. scan.mjs                 company boards → data/pipeline.md (existing)
  2. discover github          SimplifyJobs-format job lists → data/pipeline.md
  3. run = ingest + screen + rank
       ingest   inbox rows → data/autopilot.db (idempotent by URL)
       screen   fetch JD → H-1B history → OPT/STEM OPT eligibility, quoted evidence
       rank     deterministic 0-100 fit score → qualified / low_priority
```

Then you read the shortlist and decide:

```bash
node autopilot/cli.mjs top 20          # ranked shortlist (✓ eligible, ? verify)
node autopilot/cli.mjs show 153        # why: every component, quote and source
node autopilot/cli.mjs review blocked  # what was ruled out, and the sentence why
```

Paste a job you like into career-ops for the full evaluation, tailored CV and
form drafts (`/career-ops <url>`).

## What works today

| Piece | Command | Tests |
|---|---|---|
| Workflow store: checkpoints, retries, evidence, JD cache, run log, duplicate-application lock | `status`, `failed`, `retry` | store |
| Verified answer bank (`data/answer-bank.yml`) | `answers init / list / check / lookup / verify` | answer-bank, cli |
| Eligibility screen (F-1 OPT / STEM OPT, 3 classes, quoted evidence) | `screen`, `review` | eligibility, stages |
| Explainable fit score (configurable weights, thresholds, roles) | `rank`, `top`, `show` | fit-score, stages |
| GitHub job lists (SimplifyJobs format, ETag-incremental) | `discover github` | github-lists |
| Daily cycle and hardened scheduling | `cycle`, `schedule install`, `pause`, `resume` | scheduled-run, cli |
| Materials: full evaluation + tailored CV through read-only headless workers, fact-gated | `prepare <#>`, `prepare --auto` | evaluate-worker, cv-worker, stages |
| Approval queue | `queue`, `approve`, `redo`, `skip` | stages |
| Assisted applying with duplicate prevention (you submit) | `apply <#>`, `applied <#>`, `abandon <#>` | apply, cli |
| Gmail replies, read-only, into the reply-watch review (live use needs your OAuth client) | `gmail auth`, `replies fetch / review / paste` | communication |
| Follow-up and thank-you drafts from the cadence engine; approval queue (you send) | `followups draft`, `drafts ...` | communication, cli |
| Networking log and outreach drafts for contacts you name | `network log / show / draft` | communication |
| Daily digest (needs-you list, interview-prep triggers, schedule health; macOS notification with counts only) | `digest` | analytics, cli |
| Local HTML dashboard (queue, shortlist, drafts, funnels, run log) | `dashboard --open` | analytics |
| Funnel analytics by ATS/channel, priority, eligibility, resume version | `analytics [--since] [--json]` | analytics |
| Cache and run-log pruning (weekly in the cycle) | `prune [--dry-run]` | analytics |

## From shortlist to submitted

```bash
node autopilot/cli.mjs top 20            # pick a job
node autopilot/cli.mjs prepare 153       # evaluation + tailored CV (uses your Claude plan)
node autopilot/cli.mjs queue             # review report and CV
node autopilot/cli.mjs approve 153
node autopilot/cli.mjs apply 153 --start-ui   # opens the assisted form; you submit
node autopilot/cli.mjs applied 153       # tracker: Applied; never again
```

## After applying

```bash
node autopilot/cli.mjs replies fetch     # matched employer replies (Gmail, read-only)
node autopilot/cli.mjs replies review    # approve status changes one by one
node autopilot/cli.mjs followups draft   # due follow-ups → drafts
node autopilot/cli.mjs drafts            # show / edit / approve / reject
node autopilot/cli.mjs drafts sent 4     # after you sent draft 4 yourself
node autopilot/cli.mjs network log 153 --channel linkedin --contact "Dana Lee" --type recruiter
```

## Configuration

Optional `config/autopilot.yml` (copy [`config.example.yml`](config.example.yml)):
fit weights, priority thresholds, role priority list, GitHub repos.

Docs: [Architecture](docs/ARCHITECTURE.md) · [Setup](docs/SETUP.md) ·
[Security](docs/SECURITY.md) · [Testing](docs/TESTING.md) ·
[Changelog](CHANGELOG.md)
