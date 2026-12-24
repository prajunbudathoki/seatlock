import { sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import type { UserRole } from '../../db/schema/index.js';

/** Demo accounts live under a reserved domain (`.invalid`, RFC 2606): they can never be real. */
export const DEMO_EMAIL_DOMAIN = 'demo.seatlock.invalid';

export function createDemoRepository(db: Database) {
  return {
    /**
     * Inserts `count` demo accounts in one statement and returns their ids. The password hash is
     * a real argon2 hash of a secret nobody knows, so these accounts cannot log in.
     */
    async createAccounts(role: UserRole, count: number, passwordHash: string): Promise<string[]> {
      const { rows } = await db.pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role)
         SELECT 'demo-' || gen_random_uuid() || '@' || $3, $2, $4::user_role
           FROM generate_series(1, $1)
         RETURNING id`,
        [count, passwordHash, DEMO_EMAIL_DOMAIN, role],
      );
      return rows.map((r) => r.id);
    },

    /** True only for events the demo created: the demo must never touch a real event's seats. */
    async isDemoEvent(eventId: string): Promise<boolean> {
      const { rows } = await db.orm.execute<{ ok: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM events e JOIN users u ON u.id = e.organizer_id
           WHERE e.id = ${eventId} AND u.email LIKE ${`%@${DEMO_EMAIL_DOMAIN}`}
        ) AS ok`);
      return rows[0]?.ok === true;
    },
  };
}

export type DemoRepository = ReturnType<typeof createDemoRepository>;
