#!/usr/bin/env bash
# One measured load-test run against the Docker Compose stack:
#   seed (wipes seatlock_load) → k6 scenario → invariants + pg_stat_statements.
#
#   load/run.sh <scenario> <label> [extra k6 args, e.g. -e RATE=100]
#   load/run.sh seat-map baseline-seat-map-50 -e RATE=50
#
# Prerequisite: the stack running on the load database:
#   SEATLOCK_DB=seatlock_load RATE_LIMITS_ENABLED=false docker compose up -d --build api
# (rate limits off: every k6 user comes from the same IP, ADR-016)
# Raw results land in docs/performance/results/<label>.json and <label>-db.json.
set -euo pipefail
cd "$(dirname "$0")/.."

scenario=$1
label=$2
shift 2
export SEATLOCK_DB=seatlock_load

npx tsx load/seed.ts
# Other programs competing for the CPU distort the numbers (a busy browser once made a run look
# like a 20x regression). Record the load average so a noisy run shows up in the results.
LOAD_AVG_BEFORE=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || uptime)
export LOAD_AVG_BEFORE
echo "load average before the run: $LOAD_AVG_BEFORE"
status=0
docker compose --profile load run --rm --no-deps \
  --user "$(id -u):$(id -g)" \
  -v "$PWD/docs/performance/results:/results" \
  -e RUN_LABEL="$label" \
  k6 run --quiet "$@" "/load/$scenario.js" || status=$?
# k6 exits 99 when a threshold fails: that is a result to report, not a reason to skip the checks.
npx tsx load/after-run.ts "$label"
exit $status
