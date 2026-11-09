import type { NextFunction, Request, Response } from 'express';
import { timingSafeEqualStr } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { CSRF_COOKIE } from './auth.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Double-submit cookie CSRF protection for state-changing routes: the ls_csrf cookie
 * (readable by the app) must be echoed in the x-csrf-token header.
 * Login and register are exempt (no session exists yet) and are rate-limited instead.
 */
export function csrfProtection(exemptPaths: string[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (SAFE_METHODS.has(req.method) || exemptPaths.includes(req.path)) return next();
    const cookie = req.cookies?.[CSRF_COOKIE] as string | undefined;
    const header = req.get('x-csrf-token');
    if (!cookie || !header || !timingSafeEqualStr(cookie, header)) {
      return next(AppError.forbidden('Security check failed. Please refresh the page and try again.'));
    }
    next();
  };
}
