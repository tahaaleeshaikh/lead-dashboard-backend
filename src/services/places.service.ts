import crypto from 'node:crypto';
import type { Types } from 'mongoose';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { countryCode } from '../lib/country.js';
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
  /** Map position (Google field "location"; filled from Serper latitude/longitude) */
  location?: { latitude: number; longitude: number };
  /** Business categories: Serper gives ["Restaurant", "North Indian restaurant"], Google gives ["indian_restaurant", "restaurant"]. */
  types?: string[];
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
  'places.location',
  'places.types',
  'nextPageToken',
].join(',');

const PAGE_SIZE = 20;
/** Text Search returns at most 60 results (3 pages). */
export const MAX_PAGES = 3;
/** Serper returns about 10 places per page, so it needs more pages to reach 50 leads after filters. */
const SERPER_PAGE_SIZE = 10;
const SERPER_MAX_PAGES = 10;

function pageLimits(): { pageSize: number; maxPages: number } {
  return placesProvider()?.provider === 'serper'
    ? { pageSize: SERPER_PAGE_SIZE, maxPages: SERPER_MAX_PAGES }
    : { pageSize: PAGE_SIZE, maxPages: MAX_PAGES };
}
const CACHE_DAYS = 30;

/** Where the search runs. country narrows Serper results to that country ("gl"). */
export interface SearchScope {
  country?: string;
}

/**
 * Cache key of a query. Serper keys include the country code and a version, so results cached
 * before Serper searches were localised (and before the /places "category" field was read) are not reused.
 * Google keys are unchanged.
 */
export function cacheKey(query: string, scope: SearchScope = {}): string {
  const q = query.trim().toLowerCase();
  const raw = placesProvider()?.provider === 'serper' ? `serper:v3:${countryCode(scope.country ?? '') ?? ''}:${q}` : q;
  return crypto.createHash('sha1').update(raw).digest('hex');
}

export function estimateRequests(count: number): number {
  const { pageSize, maxPages } = pageLimits();
  return Math.min(maxPages, Math.max(1, Math.ceil(count / pageSize)));
}

export async function hasCachedQuery(query: string, scope: SearchScope = {}): Promise<boolean> {
  return !!(await PlacesCache.exists({ key: cacheKey(query, scope), expiresAt: { $gt: new Date() } }));
}

interface SerperPlace {
  title?: string;
  address?: string;
  rating?: number;
  ratingCount?: number;
  latitude?: number;
  longitude?: number;
  phoneNumber?: string;
  website?: string;
  cid?: string;
  placeId?: string;
  /** Category returned by the /places endpoint, for example "Dental clinic" */
  category?: string;
  /** Main category (only returned by the /maps endpoint) */
  type?: string;
  /** All categories (only returned by the /maps endpoint) */
  types?: string[];
}

/**
 * Serper.dev Places search. The "page token" is simply the next page number.
 * gl makes Google search from inside the country (without it Serper searches as the United States,
 * which returns fewer local businesses and more unrelated ones on later pages).
 */
async function fetchSerperPage(
  apiKey: string,
  query: string,
  pageToken: string | undefined,
  scope: SearchScope,
): Promise<{ places: RawPlace[]; nextPageToken?: string }> {
  const page = pageToken ? Number(pageToken) : 1;
  const gl = countryCode(scope.country ?? '');
  let res: Response;
  try {
    res = await fetch('https://google.serper.dev/places', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-KEY': apiKey },
      body: JSON.stringify({ q: query, page, hl: 'en', ...(gl ? { gl } : {}) }),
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
      ...(typeof p.latitude === 'number' && typeof p.longitude === 'number' ? { location: { latitude: p.latitude, longitude: p.longitude } } : {}),
      types: [...new Set([p.category, p.type, ...(p.types ?? [])].filter((t): t is string => !!t && !!t.trim()))],
    }))
    .filter((p) => p.id);
  return { places, nextPageToken: places.length > 0 ? String(page + 1) : undefined };
}

async function fetchPage(
  apiKey: string,
  query: string,
  pageToken: string | undefined,
  scope: SearchScope,
): Promise<{ places: RawPlace[]; nextPageToken?: string }> {
  if (placesProvider()?.provider === 'serper') return fetchSerperPage(apiKey, query, pageToken, scope);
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
 * candidates, the results are exhausted, or the page maximum is reached (3 for Google, 10 for Serper).
 */
export async function searchPlaces(
  userId: Types.ObjectId,
  apiKey: string,
  query: string,
  enough: (places: RawPlace[]) => Promise<boolean>,
  scope: SearchScope = {},
): Promise<PlacesResult> {
  const key = cacheKey(query, scope);
  const costPerRequest = env().PLACES_COST_PER_REQUEST;
  let cache = await PlacesCache.findOne({ key, expiresAt: { $gt: new Date() } });
  const hadCache = !!cache;
  let apiRequests = 0;

  const places: RawPlace[] = ((cache?.places as RawPlace[] | undefined) ?? []).slice();
  let token = cache?.nextPageToken ?? undefined;
  let pages = cache?.pages ?? 0;
  let exhausted = cache?.exhausted ?? false;

  const { maxPages } = pageLimits();
  while (!(places.length > 0 && (await enough(places))) && !exhausted && pages < maxPages) {
    await assertBudget(userId, costPerRequest);
    let page;
    try {
      page = await fetchPage(apiKey, query, pages === 0 ? undefined : token, scope);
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
