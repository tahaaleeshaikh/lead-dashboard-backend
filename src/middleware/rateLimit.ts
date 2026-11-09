import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';

const passthrough: RequestHandler = (_req, _res, next) => next();

function make(limit: number, minutes: number): RequestHandler {
  if (process.env.NODE_ENV === 'test') return passthrough;
  return rateLimit({
    windowMs: minutes * 60_000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Please wait a moment and try again.' } },
  });
}

/** 10 attempts / 15 min on login and register */
export const authLimiter = make(10, 15);
/** 30 searches / hour (each search can cost money) */
export const searchLimiter = make(30, 60);
/** 60 audit starts / hour */
export const auditLimiter = make(60, 60);
/** 20 key tests / 10 min */
export const keyTestLimiter = make(20, 10);
/** 30 sends / hour */
export const sendLimiter = make(30, 60);
/** General API limiter */
export const apiLimiter = make(600, 15);
