/**
 * PRD §11 #4: repeated and concurrent checkouts create exactly one order. Plus the races between
 * checkout and the other things that can happen to a hold at the same moment.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { buildTestApp } from '../helpers/app.js';
import { checkout, countOrders, createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import type { TestUser } from '../helpers/users.js';

const RUNS = Number(process.env.RACE_RUNS ?? 20);
const CALLERS = 20;
const db = createTestDatabase({ poolMax: 25 });
const app = buildTestApp(db);
const bearer = { type: 'bearer' } as const;

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

/** Warm the pool so the race isn't hidden by connection set-up (see holds-naive.test.ts). */
const warmPool = () =>
  Promise.all(Array.from({ length: CALLERS }, () => db.pool.query('SELECT 1')));

const tally = (statuses: number[]) =>
  statuses.reduce<Record<number, number>>((t, s) => ({ ...t, [s]: (t[s] ?? 0) + 1 }), {});

describe('concurrent checkout of one hold', () => {
  it(
    `${String(CALLERS)} simultaneous requests with the SAME key: one order (${String(RUNS)} runs)`,
    async () => {
      const { eventId, seatIds, users } = await setupEvent(app, db, RUNS, { floorSeats: RUNS });
      const outcomes: Record<string, number> = {};
      for (const [run, user] of users.entries()) {
        const holdId = await createHold(app, eventId, user, [seatIds[run] as string]);
        const key = randomUUID();
        await warmPool();
        const responses = await Promise.all(
          Array.from({ length: CALLERS }, () => checkout(app, holdId, user, key)),
        );

        const fresh = responses.filter(
          (r) => r.status === 201 && r.headers['idempotent-replayed'] === undefined,
        );
        expect(fresh, `run ${String(run)}`).toHaveLength(1);
        for (const r of responses) {
          const kind =
            r.status === 201
              ? r.headers['idempotent-replayed']
                ? 'replayed'
                : 'created'
              : `${String(r.status)} ${String(r.body.type)}`;
          outcomes[kind] = (outcomes[kind] ?? 0) + 1;
          // A replay is the same response; a 409 tells the client to retry the same key.
          if (r.status === 201) expect(r.body).toEqual(fresh[0]?.body);
          else expect(r.body.type).toBe('/problems/idempotency-key-in-use');
        }
        expect(await countOrders(db, holdId)).toBe(1);
      }
      expect(await findInvariantViolations(db)).toEqual([]);
      console.info(`[checkout-same-key] ${String(RUNS)} runs:`, outcomes);
    },
    20_000 + RUNS * 1_000,
  );

  it(
    `${String(CALLERS)} simultaneous requests with DIFFERENT keys: one order (${String(RUNS)} runs)`,
    async () => {
      const { eventId, seatIds, users } = await setupEvent(app, db, RUNS, { floorSeats: RUNS });
      const outcomes: Record<string, number> = {};
      for (const [run, user] of users.entries()) {
        const holdId = await createHold(app, eventId, user, [seatIds[run] as string]);
        await warmPool();
        const responses = await Promise.all(
          Array.from({ length: CALLERS }, () => checkout(app, holdId, user)),
        );

        const created = responses.filter((r) => r.status === 201);
        expect(created, `run ${String(run)}`).toHaveLength(1);
        const orderId = created[0]?.body.order.id as string;
        for (const r of responses.filter((x) => x.status !== 201)) {
          expect(r.status).toBe(409);
          expect(r.body).toMatchObject({ type: '/problems/hold-already-checked-out', orderId });
        }
        for (const [s, n] of Object.entries(tally(responses.map((r) => r.status)))) {
          outcomes[s] = (outcomes[s] ?? 0) + n;
        }
        expect(await countOrders(db, holdId)).toBe(1);
      }
      expect(await findInvariantViolations(db)).toEqual([]);
      console.info(`[checkout-different-keys] ${String(RUNS)} runs:`, outcomes);
    },
    20_000 + RUNS * 1_000,
  );
});

describe('checkout racing other changes to the same hold', () => {
  it(`checkout vs release: exactly one wins (${String(RUNS)} runs)`, async () => {
    const { eventId, seatIds, users } = await setupEvent(app, db, RUNS, { floorSeats: RUNS });
    const seen = { checkoutWon: 0, releaseWon: 0 };
    for (const [run, user] of users.entries()) {
      const holdId = await createHold(app, eventId, user, [seatIds[run] as string]);
      await warmPool();
      // Release is fewer statements, so given a simultaneous start it always won. Delaying it a
      // little in some runs lets checkout win too, so both orders are exercised.
      const [co, rel] = await Promise.all([
        checkout(app, holdId, user),
        sleep(run % 4).then(() =>
          request(app).delete(`/v1/holds/${holdId}`).auth(user.token, bearer),
        ),
      ]);

      const pair = `${String(co.status)}/${String(rel.status)}`;
      expect(['201/409', '409/204'], `run ${String(run)}`).toContain(pair);
      if (pair === '201/409') seen.checkoutWon += 1;
      else seen.releaseWon += 1;
      expect(await countOrders(db, holdId)).toBe(co.status === 201 ? 1 : 0);
      expect(await findInvariantViolations(db)).toEqual([]);
    }
    console.info(`[checkout-vs-release] ${String(RUNS)} runs:`, seen);
    // Measured: 8/12, 8/12, 9/11. If one side never wins, the test has stopped racing.
    expect(seen.checkoutWon).toBeGreaterThan(0);
    expect(seen.releaseWon).toBeGreaterThan(0);
  });

  it('checkout that STARTED before expiry, while the seat is taken after expiry: 409, not 500', async () => {
    // Deterministic version of the race below. now() is the transaction's START time (ADR-003),
    // so a checkout that began just before expiry still sees its hold as valid, even after a
    // lock wait during which the hold expired and another customer took a seat.
    const { eventId, seatIds, users } = await setupEvent(app, db, 2);
    const [ann, ben] = users as [TestUser, TestUser];
    const seat = seatIds[0] as string;
    const holdId = await createHold(app, eventId, ann, [seat]);
    await db.pool.query(
      `UPDATE holds SET expires_at = now() + interval '300 milliseconds' WHERE id = $1`,
      [holdId],
    );
    await db.pool.query(
      `UPDATE event_seats SET held_until = h.expires_at FROM holds h WHERE h.id = $1 AND event_seats.id = $2`,
      [holdId, seat],
    );

    // A pause point inside Ann's transaction: an old (past-retention) record under her key,
    // row-locked here, makes her transaction wait at its retention DELETE, after it has begun.
    const key = randomUUID();
    await db.pool.query(
      `INSERT INTO idempotency_keys (user_id, key, fingerprint, response_status, response_body, created_at)
       VALUES ($1, $2, 'old', 201, '{}', now() - interval '30 days')`,
      [ann.userId, key],
    );
    const blocker = await db.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM idempotency_keys WHERE key = $1 FOR UPDATE`, [key]);

      const annCheckout = checkout(app, holdId, ann, key).then((r) => r); // starts before expiry
      await sleep(400); // ...the hold expires while Ann waits
      // Ben takes the seat: to him it is effectively available.
      await request(app)
        .post(`/v1/events/${eventId}/holds`)
        .auth(ben.token, bearer)
        .send({ seatIds: [seat] })
        .expect(201);

      await blocker.query('COMMIT'); // Ann continues, with her old now()
      const res = await annCheckout;
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ type: '/problems/hold-not-checkoutable' });
    } finally {
      blocker.release();
    }
    expect(await countOrders(db)).toBe(0);
    expect(await findInvariantViolations(db)).toEqual([]);
  });

  it(`checkout at the instant the hold expires vs another customer taking the seat (${String(RUNS * 2)} runs)`, async () => {
    const { eventId, seatIds, users } = await setupEvent(app, db, RUNS * 4, {
      floorSeats: RUNS * 2,
    });
    const pairs: Record<string, number> = {};
    for (let run = 0; run < RUNS * 2; run++) {
      const ann = users[run * 2] as TestUser;
      const ben = users[run * 2 + 1] as TestUser;
      const seat = seatIds[run] as string;
      const holdId = await createHold(app, eventId, ann, [seat]);
      // Ann's hold expires 40 ms from now. Ann checks out a little before that; Ben tries to
      // take her seat just after. Vary Ann's lead so some runs straddle the expiry instant.
      await db.pool.query(
        `UPDATE holds SET expires_at = now() + interval '40 milliseconds' WHERE id = $1`,
        [holdId],
      );
      await db.pool.query(
        `UPDATE event_seats SET held_until = h.expires_at FROM holds h WHERE h.id = $1 AND event_seats.id = $2`,
        [holdId, seat],
      );
      await warmPool();
      const lead = run % 8;
      const [co, grab] = await Promise.all([
        sleep(40 - lead).then(() => checkout(app, holdId, ann)),
        sleep(41).then(() =>
          request(app)
            .post(`/v1/events/${eventId}/holds`)
            .auth(ben.token, bearer)
            .send({ seatIds: [seat] }),
        ),
      ]);

      const pair = `${String(co.status)}/${String(grab.status)}`;
      pairs[pair] = (pairs[pair] ?? 0) + 1;
      expect(co.status, `run ${String(run)}: checkout ${JSON.stringify(co.body)}`).toBeLessThan(
        500,
      );
      expect(grab.status, `run ${String(run)}`).toBeLessThan(500);
      expect(pair, `run ${String(run)}: both got the seat`).not.toBe('201/201');
      expect(await findInvariantViolations(db)).toEqual([]);
    }
    console.info(`[checkout-at-expiry] ${String(RUNS * 2)} runs (checkout/grab):`, pairs);
    // Measured: checkout won 11, 17, 12, 20 of 40. Both must happen, or we never straddled expiry.
    expect(pairs['201/409']).toBeGreaterThan(0);
    expect(pairs['409/201']).toBeGreaterThan(0);
  }, 60_000);
});
