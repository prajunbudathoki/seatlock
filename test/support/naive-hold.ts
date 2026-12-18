/**
 * ⚠️  DELIBERATELY BROKEN: lives in test/, never in src/.
 *
 * The "obvious" way to reserve seats: read them, check they are free, then write. It even runs
 * inside a transaction. It is still wrong, and test/integration/holds-naive.test.ts proves it.
 *
 * Under READ COMMITTED (Postgres's default), a plain SELECT takes no lock and sees only data
 * committed before it started. Fifty transactions can all read "available" before any of them
 * writes, and then all fifty write. The transaction makes each request atomic on its own; it
 * does nothing to stop the requests interleaving with each other.
 */
import type { Database } from '../../src/db/client.js';

export interface NaiveHoldResult {
  ok: boolean;
  holdId?: string;
}

export async function naiveCreateHold(
  db: Database,
  { userId, eventId, seatIds }: { userId: string; eventId: string; seatIds: string[] },
): Promise<NaiveHoldResult> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // 1. CHECK: are all the seats effectively available? (no FOR UPDATE: no lock)
    const { rows } = await client.query<{ available: boolean }>(
      `SELECT (status = 'available' OR (status = 'held' AND held_until <= now())) AS available
         FROM event_seats
        WHERE event_id = $1 AND id = ANY($2::uuid[])`,
      [eventId, seatIds],
    );
    if (rows.length !== seatIds.length || rows.some((r) => !r.available)) {
      await client.query('ROLLBACK');
      return { ok: false };
    }

    // The gap between check and act. In production it is microseconds to milliseconds (network,
    // GC pauses, a busy CPU); here it is 50 ms so the race shows up on every run instead of
    // occasionally. A wider window does not create the bug, it only makes it reproducible.
    //
    // Measured 2026-12-16 with this sleep REMOVED and the pool pre-warmed (all 20 connections
    // open before the race): 7, 11, 13, 20, 20 and 20 of 20 requests "won" the same seat. With a
    // cold pool the staggered connection set-up hid the race (1 winner). The sleep stays so CI
    // never depends on timing luck.
    await client.query('SELECT pg_sleep(0.05)');

    // 2. ACT: claim the seats.
    const hold = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO holds (user_id, event_id, expires_at)
       VALUES ($1, $2, now() + interval '10 minutes') RETURNING id, expires_at`,
      [userId, eventId],
    );
    const holdId = hold.rows[0]?.id;
    await client.query(
      `INSERT INTO hold_seats (hold_id, event_seat_id, event_id)
       SELECT $1, unnest($2::uuid[]), $3`,
      [holdId, seatIds, eventId],
    );
    await client.query(
      // held_until copied in SQL (as the real code does): this demo shows ONE bug, check-then-act.
      `UPDATE event_seats SET status = 'held', hold_id = $1,
              held_until = (SELECT expires_at FROM holds WHERE id = $1)
        WHERE event_id = $2 AND id = ANY($3::uuid[])`,
      [holdId, eventId, seatIds],
    );

    await client.query('COMMIT');
    return { ok: true, ...(holdId ? { holdId } : {}) };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
