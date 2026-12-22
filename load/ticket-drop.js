// NFR-3: hold creation p95 < 200 ms in a "ticket drop": a crowd arriving at once for one event.
//   PEAK=100 (new customers per second at peak), HOLD_SECONDS=40
//
// Each iteration is one new customer (their own token). They want 1-4 seats together, mostly
// near the front (the position is drawn from u^3, so low positions are much likelier), and try
// up to 3 times if someone beat them to it. That is real contention: many customers lock the
// same rows at the same moment, which is exactly what row locks (ADR-002) must survive.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import {
  BASE,
  json,
  seed,
  STATS,
  summarize,
  warmup,
  warmupScenario,
  WARMUP_SECONDS,
} from './lib.js';

const PEAK = Number(__ENV.PEAK || 100);
const HOLD_SECONDS = Number(__ENV.HOLD_SECONDS || 40);

const won = new Counter('holds_won');
const conflicts = new Counter('holds_conflict');
const lockTimeouts = new Counter('holds_lock_timeout');
const gaveUp = new Counter('customers_gave_up');
const unexpected = new Counter('unexpected_responses');

export const options = {
  summaryTrendStats: STATS,
  scenarios: {
    warmup: warmupScenario,
    main: {
      executor: 'ramping-arrival-rate',
      exec: 'customer',
      startTime: `${WARMUP_SECONDS}s`,
      startRate: 0,
      timeUnit: '1s',
      stages: [
        { target: PEAK, duration: '10s' }, // the drop opens
        { target: PEAK, duration: `${HOLD_SECONDS}s` },
        { target: 0, duration: '5s' },
      ],
      preAllocatedVUs: PEAK * 2,
      maxVUs: PEAK * 10,
    },
  },
  thresholds: {
    'http_req_duration{scenario:main,name:hold}': ['p(95)<200'],
    'unexpected_responses{scenario:main}': ['count==0'],
    'holds_won{scenario:main}': ['count>0'],
    'holds_conflict{scenario:main}': ['count>=0'],
    'holds_lock_timeout{scenario:main}': ['count>=0'],
    'customers_gave_up{scenario:main}': ['count>=0'],
  },
};

// 409 (seat taken) is a correct answer under contention, not a failed request.
http.setResponseCallback(http.expectedStatuses(201, 409));

export { warmup };

export function customer() {
  const token = seed.customers[exec.scenario.iterationInTest];
  if (!token) throw new Error('not enough seeded customers: raise LOAD_CUSTOMERS');
  const seats = seed.seatIds;
  const want = 1 + Math.floor(Math.random() * 4);

  for (let attempt = 0; attempt < 3; attempt++) {
    const start = Math.min(seats.length - want, Math.floor(seats.length * Math.random() ** 3));
    const res = http.post(
      `${BASE}/v1/events/${seed.eventId}/holds`,
      JSON.stringify({ seatIds: seats.slice(start, start + want) }),
      { ...json(token), tags: { name: 'hold' } },
    );
    const type = res.status === 201 ? '' : (res.json('type') ?? '');
    if (res.status === 201) {
      won.add(1);
      check(res, { 'held all seats': (r) => r.json('hold.seats').length === want });
      return;
    }
    if (res.status === 409 && type === '/problems/seats-unavailable') {
      conflicts.add(1);
      continue; // someone beat us: try other seats
    }
    if (res.status === 503 && type === '/problems/lock-timeout') {
      lockTimeouts.add(1);
      return;
    }
    unexpected.add(1, { status: String(res.status) });
    console.warn(`unexpected ${res.status}: ${res.body}`);
    return;
  }
  gaveUp.add(1);
}

export const handleSummary = summarize;
