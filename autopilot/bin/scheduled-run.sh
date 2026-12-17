#!/bin/bash
# autopilot/bin/scheduled-run.sh — run one scheduled career-ops task safely.
#
#   scheduled-run.sh cycle                # scan → GitHub lists → screen → rank
#   scheduled-run.sh scan                 # node scan.mjs
#   scheduled-run.sh autopilot <args...>  # node autopilot/cli.mjs <args...>
#
# What it adds over calling node from launchd directly:
#   - single instance per task (a lock directory holding the PID; a lock left
#     by a crashed run is cleared when that PID is gone)
#   - pause switch: if {data}/data/autopilot.paused exists, exit 0 and log it
#   - waits for the network after wake (launchd runs a missed slot on wake,
#     often before Wi-Fi is back)
#   - timestamped log lines in {data}/data/logs/autopilot-<task>.log, rotated
#     at AUTOPILOT_LOG_MAX_BYTES (default 5 MB, 3 old copies kept)
#   - a hard time limit (AUTOPILOT_MAX_SECONDS, default 2700) and clean
#     SIGTERM forwarding, so a hung run never blocks the next slot
#
# Exit codes: 0 ok or paused · 75 another run holds the lock · 69 no network ·
# 124 time limit hit · otherwise the task's own exit code.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd)"
TASK="${1:-}"
[ -n "$TASK" ] || { echo "usage: $0 scan | autopilot <args>" >&2; exit 64; }
shift

NODE_BIN="${AUTOPILOT_NODE:-$(command -v node || true)}"
[ -n "$NODE_BIN" ] || { echo "node not found: set AUTOPILOT_NODE" >&2; exit 127; }

# Data root: same precedence as path-resolver.mjs (env, marker file, repo).
if [ -n "${AUTOPILOT_DATA_DIR:-}" ]; then
  DATA="$AUTOPILOT_DATA_DIR"
else
  DATA="$(cd "$REPO" && "$NODE_BIN" --input-type=module -e "import('./path-resolver.mjs').then(m => console.log(m.getCareerOpsRoot()))" 2>/dev/null)"
  [ -n "$DATA" ] || DATA="$REPO"
fi

LOG_DIR="$DATA/data/logs"
mkdir -p "$LOG_DIR"
SAFE_TASK="$(printf '%s' "$TASK" | tr -c 'A-Za-z0-9_-' '_')"
LOG="$LOG_DIR/autopilot-$SAFE_TASK.log"
LOCK="$DATA/data/.autopilot-$SAFE_TASK.lock"
MAX_BYTES="${AUTOPILOT_LOG_MAX_BYTES:-5242880}"
KEEP="${AUTOPILOT_LOG_KEEP:-3}"
MAX_SECONDS="${AUTOPILOT_MAX_SECONDS:-2700}"
NET_WAIT="${AUTOPILOT_NET_WAIT_SECONDS:-120}"
NET_URL="${AUTOPILOT_NET_CHECK_URL:-https://boards-api.greenhouse.io/v1/boards/example/jobs}"

rotate() {
  [ -f "$LOG" ] || return 0
  local size
  size=$(wc -c < "$LOG" | tr -d ' ')
  [ "$size" -ge "$MAX_BYTES" ] || return 0
  local i=$KEEP
  rm -f "$LOG.$KEEP"
  while [ "$i" -gt 1 ]; do
    [ -f "$LOG.$((i - 1))" ] && mv "$LOG.$((i - 1))" "$LOG.$i"
    i=$((i - 1))
  done
  mv "$LOG" "$LOG.1"
}

log() { printf '%s [%s] %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$SAFE_TASK" "$*" >> "$LOG"; }

rotate

if [ -f "$DATA/data/autopilot.paused" ]; then
  log "paused (remove data/autopilot.paused or run: node autopilot/cli.mjs resume); skipping"
  exit 0
fi

# ── single-instance lock ────────────────────────────────────────────
if ! mkdir "$LOCK" 2>/dev/null; then
  OTHER="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [ -n "$OTHER" ] && kill -0 "$OTHER" 2>/dev/null; then
    log "another run is active (pid $OTHER); exiting"
    exit 75
  fi
  log "clearing stale lock (pid ${OTHER:-unknown} is gone)"
  rm -rf "$LOCK"
  mkdir "$LOCK" 2>/dev/null || { log "could not take the lock; exiting"; exit 75; }
fi
echo $$ > "$LOCK/pid"

CHILD=""
cleanup() { rm -rf "$LOCK"; }
on_signal() {
  log "received $1; stopping task"
  [ -n "$CHILD" ] && kill -TERM "$CHILD" 2>/dev/null && wait "$CHILD" 2>/dev/null
  cleanup
  exit 143
}
trap cleanup EXIT
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

# ── network wait ────────────────────────────────────────────────────
if [ "${AUTOPILOT_SKIP_NET_CHECK:-0}" != "1" ]; then
  waited=0
  until curl -s -o /dev/null --max-time 5 "$NET_URL"; do
    if [ "$waited" -ge "$NET_WAIT" ]; then
      log "no network after ${NET_WAIT}s; exiting (the next slot will retry)"
      exit 69
    fi
    sleep 10
    waited=$((waited + 10))
  done
  [ "$waited" -gt 0 ] && log "network up after ${waited}s"
fi

# ── the task ────────────────────────────────────────────────────────
if [ -n "${AUTOPILOT_TEST_CMD:-}" ]; then
  CMD=(/bin/bash -c "$AUTOPILOT_TEST_CMD")
else
  case "$TASK" in
    scan) CMD=("$NODE_BIN" "$REPO/scan.mjs" "$@") ;;
    cycle) CMD=("$NODE_BIN" "$REPO/autopilot/cli.mjs" cycle "$@") ;;
    autopilot) CMD=("$NODE_BIN" "$REPO/autopilot/cli.mjs" "$@") ;;
    *) log "unknown task: $TASK"; exit 64 ;;
  esac
fi

log "start: ${CMD[*]##*/}"
START=$(date +%s)
cd "$REPO" || exit 1
# perl's alarm gives macOS a portable hard time limit (no coreutils timeout):
# the pending alarm survives exec, and SIGALRM ends the task (exit 142).
perl -e 'alarm shift; exec @ARGV or exit 127' \
  "$MAX_SECONDS" "${CMD[@]}" > >(while IFS= read -r line; do log "$line"; done) 2>&1 &
CHILD=$!
wait "$CHILD"
STATUS=$?
CHILD=""
# Let the log reader drain.
sleep 0.2
if [ "$STATUS" -eq 124 ] || [ "$STATUS" -eq 142 ]; then
  log "time limit of ${MAX_SECONDS}s hit; task stopped"
  STATUS=124
fi
log "end: exit $STATUS after $(( $(date +%s) - START ))s"
exit "$STATUS"
