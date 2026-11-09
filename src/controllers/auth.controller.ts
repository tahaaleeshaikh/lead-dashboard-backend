import type { CookieOptions, Request, Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { randomToken } from '../lib/crypto.js';
import { created, ok } from '../lib/respond.js';
import { AUTH_COOKIE, CSRF_COOKIE, signToken } from '../middleware/auth.js';
import { body } from '../middleware/validate.js';
import * as auth from '../services/auth.service.js';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const baseCookie = (): CookieOptions => ({
  sameSite: env().COOKIE_SAMESITE,
  // SameSite=None is only accepted by browsers together with Secure
  secure: env().COOKIE_SECURE || env().COOKIE_SAMESITE === 'none',
  path: '/',
  maxAge: WEEK_MS,
});

/**
 * Starts a session and returns the CSRF token. The token is also returned in the response body
 * because a frontend hosted on another domain cannot read this API's cookies.
 */
function startSession(res: Response, userId: string): string {
  res.cookie(AUTH_COOKIE, signToken(userId), { ...baseCookie(), httpOnly: true });
  const csrf = randomToken(24);
  res.cookie(CSRF_COOKIE, csrf, { ...baseCookie(), httpOnly: false });
  return csrf;
}

const registerSchema = z
  .object({
    name: z.string().trim().min(1, 'Enter your name').max(80),
    email: z.email('Enter a valid email address').max(200),
    password: z.string().min(8, 'Use at least 8 characters').max(128),
  })
  .strict();

const loginSchema = z
  .object({
    email: z.email('Enter a valid email address'),
    password: z.string().min(1, 'Enter your password').max(128),
  })
  .strict();

export async function register(req: Request, res: Response) {
  const input = body(req, registerSchema);
  const user = await auth.register(input);
  created(res, { ...user, csrfToken: startSession(res, user.id) });
}

export async function login(req: Request, res: Response) {
  const user = await auth.login(body(req, loginSchema));
  ok(res, { ...user, csrfToken: startSession(res, user.id) });
}

export function logout(_req: Request, res: Response) {
  const { maxAge: _maxAge, ...clear } = baseCookie();
  res.clearCookie(AUTH_COOKIE, clear);
  res.clearCookie(CSRF_COOKIE, clear);
  ok(res, { loggedOut: true });
}

export async function me(req: Request, res: Response) {
  const user = await auth.getUser(req.userId!);
  // Always hand the app a CSRF token (it is lost on reload and may have expired)
  let csrfToken = req.cookies?.[CSRF_COOKIE] as string | undefined;
  if (!csrfToken) {
    csrfToken = randomToken(24);
    res.cookie(CSRF_COOKIE, csrfToken, { ...baseCookie(), httpOnly: false });
  }
  ok(res, { ...user, csrfToken });
}

export async function registrationOpen(_req: Request, res: Response) {
  ok(res, { open: await auth.isRegistrationOpen() });
}
