import fs from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env.js';
import { AppError } from './errors.js';

/** Absolute path for a storage-relative file. Rejects anything that escapes the storage folder. */
export function resolveStoragePath(relative: string): string {
  const root = env().STORAGE_PATH;
  const full = path.resolve(root, relative);
  if (full !== root && !full.startsWith(root + path.sep)) throw AppError.forbidden();
  return full;
}

export async function writeStorageFile(relative: string, data: Buffer): Promise<void> {
  const full = resolveStoragePath(relative);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, data);
}

export async function removeStoragePath(relative: string): Promise<void> {
  await fs.rm(resolveStoragePath(relative), { recursive: true, force: true });
}
