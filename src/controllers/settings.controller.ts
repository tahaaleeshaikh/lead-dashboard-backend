import type { Request, Response } from 'express';
import { z } from 'zod';
import { ok } from '../lib/respond.js';
import { uid } from '../middleware/auth.js';
import { body } from '../middleware/validate.js';
import { KEY_NAMES } from '../models/settings.js';
import * as settings from '../services/settings.service.js';
import { monthSpend } from '../services/usage.service.js';
import { aiAvailable } from '../services/analysis.service.js';
import { emailConfigured } from '../services/email.service.js';

const httpUrlOrEmpty = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === '' || /^https?:\/\/.+\..+/i.test(v), 'Enter a full address starting with http:// or https://');

const profileSchema = z
  .object({
    agencyName: z.string().trim().max(120),
    logoUrl: httpUrlOrEmpty,
    brandColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #f59e0b'),
    signature: z.string().max(2000),
    website: httpUrlOrEmpty,
    address: z.string().trim().max(300),
    contactEmail: z.union([z.email('Enter a valid email address'), z.literal('')]),
    contactPhone: z.string().trim().max(40),
    services: z.string().max(1500),
    dailyLimit: z.coerce.number().int().min(0).max(1000),
    autoApprove: z.boolean(),
    monthlyBudget: z.coerce.number().min(0).max(100000),
  })
  .partial()
  .strict();

const testSchema = z.object({ name: z.enum(KEY_NAMES) }).strict();

async function view(req: Request) {
  const userId = uid(req);
  return {
    ...(await settings.getSettings(userId)),
    monthSpendUsd: Number((await monthSpend(userId)).toFixed(4)),
    // What this server can do (never the keys themselves)
    capabilities: { ai: aiAvailable(), email: emailConfigured() },
  };
}

export async function get(req: Request, res: Response) {
  ok(res, await view(req));
}

export async function update(req: Request, res: Response) {
  await settings.updateSettings(uid(req), body(req, profileSchema));
  ok(res, await view(req));
}

export async function testKey(req: Request, res: Response) {
  const { name } = body(req, testSchema);
  ok(res, { ok: true, message: await settings.testServerKey(name) });
}
