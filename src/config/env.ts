import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

/** Empty or whitespace-only values count as "not set". */
const optionalKey = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  CLIENT_ORIGIN: z.string().url().default('http://localhost:5173'),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  /** Third-party API keys live ONLY here (server environment), never in the browser or the database. */
  GOOGLE_PLACES_API_KEY: optionalKey,
  /** Serper.dev key. Used for the Lead Finder when GOOGLE_PLACES_API_KEY is not set. */
  SERPER_API_KEY: optionalKey,
  PAGESPEED_API_KEY: optionalKey,
  OPENAI_API_KEY: optionalKey,
  ANTHROPIC_API_KEY: optionalKey,
  ALLOW_REGISTRATION: bool,
  COOKIE_SECURE: bool,
  /** lax: frontend and API share a site (default). none: frontend is on a different domain (requires COOKIE_SECURE=true and HTTPS). */
  COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  AUDIT_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(5),
  STORAGE_DIR: z.string().default('storage'),
  AUDIT_USER_AGENT: z.string().default('LeadScopeAuditBot/1.0 (website audit tool)'),
  PLACES_COST_PER_REQUEST: z.coerce.number().min(0).default(0.035),

  // ---- AI. Works with OpenAI or Claude. Model names are configuration, never hard-coded in the code. ----
  /** Leave empty to pick automatically: OpenAI when OPENAI_API_KEY is set, otherwise Claude. */
  AI_PROVIDER: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.enum(['openai', 'anthropic']).optional()),
  OPENAI_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  /** Cheaper model: per-issue explanations, report summary, lead score reason */
  OPENAI_MODEL_FAST: z.string().min(1).default('gpt-4o-mini'),
  /** Stronger model: emails and proposals */
  OPENAI_MODEL_STRONG: z.string().min(1).default('gpt-4o'),
  ANTHROPIC_BASE_URL: z.string().url().default('https://api.anthropic.com'),
  ANTHROPIC_MODEL_FAST: z.string().min(1).default('claude-haiku-5-5'),
  ANTHROPIC_MODEL_STRONG: z.string().min(1).default('claude-sonnet-5-5'),
  /** USD per million tokens, used only for the cost estimate in the usage log. Defaults match the chosen provider's default models. */
  AI_FAST_PRICE_IN: z.coerce.number().min(0).optional(),
  AI_FAST_PRICE_OUT: z.coerce.number().min(0).optional(),
  AI_STRONG_PRICE_IN: z.coerce.number().min(0).optional(),
  AI_STRONG_PRICE_OUT: z.coerce.number().min(0).optional(),

  // ---- Email sending (SMTP: Gmail app password, Resend SMTP, any provider) ----
  SMTP_HOST: optionalKey,
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: bool,
  SMTP_USER: optionalKey,
  SMTP_PASS: optionalKey,
  /** Address the emails are sent from, for example outreach@yourdomain.com */
  EMAIL_FROM_ADDRESS: optionalKey,
  /** Public address of THIS API, used in unsubscribe and tracking links inside emails */
  PUBLIC_API_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
});

export type Env = z.infer<typeof schema> & { STORAGE_PATH: string };

export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}\nSee .env.example`);
  }
  const data = result.data;
  return { ...data, STORAGE_PATH: path.resolve(process.cwd(), data.STORAGE_DIR) };
}

let cached: Env | undefined;

/** Lazily parsed so tests can set process.env before first use. */
export function env(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

export function resetEnvCache(): void {
  cached = undefined;
}
