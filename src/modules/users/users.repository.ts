import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { isUniqueViolation } from '../../db/errors.js';
import { users, type UserRole, type UserRow } from '../../db/schema/index.js';

/** A user as the rest of the app sees it: never includes the password hash. */
export interface User {
  id: string;
  email: string;
  role: UserRole;
  createdAt: Date;
}

export class EmailTakenError extends Error {
  override name = 'EmailTakenError';
}

const publicColumns = {
  id: users.id,
  email: users.email,
  role: users.role,
  createdAt: users.createdAt,
};

export function createUsersRepository(db: Database) {
  return {
    /**
     * Inserts the user. There is deliberately no "does this email exist?" query first: two
     * concurrent sign-ups could both see "no" and both insert. Instead the unique constraint
     * decides, atomically, and we translate its violation into a domain error.
     */
    async create(input: { email: string; passwordHash: string; role: UserRole }): Promise<User> {
      try {
        const [user] = await db.orm.insert(users).values(input).returning(publicColumns);
        if (!user) throw new Error('INSERT ... RETURNING returned no row');
        return user;
      } catch (err) {
        if (isUniqueViolation(err, 'users_email_unique')) {
          throw new EmailTakenError('email already registered', { cause: err });
        }
        throw err;
      }
    },

    /** Includes the password hash: only for verifying credentials at login. */
    async findCredentialsByEmail(email: string): Promise<UserRow | undefined> {
      const [row] = await db.orm.select().from(users).where(eq(users.email, email)).limit(1);
      return row;
    },

    async findById(id: string): Promise<User | undefined> {
      const [user] = await db.orm
        .select(publicColumns)
        .from(users)
        .where(eq(users.id, id))
        .limit(1);
      return user;
    },
  };
}

export type UsersRepository = ReturnType<typeof createUsersRepository>;
