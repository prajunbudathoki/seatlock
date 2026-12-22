// Shared by the k6 scenarios. Runs inside k6 (not Node): see docs/performance/README.md.
import http from 'k6/http';

export const BASE = __ENV.BASE_URL || 'http://localhost:3000';
/** Written by `npm run load:seed`: { eventId, seatIds (layout order, front first), customers }. */
export const seed = JSON.parse(open('./.data/seed.json'));

export const json = (token) => ({
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
});

/**
 * Warm-up before the measured scenario: seat-map and event reads only (they claim nothing), so
 * the server's JIT, connection pool and Postgres caches are warm when measurement starts.
 * Measured numbers come from sub-metrics tagged {scenario:main}; warm-up requests are excluded.
 */
export const WARMUP_SECONDS = Number(__ENV.WARMUP_SECONDS || 15);
export const warmupScenario = {
  executor: 'constant-arrival-rate',
  exec: 'warmup',
  rate: 10,
  timeUnit: '1s',
  duration: `${WARMUP_SECONDS}s`,
  preAllocatedVUs: 10,
  maxVUs: 50,
};
export function warmup() {
  http.get(`${BASE}/v1/events/${seed.eventId}/seats`, { tags: { name: 'warmup' } });
}

/**
 * Coordinated omission, in one line: a fixed number of looping users waits for each slow response
 * before sending the next request, so a slow server quietly receives LESS load and the tail looks
 * better than it is. Arrival-rate executors start iterations on a clock instead, whatever the
 * server is doing. If k6 runs out of VUs it drops iterations and counts them in
 * `dropped_iterations`: that number is reported, because it means the target rate was not met.
 */
export const STATS = ['min', 'med', 'p(95)', 'p(99)', 'max', 'count'];

const fmt = (v) => (v === undefined ? '-' : v >= 100 ? v.toFixed(0) : v.toFixed(1));

/** Writes the raw k6 summary to /results/<RUN_LABEL>.json and prints a short table. */
export function summarize(data) {
  const label = __ENV.RUN_LABEL || 'unlabelled';
  const lines = [`\n== ${label} ==`];
  for (const [name, m] of Object.entries(data.metrics)) {
    if (!name.includes('scenario:main') && !['dropped_iterations', 'iterations'].includes(name)) {
      continue;
    }
    const v = m.values;
    if (m.type === 'trend') {
      lines.push(
        `${name.padEnd(64)} n=${String(v.count).padStart(6)}  med ${fmt(v.med).padStart(6)}  p95 ${fmt(v['p(95)']).padStart(6)}  p99 ${fmt(v['p(99)']).padStart(6)}  max ${fmt(v.max).padStart(6)} ms`,
      );
    } else if (m.type === 'counter') {
      lines.push(`${name.padEnd(64)} ${String(v.count).padStart(8)}  (${fmt(v.rate)}/s)`);
    } else if (m.type === 'rate') {
      lines.push(`${name.padEnd(64)} ${(v.rate * 100).toFixed(2)}%`);
    }
  }
  for (const [name, m] of Object.entries(data.metrics)) {
    for (const [expr, t] of Object.entries(m.thresholds || {})) {
      lines.push(`threshold ${name} ${expr}: ${t.ok ? 'PASS' : 'FAIL'}`);
    }
  }
  const outputs = { stdout: `${lines.join('\n')}\n` };
  if (__ENV.RUN_LABEL) outputs[`/results/${label}.json`] = JSON.stringify(data, null, 2);
  return outputs;
}
