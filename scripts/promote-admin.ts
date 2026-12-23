/**
 * `npm run admin:promote -- <email>`: makes an existing user an admin (PRD §3). Admin can never be
 * granted through the API, so this is the only way: an operator with database access runs it.
 * The user must log in again afterwards: their current token still carries the old role.
 */
import { loadConfig } from '../src/config/env.js';
import { createDatabase } from '../src/db/client.js';
import { createLogger } from '../src/lib/logger.js';
import { createUsersRepository } from '../src/modules/users/users.repository.js';

const email = process.argv[2];
if (!email) {
  console.error('usage: npm run admin:promote -- <email>');
  process.exit(2);
}
const config = loadConfig();
const db = createDatabase(config, createLogger({ ...config, LOG_LEVEL: 'silent' }));
try {
  const user = await createUsersRepository(db).promoteToAdmin(email);
  if (!user) {
    console.error(`No user with email ${email}. Register first, then promote.`);
    process.exitCode = 1;
  } else {
    console.log(`${user.email} is now an admin. They must log in again to get an admin token.`);
  }
} finally {
  await db.close();
}
