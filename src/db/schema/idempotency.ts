import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './users.js';

/**
 * PRD §8, ADR-012. A completed request, remembered so a retry with the same Idempotency-Key gets
 * the same answer instead of running again.
 *
 * Rows are written in the SAME transaction as the work they describe, so a row exists if and only
 * if that work committed. There is no 'in_progress' row: "in progress" is a transaction-scoped
 * advisory lock (see modules/idempotency).
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    key: uuid('key').notNull(),
    /** sha256 of method + path + validated body: same key with a different request is a 422. */
    fingerprint: text('fingerprint').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').notNull(),
    responseHeaders: jsonb('response_headers')
      .$type<Record<string, string>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Keys are scoped per user: two users choosing the same UUID never interfere.
    primaryKey({ columns: [t.userId, t.key] }),
    // Retention purge (24 h) without scanning the whole table.
    index('idempotency_keys_created_at_idx').on(t.createdAt),
  ],
);
