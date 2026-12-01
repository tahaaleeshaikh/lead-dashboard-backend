import type { Types } from 'mongoose';
import { env } from '../config/env.js';
import { maskSecret } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { KEY_NAMES, Settings, type KeyName } from '../models/settings.js';
import { testKey } from './keyTest.service.js';

/** API keys are read from the server environment only (backend/.env). */
export const KEY_ENV_VARS: Record<KeyName, string> = {
  places: 'GOOGLE_PLACES_API_KEY or SERPER_API_KEY',
  pagespeed: 'PAGESPEED_API_KEY',
  ai: 'OPENAI_API_KEY or ANTHROPIC_API_KEY',
};

/** The brand colour to use. The old default (indigo #4f46e5) became amber; a colour the user chose is kept. */
export function brandColorOf(stored: string | null | undefined): string {
  return !stored || stored.toLowerCase() === '#4f46e5' ? '#f59e0b' : stored;
}

export type PlacesProvider = 'google' | 'serper';

/** Which business search service is used and its key. Google Places wins when its key exists, otherwise Serper.dev. */
export function placesProvider(): { provider: PlacesProvider; key: string } | null {
  const e = env();
  if (e.GOOGLE_PLACES_API_KEY) return { provider: 'google', key: e.GOOGLE_PLACES_API_KEY };
  if (e.SERPER_API_KEY) return { provider: 'serper', key: e.SERPER_API_KEY };
  return null;
}

export type AiProvider = 'openai' | 'anthropic';

/** Which AI service is used and its key. AI_PROVIDER wins; otherwise OpenAI if its key exists, else Claude. */
export function aiProvider(): { provider: AiProvider; key: string } | null {
  const e = env();
  const keys: Record<AiProvider, string | undefined> = { openai: e.OPENAI_API_KEY, anthropic: e.ANTHROPIC_API_KEY };
  const provider: AiProvider = e.AI_PROVIDER ?? (e.OPENAI_API_KEY ? 'openai' : 'anthropic');
  const key = keys[provider];
  return key ? { provider, key } : null;
}

export interface KeyStatus {
  set: boolean;
  /** Only the last 4 characters of the key */
  masked: string | null;
  /** Name of the environment variable that holds it */
  envVar: string;
}

export interface SettingsView {
  agencyName: string;
  logoUrl: string;
  brandColor: string;
  signature: string;
  website: string;
  address: string;
  contactEmail: string;
  contactPhone: string;
  services: string;
  dailyLimit: number;
  autoApprove: boolean;
  monthlyBudget: number;
  keys: Record<KeyName, KeyStatus>;
}

/** The key for server-side use only. Never send the result to the client. */
export function getKey(name: KeyName): string | null {
  const e = env();
  if (name === 'ai') return aiProvider()?.key ?? null;
  if (name === 'places') return placesProvider()?.key ?? null;
  return e.PAGESPEED_API_KEY ?? null;
}

export function requireKey(name: KeyName, label: string): string {
  const key = getKey(name);
  if (!key) {
    throw new AppError(400, 'API_KEY_MISSING', `The ${label} connection is not set up on the server. Please contact your administrator.`);
  }
  return key;
}

async function ensureSettings(userId: Types.ObjectId) {
  return Settings.findOneAndUpdate({ userId }, { $setOnInsert: { userId } }, { upsert: true, returnDocument: 'after' });
}

export async function getSettings(userId: Types.ObjectId): Promise<SettingsView> {
  const s = await ensureSettings(userId);
  const keys = {} as Record<KeyName, KeyStatus>;
  for (const name of KEY_NAMES) {
    const key = getKey(name);
    keys[name] = { set: !!key, masked: key ? maskSecret(key) : null, envVar: KEY_ENV_VARS[name] };
  }
  return {
    agencyName: s.agencyName ?? '',
    logoUrl: s.logoUrl ?? '',
    brandColor: brandColorOf(s.brandColor),
    signature: s.signature ?? '',
    website: s.website ?? '',
    address: s.address ?? '',
    contactEmail: s.contactEmail ?? '',
    contactPhone: s.contactPhone ?? '',
    services: s.services ?? '',
    dailyLimit: s.dailyLimit ?? 20,
    autoApprove: s.autoApprove ?? false,
    monthlyBudget: s.monthlyBudget ?? 0,
    keys,
  };
}

export type ProfileUpdate = Partial<
  Pick<SettingsView, 'agencyName' | 'logoUrl' | 'brandColor' | 'signature' | 'website' | 'address' | 'contactEmail' | 'contactPhone' | 'services' | 'dailyLimit' | 'autoApprove' | 'monthlyBudget'>
>;

export async function updateSettings(userId: Types.ObjectId, update: ProfileUpdate): Promise<SettingsView> {
  await Settings.updateOne({ userId }, { $set: update }, { upsert: true });
  return getSettings(userId);
}

/** Makes one real, cheap call with the key from the server environment. */
export async function testServerKey(name: KeyName): Promise<string> {
  const key = getKey(name);
  if (!key) throw new AppError(400, 'API_KEY_MISSING', `${KEY_ENV_VARS[name]} is not set in backend/.env.`);
  return testKey(name, key);
}
