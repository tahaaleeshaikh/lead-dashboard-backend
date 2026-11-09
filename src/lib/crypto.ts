import crypto from 'node:crypto';

/** Show only the last 4 characters of a secret. */
export function maskSecret(secret: string): string {
  if (secret.length <= 4) return '••••';
  return `••••••••${secret.slice(-4)}`;
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
