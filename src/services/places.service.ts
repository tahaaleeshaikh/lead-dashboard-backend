import crypto from 'node:crypto';
import type { Types } from 'mongoose';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { PlacesCache } from '../models/search.js';
import { mapGoogleError, mapSerperError } from './keyTest.service.js';
import { placesProvider } from './settings.service.js';
import { assertBudget, recordUsage } from './usage.service.js';

export interface RawPlace {
  id: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  websiteUri?: string;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  rating?: number;
  userRatingCount?: number;
}

// Only the fields we need. A narrow mask keeps the request cheap.
const FIELD_MASK = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.websiteUri',
  'places.nationalPhoneNumber',
  'places.internationalPhoneNumber',
  'places.rating',
  'places.userRatingCount',
  'nextPageToken',
].join(',');

const PAGE_SIZE = 20;
/** Text Search returns at most 60 results (3 pages). */
export const MAX_PAGES = 3;
const CACHE_DAYS = 30;

export function cacheKey(query: string): string {
  return crypto.createHash('sha1').update(query.trim().toLowerCase()).digest('hex');
}

export function estimateRequests(count: number): number {
  return Math.min(MAX_PAGES, Math.max(1, Math.ceil(count / PAGE_SIZE)));
}

export async function hasCachedQuery(query: string): Promise<boolean> {
  return !!(await PlacesCache.exists({ key: cacheKey(query), expiresAt: { $gt: new Date() } }));
}

interface SerperPlace {
  title?: string;
  address?: string;
  rating?: number;
  ratingCount?: number;
  phoneNumber?: string;
  website?: string;
  cid?: string;
  placeId?: string;
}

/** Serper.dev Places search. The "page token" is simply the next page number. */
async function fetchSerperPage(apiKey: string, query: string, pageToken?: string): Promise<{ places: RawPlace[]; nextPageToken?: string }> {
  const page = pageToken ? Number(pageToken) : 1;
  let res: Response;
  try {
    res = await fetch('https://google.serper.dev/places', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-KEY': apiKey },
      body: JSON.stringify({ q: query, page }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    logger.warn({ err }, 'Serper request failed');
    throw new AppError(502, 'EXTERNAL_API_ERROR', 'Could not reach Serper. Check your internet connection and try again.');
  }
  if (!res.ok) {
    const json = (await res.json().catch(() => null)) as { message?: string } | null;
    throw mapSerperError(res.status, json?.message ?? '');
  }
  const json = (await res.json()) as { places?: SerperPlace[] };
  const places: RawPlace[] = (json.places ?? [])
    .map((p) => ({
      id: p.placeId ?? p.cid ?? '',
      displayName: { text: p.title },
      formattedAddress: p.address,
      websiteUri: p.website,
      nationalPhoneNumber: p.phoneNumber,
      rating: p.rating,
      userRatingCount: p.ratingCount,
    }))
    .filter((p) => p.id);
  return { places, nextPageToken: places.length > 0 ? String(page + 1) : undefined };
}

async function fetchPage(apiKey: string, query: string, pageToken?: string): Promise<{ places: RawPlace[]; nextPageToken?: string }> {
  if (placesProvider()?.provider === 'serper') return fetchSerperPage(apiKey, query, pageToken);
  let res: Response;
  try {
    res = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': FIELD_MASK },
      body: JSON.stringify({ textQuery: query, pageSize: PAGE_SIZE, ...(pageToken ? { pageToken } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    logger.warn({ err }, 'Places request failed');
    throw new AppError(502, 'EXTERNAL_API_ERROR', 'Could not reach Google Places. Check your internet connection and try again.');
  }
  if (!res.ok) {
    const json = (await res.json().catch(() => null)) as { error?: { message?: string; status?: string } } | null;
    const err = mapGoogleError(res.status, json, 'Google Places');
    // Expired/invalid page tokens come back as INVALID_ARGUMENT; callers treat that as "no more pages".
    if (pageToken && json?.error?.status === 'INVALID_ARGUMENT') throw new AppError(400, 'BAD_REQUEST', 'PAGE_TOKEN_EXPIRED');
    throw err;
  }
  const json = (await res.json()) as { places?: RawPlace[]; nextPageToken?: string };
  return { places: json.places ?? [], nextPageToken: json.nextPageToken };
}

export interface PlacesResult {
  places: RawPlace[];
  apiRequests: number;
  fromCache: boolean;
}

/**
 * Returns places for a query, served from the 30-day cache when possible.
 * Keeps fetching further pages (paid, budget-checked) until enough() says we have enough
 * candidates, the results are exhausted, or the 3-page maximum is reached.
 */
export async function searchPlaces(
  userId: Types.ObjectId,
  apiKey: string,
  query: string,
  enough: (places: RawPlace[]) => Promise<boolean>,
): Promise<PlacesResult> {
  const key = cacheKey(query);
  const costPerRequest = env().PLACES_COST_PER_REQUEST;
  let cache = await PlacesCache.findOne({ key, expiresAt: { $gt: new Date() } });
  const hadCache = !!cache;
  let apiRequests = 0;

  const places: RawPlace[] = ((cache?.places as RawPlace[] | undefined) ?? []).slice();
  let token = cache?.nextPageToken ?? undefined;
  let pages = cache?.pages ?? 0;
  let exhausted = cache?.exhausted ?? false;

  while (!(places.length > 0 && (await enough(places))) && !exhausted && pages < MAX_PAGES) {
    await assertBudget(userId, costPerRequest);
    let page;
    try {
      page = await fetchPage(apiKey, query, pages === 0 ? undefined : token);
    } catch (err) {
      if (err instanceof AppError && err.message === 'PAGE_TOKEN_EXPIRED') {
        exhausted = true;
        break;
      }
      throw err;
    }
    apiRequests++;
    pages++;
    await recordUsage({ userId, service: 'places', units: 1, cost: costPerRequest, note: query });
    const seen = new Set(places.map((p) => p.id));
    for (const p of page.places) if (!seen.has(p.id)) places.push(p);
    token = page.nextPageToken;
    exhausted = !token || page.places.length === 0;

    // Persist after every page so a later failure never wastes paid results.
    cache = await PlacesCache.findOneAndUpdate(
      { key },
      {
        $set: {
          places,
          nextPageToken: token ?? null,
          pages,
          exhausted,
        },
        $setOnInsert: { expiresAt: new Date(Date.now() + CACHE_DAYS * 86_400_000) },
      },
      { upsert: true, returnDocument: 'after' },
    );
  }

  return { places, apiRequests, fromCache: apiRequests === 0 };
}
