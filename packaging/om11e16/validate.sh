#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
logs=$(realpath -m "${1:-build/om16-tests}")
mkdir -p "$logs"
npm run check:runtime > "$logs/pins.log" 2>&1
npm run lint > "$logs/lint.log" 2>&1
npm run build > "$logs/build.log" 2>&1
npm run desktop:server > "$logs/desktop.log" 2>&1
node scripts/smoke-server.mjs > "$logs/smoke.log" 2>&1
node scripts/package-desktop.mjs --dry-run > "$logs/package.log" 2>&1
npm run test:core > "$logs/core.log" 2>&1 & c=$!
node --experimental-strip-types --test tests-lab/10a-r{2,3,4,5,5b}/*.test.ts tests-lab/om06d/scene-ack.test.mjs > "$logs/lab.log" 2>&1 & l=$!
rc=0
wait "$c" || rc=1
wait "$l" || rc=1
tail -n 7 "$logs/core.log" "$logs/lab.log"
exit "$rc"
