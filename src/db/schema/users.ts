import { sql } from 'drizzle-orm';
import { check, pgEnum, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export const userRole = pgEnum('user_role', ['customer', 'organizer', 'admin']);
export type UserRole = (typeof userRole.enumValues)[number];

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Always stored trimmed and lower-cased (enforced by the check constraint below). */
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: userRole('role').notNull().default('customer'),
    // Timestamps come from the database clock (ADR-003), never from Node.
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [
    // The database, not application code, guarantees one account per email. Under concurrent
    // sign-ups a "check, then insert" in code would let duplicates through.
    unique('users_email_unique').on(t.email),
    // Defense in depth: even if some code path forgets to normalise, mixed-case duplicates
    // ("Ann@x.com" vs "ann@x.com") cannot be stored.
    check('users_email_normalized', sql`${t.email} = lower(btrim(${t.email}))`),
  ],
);

export type UserRow = typeof users.$inferSelect;
