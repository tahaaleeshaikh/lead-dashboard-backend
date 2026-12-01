import type { Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { aiProvider, type AiProvider } from './settings.service.js';
import { assertBudget, recordUsage } from './usage.service.js';

export type AiTask = 'fast' | 'strong';

export interface AiCallInput {
  userId: Types.ObjectId;
  leadId?: Types.ObjectId;
  /** fast = cheaper model (explanations), strong = better writing (emails) */
  task: AiTask;
  system: string;
  user: string;
  maxTokens: number;
  /** Public image URLs shown to the model with the text (for example app store screenshots) */
  images?: string[];
  /** Short label for the usage log, never the content */
  note: string;
}

interface MessagesResponse {
  content?: { type: string; text?: string }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function current(): { provider: AiProvider; key: string } {
  const p = aiProvider();
  if (!p) throw new AppError(400, 'API_KEY_MISSING', 'The AI connection is not set up on the server. Please contact your administrator.');
  return p;
}

export function modelFor(task: AiTask, provider: AiProvider = aiProvider()?.provider ?? 'anthropic'): string {
  const e = env();
  if (provider === 'openai') return task === 'fast' ? e.OPENAI_MODEL_FAST : e.OPENAI_MODEL_STRONG;
  return task === 'fast' ? e.ANTHROPIC_MODEL_FAST : e.ANTHROPIC_MODEL_STRONG;
}

/** USD per million tokens (in, out). Env values win; otherwise a default for the provider's default models. */
function prices(task: AiTask, provider: AiProvider): [number, number] {
  const e = env();
  const d: Record<AiProvider, Record<AiTask, [number, number]>> = {
    openai: { fast: [0.15, 0.6], strong: [2.5, 10] },
    anthropic: { fast: [1, 5], strong: [3, 15] },
  };
  const [din, dout] = d[provider][task];
  return task === 'fast' ? [e.AI_FAST_PRICE_IN ?? din, e.AI_FAST_PRICE_OUT ?? dout] : [e.AI_STRONG_PRICE_IN ?? din, e.AI_STRONG_PRICE_OUT ?? dout];
}

function estimateCost(task: AiTask, provider: AiProvider, inTok: number, outTok: number): number {
  const [pin, pout] = prices(task, provider);
  return Number(((inTok * pin + outTok * pout) / 1_000_000).toFixed(6));
}

const LABEL: Record<AiProvider, string> = { openai: 'OpenAI', anthropic: 'Claude' };

/** One call to the configured AI service (OpenAI or Claude). Tokens and estimated cost are logged in api_usage. */
export async function callAi(i: AiCallInput): Promise<{ text: string; model: string }> {
  const { provider, key } = current();
  const label = LABEL[provider];
  // Rough pre-check so a spent budget stops AI calls too (real cost is logged after the call)
  await assertBudget(i.userId, estimateCost(i.task, provider, Math.ceil((i.system.length + i.user.length) / 4), i.maxTokens));

  const model = modelFor(i.task, provider);
  let res: Response;
  try {
    const signal = AbortSignal.timeout(90_000);
    res =
      provider === 'openai'
        ? await fetch(`${env().OPENAI_BASE_URL}/chat/completions`, {
            method: 'POST',
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              model,
              max_completion_tokens: i.maxTokens,
              response_format: { type: 'json_object' },
              messages: [
                { role: 'system', content: i.system },
                {
                  role: 'user',
                  content: i.images?.length
                    ? [{ type: 'text', text: i.user }, ...i.images.map((url) => ({ type: 'image_url', image_url: { url, detail: 'low' } }))]
                    : i.user,
                },
              ],
            }),
            signal,
          })
        : await fetch(`${env().ANTHROPIC_BASE_URL}/v1/messages`, {
            method: 'POST',
            headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({
              model,
              max_tokens: i.maxTokens,
              system: i.system,
              messages: [
                {
                  role: 'user',
                  content: i.images?.length ? [...i.images.map((url) => ({ type: 'image', source: { type: 'url', url } })), { type: 'text', text: i.user }] : i.user,
                },
              ],
            }),
            signal,
          });
  } catch (err) {
    logger.warn({ err }, `${label} request failed`);
    const timeout = (err as { name?: string }).name === 'TimeoutError';
    throw new AppError(504, 'EXTERNAL_API_ERROR', timeout ? `${label} took too long to answer. Please try again.` : `Could not reach ${label}. Check the server internet connection.`);
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string; code?: string } } | null;
    logger.warn({ status: res.status, message: body?.error?.message }, `${label} returned an error`);
    if (res.status === 401 || res.status === 403) throw new AppError(400, 'INVALID_API_KEY', `The ${label} API key is not valid.`);
    // OpenAI reports an empty account as 429 insufficient_quota
    if (res.status === 429) throw new AppError(429, 'QUOTA_EXCEEDED', `${label} rate limit or quota exceeded. Check the account balance, or wait a moment and try again.`);
    if (res.status === 404 || res.status === 400) throw new AppError(502, 'EXTERNAL_API_ERROR', `The configured ${label} model could not be used. Please contact your administrator.`);
    throw new AppError(502, 'EXTERNAL_API_ERROR', `${label} is busy right now. Please try again in a moment.`);
  }

  let text: string;
  let inTok: number;
  let outTok: number;
  if (provider === 'openai') {
    const json = (await res.json()) as ChatResponse;
    text = json.choices?.[0]?.message?.content ?? '';
    inTok = json.usage?.prompt_tokens ?? 0;
    outTok = json.usage?.completion_tokens ?? 0;
  } else {
    const json = (await res.json()) as MessagesResponse;
    text = (json.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
    inTok = json.usage?.input_tokens ?? 0;
    outTok = json.usage?.output_tokens ?? 0;
  }
  await recordUsage({ userId: i.userId, leadId: i.leadId, service: provider, units: inTok + outTok, cost: estimateCost(i.task, provider, inTok, outTok), note: `${i.note} (${model})` });

  if (!text.trim()) throw new AppError(502, 'EXTERNAL_API_ERROR', `${label} returned an empty answer. Please try again.`);
  return { text, model };
}

/** Pulls the JSON object out of an answer, tolerating code fences or a sentence around it. */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('No JSON object found');
  return JSON.parse(cleaned.slice(start, end + 1));
}

/**
 * Output must be JSON matching a Zod schema. If it does not (or `check` reports a problem),
 * ask once more with the problem described; after that give up with a clear error.
 */
export async function jsonCall<S extends z.ZodType>(
  input: AiCallInput & { schema: S; check?: (value: z.output<S>) => string | null },
): Promise<{ data: z.output<S>; model: string }> {
  let user = input.user;
  let lastProblem = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const { text, model } = await callAi({ ...input, user });
    try {
      const parsed = input.schema.safeParse(extractJson(text));
      if (parsed.success) {
        const problem = input.check?.(parsed.data) ?? null;
        if (!problem) return { data: parsed.data, model };
        lastProblem = problem;
      } else {
        lastProblem = parsed.error.issues.slice(0, 4).map((x) => `${x.path.join('.') || 'value'}: ${x.message}`).join('; ');
      }
    } catch (e) {
      lastProblem = (e as Error).message;
    }
    user = `${input.user}\n\nYour previous answer was rejected: ${lastProblem}\nReturn ONLY one valid JSON object that follows the requested shape and rules.`;
  }
  logger.warn({ problem: lastProblem }, 'AI answer rejected twice');
  throw new AppError(502, 'EXTERNAL_API_ERROR', 'The AI returned an answer that could not be used. Please try again.');
}
