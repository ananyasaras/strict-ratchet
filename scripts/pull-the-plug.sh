#!/usr/bin/env bash
# Pull-the-plug test: kill the night loop while a fixer is working, restart it and watch it recover.
# Run it from a normal terminal, not inside Tirion. It uses real models and opens real pull requests.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build >/dev/null

mark=""
night=""
log=""

start_night() {
  mark=$(mktemp)
  node dist/cli.js night --hours 0.25 --max-items 1 >/dev/null &
  night=$!
}

# Waits until this night's log has a line matching the pattern.
wait_for() {
  until log=$(find runs -maxdepth 1 -name '*.jsonl' -newer "$mark" | sort | head -n 1) && [ -n "$log" ] && grep -qE "$1" "$log"; do
    kill -0 "$night" 2>/dev/null || { echo "The night loop ended before this happened: $1" >&2; exit 1; }
    sleep 1
  done
}

show() {
  grep -E "$1" "$log" | tail -n 1 | node scripts/demo-format.mjs
}

echo "== 1. Start the night shift and wait for a fixer to begin"
start_night
wait_for '"event":"fixer.start"'
show '"event":"fixer.start"'
id=$(grep -m1 '"event":"fixer.start"' "$log" | sed -E 's/.*"fileId":"([^"]+)".*/\1/')

echo "== 2. Pull the plug: kill -9 on the night loop"
kill -KILL "$night"
wait "$night" 2>/dev/null || true

echo "== 3. Wait for the dead run to go stale, then start again"
sleep "${PLUG_WAIT:-65}"
start_night
wait_for "\"fileId\":\"$id\".*\"event\":\"fixer.orphan_recovered\""
show "\"fileId\":\"$id\".*\"event\":\"fixer.orphan_recovered\""

echo "== 4. The same file is carried on to a verdict"
wait_for "\"fileId\":\"$id\".*\"event\":\"(verify.result|item.stop)\""
show "\"fileId\":\"$id\".*\"event\":\"(verify.result|item.stop)\""

echo "== PASS: $id was recovered. Letting the run finish."
wait "$night"
