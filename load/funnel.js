// The whole purchase under load: hold → checkout (sim_ok) → poll the order until it is final.
//   RATE=10 (new customers per second), DURATION=60s
//
// Exercises idempotent checkout, the payment submission after commit, webhook delivery and
// FR-18 confirmation together. `time_to_confirm` is from the checkout response to the first poll
// that sees the order confirmed: it includes the simulated gateway's dispatcher interval (500 ms)
// and the polling interval (250 ms), so read it as an upper bound, not a precise latency.
import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';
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

const RATE = Number(__ENV.RATE || 10);
const DURATION = __ENV.DURATION || '60s';

const timeToConfirm = new Trend('time_to_confirm', true);
const confirmed = new Counter('orders_confirmed');
const notConfirmed = new Counter('orders_not_confirmed');
const noSeats = new Counter('customers_without_seats');
const unexpected = new Counter('unexpected_responses');

export const options = {
  summaryTrendStats: STATS,
  scenarios: {
    warmup: warmupScenario,
    main: {
      executor: 'constant-arrival-rate',
      exec: 'customer',
      startTime: `${WARMUP_SECONDS}s`,
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: RATE * 4,
      maxVUs: RATE * 20,
    },
  },
  thresholds: {
    'http_req_duration{scenario:main,name:hold}': ['p(95)<200'],
    'http_req_duration{scenario:main,name:checkout}': ['p(95)>=0'],
    'http_req_duration{scenario:main,name:order}': ['p(95)>=0'],
    'time_to_confirm{scenario:main}': ['p(95)>=0'],
    'orders_confirmed{scenario:main}': ['count>0'],
    'orders_not_confirmed{scenario:main}': ['count==0'],
    'customers_without_seats{scenario:main}': ['count>=0'],
    'unexpected_responses{scenario:main}': ['count==0'],
  },
};

http.setResponseCallback(http.expectedStatuses(200, 201, 409));

export { warmup };

export function customer() {
  const token = seed.customers[exec.scenario.iterationInTest];
  if (!token) throw new Error('not enough seeded customers: raise LOAD_CUSTOMERS');
  const seats = seed.seatIds;
  const want = 1 + Math.floor(Math.random() * 2);

  // Spread out (uniform), unlike the ticket drop: this scenario measures the pipeline, not contention.
  let holdId;
  for (let attempt = 0; attempt < 3 && !holdId; attempt++) {
    const start = Math.floor(Math.random() * (seats.length - want));
    const res = http.post(
      `${BASE}/v1/events/${seed.eventId}/holds`,
      JSON.stringify({ seatIds: seats.slice(start, start + want) }),
      { ...json(token), tags: { name: 'hold' } },
    );
    if (res.status === 201) holdId = res.json('hold.id');
    else if (res.status !== 409) return void unexpected.add(1, { step: 'hold' });
  }
  if (!holdId) return void noSeats.add(1);

  const params = json(token);
  params.headers['Idempotency-Key'] = crypto.randomUUID();
  const res = http.post(
    `${BASE}/v1/holds/${holdId}/checkout`,
    JSON.stringify({ paymentToken: 'sim_ok' }),
    { ...params, tags: { name: 'checkout' } },
  );
  if (!check(res, { 'checkout 201': (r) => r.status === 201 })) {
    return void unexpected.add(1, { step: 'checkout' });
  }
  const orderId = res.json('order.id');
  const started = Date.now();

  for (let i = 0; i < 80; i++) {
    sleep(0.25);
    const order = http.get(`${BASE}/v1/orders/${orderId}`, {
      ...json(token),
      tags: { name: 'order' },
    });
    const status = order.json('order.status');
    if (status === 'confirmed') {
      timeToConfirm.add(Date.now() - started);
      confirmed.add(1);
      return;
    }
    if (status !== 'pending_payment') break;
  }
  notConfirmed.add(1);
}

export const handleSummary = summarize;
