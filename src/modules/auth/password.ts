import argon2 from 'argon2';

/**
 * Password hashing with argon2id (ADR-007), using the library's defaults
 * (64 MiB memory, 3 iterations). Argon2 is deliberately slow and memory-hungry so that a stolen
 * table of hashes is expensive to brute-force. The cost is real for us too: each hash takes
 * tens of milliseconds and 64 MiB, which matters for login throughput (measured in Phase 8).
 *
 * The salt is random per hash and stored inside the hash string itself
 * ("$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>"), so there is no separate salt column.
 */
export function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, { type: argon2.argon2id });
}

export function verifyPassword(hash: string, plain: string): Promise<boolean> {
  return argon2.verify(hash, plain);
}

let dummyHash: Promise<string> | undefined;

/**
 * Burns the same CPU time as a real verification and always fails.
 *
 * Used at login when the email does not exist. Without it, "unknown email" would answer in
 * about 1 ms and "wrong password" in about 50 ms, and an attacker could use the difference to
 * find out which emails have accounts.
 */
export async function verifyAgainstDummy(plain: string): Promise<false> {
  dummyHash ??= hashPassword('dummy password that never matches a real account');
  await verifyPassword(await dummyHash, plain);
  return false;
}
