import type { RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from '../errors';
import type { UserRepository } from '../repositories/userRepository';

/**
 * PLACEHOLDER authentication: the caller says who they are in an X-User-Id
 * header (a users.id). Real login is out of scope for the capstone; this only
 * gives every request a userId so multi-user isolation can be built and tested.
 *
 * Missing, malformed or unknown -> 401. Sets res.locals.userId.
 */
export function authenticateUser(users: UserRepository): RequestHandler {
  return async (req, res, next) => {
    try {
      const header = req.get('x-user-id');
      if (!header || !z.uuid().safeParse(header).success || !(await users.exists(header))) {
        throw new AppError(401, 'unauthenticated', 'X-User-Id header must name an existing user');
      }
      res.locals.userId = header;
      next();
    } catch (err) {
      next(err);
    }
  };
}
