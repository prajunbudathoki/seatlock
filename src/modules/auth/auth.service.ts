import { AppError } from '../../http/errors.js';
import { EmailTakenError, type User, type UsersRepository } from '../users/users.repository.js';
import type { LoginBody, RegisterBody } from './auth.schemas.js';
import { hashPassword, verifyAgainstDummy, verifyPassword } from './password.js';
import type { IssuedToken, TokenService } from './tokens.js';

export function createAuthService(deps: { users: UsersRepository; tokens: TokenService }) {
  const { users, tokens } = deps;

  return {
    async register({ email, password, role }: RegisterBody): Promise<User> {
      const passwordHash = await hashPassword(password);
      try {
        return await users.create({ email, passwordHash, role });
      } catch (err) {
        if (err instanceof EmailTakenError) {
          throw new AppError(409, 'Email already registered', {
            type: '/problems/email-taken',
            cause: err,
          });
        }
        throw err;
      }
    },

    async login({ email, password }: LoginBody): Promise<IssuedToken> {
      const user = await users.findCredentialsByEmail(email);

      // Same work and the same answer whether the email is unknown or the password is wrong,
      // so the response does not reveal which emails have accounts.
      const valid = user
        ? await verifyPassword(user.passwordHash, password)
        : await verifyAgainstDummy(password);

      if (!user || !valid) {
        throw new AppError(401, 'Invalid email or password', {
          type: '/problems/invalid-credentials',
        });
      }
      return tokens.issue({ userId: user.id, role: user.role });
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
