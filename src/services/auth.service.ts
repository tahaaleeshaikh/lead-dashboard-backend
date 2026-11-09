import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { Settings } from '../models/settings.js';
import { User } from '../models/user.js';

const BCRYPT_COST = 12;
// Compared against when the email is unknown so login timing does not reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', BCRYPT_COST);

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: string;
}

export function toPublicUser(u: { _id: unknown; email: string; name: string; role?: string | null }): PublicUser {
  return { id: String(u._id), email: u.email, name: u.name, role: u.role ?? 'owner' };
}

export async function register(input: { email: string; password: string; name: string }): Promise<PublicUser> {
  const existingCount = await User.estimatedDocumentCount();
  // The very first account (the Owner) is always allowed; others need ALLOW_REGISTRATION=true.
  if (existingCount > 0 && !env().ALLOW_REGISTRATION) {
    throw AppError.forbidden('Registration is closed. Ask the account owner for access.');
  }
  const email = input.email.toLowerCase();
  if (await User.exists({ email })) throw AppError.conflict('An account with this email already exists.');
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);
  const user = await User.create({ email, passwordHash, name: input.name, role: existingCount === 0 ? 'owner' : 'member' });
  await Settings.create({ userId: user._id, agencyName: input.name });
  return toPublicUser(user);
}

export async function isRegistrationOpen(): Promise<boolean> {
  return (await User.estimatedDocumentCount()) === 0 || env().ALLOW_REGISTRATION;
}

export async function login(input: { email: string; password: string }): Promise<PublicUser> {
  const user = await User.findOne({ email: input.email.toLowerCase() });
  const valid = await bcrypt.compare(input.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !valid) throw new AppError(401, 'UNAUTHORIZED', 'Incorrect email or password.');
  return toPublicUser(user);
}

export async function getUser(userId: string): Promise<PublicUser> {
  const user = await User.findById(userId);
  if (!user) throw AppError.unauthorized();
  return toPublicUser(user);
}
