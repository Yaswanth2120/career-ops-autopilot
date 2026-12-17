# Autopilot setup

Requirements: macOS, Node 22.13+ (the same Node career-ops uses), a working
career-ops checkout (`node doctor.mjs` passes). No Docker, no GPU, no local
model, no paid service.

## 1. Branch

Autopilot lives on its own branch so upstream updates stay clean:

```bash
git switch autopilot
```

`config/local-paths.txt` declares `autopilot/` and `IMPLEMENTATION_PLAN.md` as
fork-owned. It is tracked on this branch (`.gitignore` un-ignores it).

## 2. Answer bank

```bash
node autopilot/cli.mjs answers init
node autopilot/cli.mjs answers list
```

Open `data/answer-bank.yml`, check every entry, then verify each one you agree
with:

```bash
node autopilot/cli.mjs answers verify needs_sponsorship
```

Add answers of your own by hand. Give each a `source` of
`user-stated YYYY-MM-DD`, then run `answers check`.

## 3. Schedule

```bash
node autopilot/cli.mjs schedule print      # inspect the plist
node autopilot/cli.mjs schedule install    # load it into launchd
launchctl kickstart gui/$(id -u)/io.career-ops.autopilot.cycle   # run now
tail -f data/logs/autopilot-cycle.log
```

`install --replace-legacy` also removes the older `io.career-ops.scan` job.
`schedule uninstall` removes the autopilot job.

Pause everything without uninstalling: `node autopilot/cli.mjs pause`; undo
with `resume`.

### macOS privacy: the schedule cannot read `~/Desktop`

macOS blocks background launchd jobs from `~/Desktop`, `~/Documents` and
`~/Downloads` unless the program has been granted access. A checkout there
fails every scheduled run with `Operation not permitted` in
`data/logs/launchd-cycle.err` (exit code 126 in `launchctl print`). Two fixes:

1. **Move the checkout** somewhere unprotected, for example `~/career-ops`,
   then run `schedule install` again so the plist points at the new path.
   Nothing extra is granted. (Recommended.)
2. Grant **Full Disk Access** to `/bin/bash` in System Settings → Privacy &
   Security. Broad: every bash script launched in the background gets it.

## 4. Gmail replies (optional, read-only)

Reply ingestion reads your inbox with the `gmail.readonly` scope only. It
never sends, labels, archives or deletes. Without it, paste replies by hand
with `node autopilot/cli.mjs replies paste`.

1. In Google Cloud Console create a project, enable the **Gmail API**, and
   configure the OAuth consent screen (External, Testing; add yourself as a
   test user). Google expires refresh tokens from a Testing-mode app after
   7 days; when `replies fetch` reports a token error, re-run step 3.
2. Create an **OAuth client ID** of type **Desktop app**. Put its values in
   the data root's `.env`:

   ```bash
   GMAIL_CLIENT_ID=...apps.googleusercontent.com
   GMAIL_CLIENT_SECRET=...
   ```

3. Run the one-time consent. It opens Google in your browser and receives the
   answer on a `127.0.0.1` port; the refresh token is written to `.env`
   (mode 600) and never printed:

   ```bash
   node autopilot/cli.mjs gmail auth
   node autopilot/cli.mjs replies fetch --days 14
   node autopilot/cli.mjs replies review      # reply-watch.mjs asks before each status change
   ```

Only messages that pass DMARC and match a tracker row are saved to
`data/reply-candidates.json`; everything else is skipped by id. Revoke access
any time at myaccount.google.com/permissions.

## 5. Digest and dashboard

The cycle writes `data/digests/<date>.md` after every run and notifies you
only when something needs you. On demand:

```bash
node autopilot/cli.mjs digest
node autopilot/cli.mjs dashboard --open     # local HTML file
node autopilot/cli.mjs analytics
node autopilot/cli.mjs prune --dry-run      # see what weekly pruning would remove
```

## 6. Configuration (environment)

See [`../.env.example`](../.env.example). All are optional.

## Troubleshooting

| Symptom | Check |
|---|---|
| No new log lines after a slot | `launchctl print gui/$(id -u)/io.career-ops.autopilot.cycle`; `data/logs/launchd-cycle.err` |
| `another run is active` | A scan is still running; it exits on its own or hits the time limit |
| `no network after 120s` | Laptop woke without Wi-Fi; the next slot retries |
| `Operation not permitted` in `launchd-cycle.err`, exit 126 | The checkout is in a privacy-protected folder; see "macOS privacy" above |
| `Gmail token refresh failed (HTTP 400)` | Refresh token expired or revoked; run `gmail auth` again |
| Runs while asleep | They cannot. launchd runs one missed slot on wake |
| `node not found` | Reinstall the schedule from the Node you use: `node autopilot/cli.mjs schedule install` |
