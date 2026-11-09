import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';

export const AUTH_COOKIE = 'ls_token';
export const CSRF_COOKIE = 'ls_csrf';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

export function signToken(userId: string): string {
  return jwt.sign({ sub: userId }, env().JWT_SECRET, { expiresIn: '7d' });
}

export function verifyToken(token: string): string | null {
  try {
    const payload = jwt.verify(token, env().JWT_SECRET);
    if (typeof payload === 'object' && typeof payload.sub === 'string') return payload.sub;
    return null;
  } catch {
    return null;
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = req.cookies?.[AUTH_COOKIE] as string | undefined;
  const userId = token ? verifyToken(token) : null;
  if (!userId) return next(AppError.unauthorized());
  req.userId = userId;
  next();
}

/** Returns the authenticated user's id as an ObjectId. Use in every query (ownership scoping). */
export function uid(req: Request): Types.ObjectId {
  if (!req.userId) throw AppError.unauthorized();
  return new Types.ObjectId(req.userId);
}
