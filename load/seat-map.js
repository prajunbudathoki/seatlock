// NFR-4: seat-map read p95 < 100 ms for a 5,000-seat event, at a fixed request rate.
//   RATE=50 (requests per second), DURATION=60s
import http from 'k6/http';
import { check } from 'k6';
import { BASE, seed, STATS, summarize, warmup, warmupScenario, WARMUP_SECONDS } from './lib.js';

const RATE = Number(__ENV.RATE || 50);
const DURATION = __ENV.DURATION || '60s';

export const options = {
  summaryTrendStats: STATS,
  // The body is 5,000 seats (~1 MB). k6 still downloads it (the time includes transfer) but
  // does not keep it, so the load generator's memory doesn't distort the run.
  discardResponseBodies: true,
  scenarios: {
    warmup: warmupScenario,
    main: {
      executor: 'constant-arrival-rate',
      exec: 'seatMap',
      startTime: `${WARMUP_SECONDS}s`,
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: Math.max(10, RATE),
      maxVUs: RATE * 10,
    },
  },
  thresholds: {
    'http_req_duration{scenario:main}': ['p(95)<100'],
    'http_req_failed{scenario:main}': ['rate==0'],
    'iterations{scenario:main}': ['count>0'],
  },
};

export function setup() {
  // Once, with the body: prove we are measuring the real 5,000-seat map.
  const res = http.get(`${BASE}/v1/events/${seed.eventId}/seats`, { responseType: 'text' });
  const seats = JSON.parse(res.body).seats.length;
  if (seats !== seed.seatIds.length)
    throw new Error(`expected ${seed.seatIds.length} seats, got ${seats}`);
  console.log(`seat map: ${seats} seats, ${(res.body.length / 1024).toFixed(0)} KiB`);
}

export { warmup };

export function seatMap() {
  const res = http.get(`${BASE}/v1/events/${seed.eventId}/seats`, { tags: { name: 'seat-map' } });
  check(res, { 200: (r) => r.status === 200 });
}

export const handleSummary = summarize;
