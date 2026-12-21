#!/usr/bin/env bash
# Records a short night run in the terminal. Run it from a normal terminal, not inside Tirion.
# Usage: bash scripts/demo.sh [minutes]   (default 15)
set -euo pipefail
cd "$(dirname "$0")/.."

# Second stage: runs inside `script`, so everything printed here is recorded.
if [ "${1:-}" = --recorded ]; then
  hours=$(node -e 'console.log(Number(process.argv[1]) / 60)' "$2")
  mark=$(mktemp)
  node dist/cli.js night --hours "$hours" --max-items 1 &
  night=$!
  log=""
  while [ -z "$log" ] && kill -0 "$night" 2>/dev/null; do
    sleep 1
    log=$(find runs -maxdepth 1 -name '*.jsonl' -newer "$mark" | head -n 1)
  done
  if [ -n "$log" ]; then
    tail -n +1 -f --pid="$night" "$log" | node scripts/demo-format.mjs
  fi
  rm -f "$mark"
  wait "$night"
  exit
fi

minutes=${1:-15}
case "$minutes" in
  '' | *[!0-9]*) echo "minutes must be a whole number" >&2; exit 2 ;;
esac
npm run build
mkdir -p demo
out="demo/night-$(date -u +%Y%m%dT%H%M%SZ)"
script -q -e --log-out "$out.log" --log-timing "$out.timing" -c "bash scripts/demo.sh --recorded $minutes"
echo "Recorded $out.log"
echo "Replay: scriptreplay --log-timing $out.timing --log-out $out.log"
