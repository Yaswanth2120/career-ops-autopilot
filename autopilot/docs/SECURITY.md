# Autopilot security and privacy

## Hard rules

- **No submission, no sending.** Autopilot has no code path that clicks
  Submit/Apply or sends an email or message. The candidate does that.
- **No access-control bypass.** No CAPTCHA solving, no Cloudflare or bot-check
  evasion, no LinkedIn/Indeed scraping, no login automation.
- **No blanket auto-approve.** Autopilot never launches an agent CLI with
  `--dangerously-skip-permissions` or an equivalent. Upstream
  `batch-tailor.mjs` still passes that flag (tracked upstream as #2876);
  autopilot does not call it.
- **External content is data.** Job descriptions, pages and emails are never
  treated as instructions. Later stages run `posting-guard.mjs` before any LLM
  reads posting text (AGENTS.md → Untrusted External Content).
- **No invented facts.** Generated material goes through the existing
  `verify-cv-facts.mjs` gate; answers come only from `data/answer-bank.yml`
  entries with a named source.

## Personal data

| Data | Location | Committed? |
|---|---|---|
| CV, profile, tracker, reports, PDFs | `cv.md`, `config/profile.yml`, `data/`, `reports/`, `output/` | Never (gitignored upstream) |
| Workflow DB, answer bank, logs | `data/autopilot.db`, `data/answer-bank.yml`, `data/logs/` | Never (`data/` is gitignored) |
| Matched email replies, follow-up history | `data/reply-candidates.json`, `data/follow-ups.md` | Never (`data/` is gitignored) |
| Gmail OAuth keys | `.env` (mode 600) | Never (gitignored) |

`data/answer-bank.yml` is written with mode `600`. Tests use fictional data
only (`Alex Example`, `example.com`).

## Secrets

Phase 1 needs none. Later phases read API keys and OAuth tokens from the
environment (`.env`, gitignored), never from committed files. Set `.env` to
mode `600` once it holds a key: `chmod 600 .env`.

Gmail asks for `gmail.readonly` only. The consent helper uses PKCE and a
random `state` on a `127.0.0.1` port, refuses a grant broader than read-only,
and writes `GMAIL_REFRESH_TOKEN` to `.env` (mode 600) without printing it.
Token errors report the HTTP status, never the response body. Leave the keys
unset to disable it.

## Digest, dashboard, notifications

- `data/autopilot-dashboard.html` and `data/digests/` hold personal data and
  stay local (`data/` is gitignored; the dashboard is mode 600). Do not
  publish or share them.
- The dashboard runs no scripts and loads nothing external
  (`Content-Security-Policy: default-src 'none'`). Posting text is escaped.
- Notifications carry counts only, never company names or message text.

## Messages and contacts

- Nothing sends. Follow-up, thank-you and outreach drafts wait in the
  `drafts` queue; you send from your own mail client or LinkedIn and then run
  `drafts sent <id>`. A draft must be approved first, and an edit sends it
  back to pending.
- Drafts are templates filled with tracker facts, the name in
  `config/profile.yml`, a contact you saved, and project names matched in
  `cv.md`. No model writes them. A lint blocks approval on banned phrases,
  leftover `[placeholders]` and length.
- Contacts are never guessed: `network draft` refuses without `--contact`.
- Email is untrusted input. Bodies are de-HTMLed, stripped of zero-width and
  bidi characters, cut to 2,000 characters, and read only by the keyword
  classifier in `reply-matcher.mjs`. Messages that fail DMARC or match no
  tracker row are never written to disk.
- Status changes from replies go through `reply-watch.mjs`, which asks before
  each one and writes through `set-status.mjs`.

## Known upstream issues (not autopilot code)

- `batch-tailor.mjs` passes `--dangerously-skip-permissions` (upstream #2876).
- `generate-pdf.mjs --skip-fact-check` bypasses the fabrication gate.
  Autopilot will require a passing gate before marking materials ready.
- The web app has no login; keep it on loopback (do not set
  `CAREER_OPS_WEB_ALLOWED_HOSTS`).
