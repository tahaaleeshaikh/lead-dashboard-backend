import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import type { KeyName } from '../models/settings.js';
import { aiProvider, placesProvider } from './settings.service.js';

interface GoogleError {
  error?: { code?: number; message?: string; status?: string };
}

/** Maps a failed Google API response to a clear error for the user. */
export function mapGoogleError(status: number, json: GoogleError | null, service: string): AppError {
  const message = json?.error?.message ?? '';
  const code = json?.error?.status ?? '';
  if (status === 429 || code === 'RESOURCE_EXHAUSTED') {
    return new AppError(429, 'QUOTA_EXCEEDED', `${service} quota exceeded. Wait a while or raise the quota in Google Cloud.`);
  }
  if (/api key not valid|api_key_invalid|invalid api key/i.test(message) || (status === 400 && /key/i.test(message))) {
    return new AppError(400, 'INVALID_API_KEY', `The ${service} API key is not valid.`);
  }
  if (status === 403 || code === 'PERMISSION_DENIED') {
    return new AppError(
      400,
      'INVALID_API_KEY',
      `${service} rejected the key: ${message || 'permission denied'}. Check that the API is enabled and the key has no blocking restrictions.`,
    );
  }
  return new AppError(502, 'EXTERNAL_API_ERROR', `${service} returned an error (${status}). ${message}`.trim());
}

/** Maps a failed Serper.dev response to a clear error for the user. */
export function mapSerperError(status: number, message: string): AppError {
  if (status === 401 || status === 403) return new AppError(400, 'INVALID_API_KEY', 'The Serper API key is not valid.');
  if (status === 429 || /credit/i.test(message)) {
    return new AppError(429, 'QUOTA_EXCEEDED', 'Serper credits or rate limit exceeded. Check your balance on serper.dev.');
  }
  return new AppError(502, 'EXTERNAL_API_ERROR', `Serper returned an error (${status}). ${message}`.trim());
}

async function readJson(res: Response): Promise<GoogleError | null> {
  try {
    return (await res.json()) as GoogleError;
  } catch {
    return null;
  }
}

async function testAi(key: string): Promise<string> {
  const openai = aiProvider()?.provider !== 'anthropic';
  const label = openai ? 'OpenAI' : 'Claude';
  const res = openai
    ? await fetch(`${env().OPENAI_BASE_URL}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) })
    : await fetch(`${env().ANTHROPIC_BASE_URL}/v1/models?limit=1`, { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(15_000) });
  if (res.status === 401 || res.status === 403) throw new AppError(400, 'INVALID_API_KEY', `The ${label} API key is not valid.`);
  if (res.status === 429) throw new AppError(429, 'QUOTA_EXCEEDED', `${label} rate limit or quota exceeded.`);
  if (!res.ok) throw new AppError(502, 'EXTERNAL_API_ERROR', `${label} API returned an error (${res.status}).`);
  return `${label} API key works.`;
}

async function testPlaces(key: string): Promise<string> {
  if (placesProvider()?.provider === 'serper') {
    const res = await fetch('https://google.serper.dev/places', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-KEY': key },
      body: JSON.stringify({ q: 'coffee shop in London' }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw mapSerperError(res.status, ((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? '');
    return 'Serper API key works.';
  }
  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.id' },
    body: JSON.stringify({ textQuery: 'coffee shop in London', pageSize: 1 }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw mapGoogleError(res.status, await readJson(res), 'Google Places');
  return 'Google Places API key works.';
}

async function testPageSpeed(key: string): Promise<string> {
  const params = new URLSearchParams({ url: 'https://example.com', category: 'performance', strategy: 'mobile', key });
  const res = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params}`, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw mapGoogleError(res.status, await readJson(res), 'PageSpeed Insights');
  return 'PageSpeed Insights API key works.';
}

/** Makes one real, cheap call with the given key and throws a friendly AppError when it fails. */
export async function testKey(name: KeyName, key: string): Promise<string> {
  try {
    if (name === 'ai') return await testAi(key);
    if (name === 'places') return await testPlaces(key);
    return await testPageSpeed(key);
  } catch (err) {
    if (err instanceof AppError) throw err;
    const e = err as { name?: string };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new AppError(504, 'EXTERNAL_API_ERROR', 'The service took too long to respond. Try again.');
    }
    throw new AppError(502, 'EXTERNAL_API_ERROR', 'Could not reach the service. Check your internet connection.');
  }
}
