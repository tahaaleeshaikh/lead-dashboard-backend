import type { Types } from 'mongoose';
import { env } from '../config/env.js';
import { dto } from '../lib/dto.js';
import { AppError } from '../lib/errors.js';
import { extractDomain, normalizeWebsiteUrl } from '../lib/url.js';
import { Lead } from '../models/lead.js';
import { Search } from '../models/search.js';
import { enqueueAudits } from './audit.service.js';
import { createLead } from './leads.service.js';
import { estimateRequests, hasCachedQuery, searchPlaces, type RawPlace } from './places.service.js';
import { requireKey } from './settings.service.js';

export interface SearchFilters {
  mustHaveWebsite: boolean;
  minRating?: number;
  maxRating?: number;
  excludeContacted: boolean;
  excludeDuplicates: boolean;
}

export interface SearchInput {
  country: string;
  city: string;
  niche: string;
  count: number;
  filters: SearchFilters;
}

export interface Candidate {
  placeId: string;
  businessName: string;
  websiteUrl: string;
  domain: string;
  phone: string;
  address: string;
  rating?: number;
  ratingCount?: number;
  leadId?: Types.ObjectId;
  leadStatus?: string;
}

/** Social networks and link-in-bio pages are not the business's own website. */
const NOT_A_WEBSITE =
  /(^|\.)(facebook\.com|fb\.com|instagram\.com|twitter\.com|x\.com|linkedin\.com|tiktok\.com|youtube\.com|pinterest\.com|linktr\.ee|wa\.me|t\.me|g\.page|business\.site|sites\.google\.com|goo\.gl)$/i;

export const buildQuery = (i: Pick<SearchInput, 'niche' | 'city' | 'country'>) => `${i.niche.trim()} in ${i.city.trim()}, ${i.country.trim()}`;

export function normalizePlace(p: RawPlace): Candidate | null {
  const businessName = p.displayName?.text?.trim();
  if (!p.id || !businessName) return null;
  let websiteUrl = '';
  let domain = '';
  if (p.websiteUri) {
    try {
      const url = new URL(normalizeWebsiteUrl(p.websiteUri));
      domain = extractDomain(url.toString());
      // Use the homepage: Places often returns tracking parameters or deep links.
      websiteUrl = `${url.origin}/`;
      if (NOT_A_WEBSITE.test(url.hostname)) {
        websiteUrl = '';
        domain = '';
      }
    } catch {
      websiteUrl = '';
      domain = '';
    }
  }
  return {
    placeId: p.id,
    businessName,
    websiteUrl,
    domain,
    phone: p.internationalPhoneNumber ?? p.nationalPhoneNumber ?? '',
    address: p.formattedAddress ?? '',
    rating: p.rating,
    ratingCount: p.userRatingCount,
  };
}

/** Applies the user's filters to raw places. Exported for unit tests. */
export function selectCandidates(
  places: RawPlace[],
  filters: SearchFilters,
  existing: { placeId?: string | null; domain: string; status: string; _id: Types.ObjectId }[],
  count: number,
): Candidate[] {
  const byPlace = new Map(existing.filter((e) => e.placeId).map((e) => [e.placeId!, e]));
  const byDomain = new Map(existing.map((e) => [e.domain, e]));
  const seenDomains = new Set<string>();
  const out: Candidate[] = [];

  for (const place of places) {
    const c = normalizePlace(place);
    if (!c) continue;
    if (!c.websiteUrl && filters.mustHaveWebsite) continue;
    if (filters.minRating !== undefined && (c.rating === undefined || c.rating < filters.minRating)) continue;
    if (filters.maxRating !== undefined && c.rating !== undefined && c.rating > filters.maxRating) continue;
    if (c.domain) {
      if (seenDomains.has(c.domain)) continue; // chains and duplicates in the results
      seenDomains.add(c.domain);
    }
    const known = byPlace.get(c.placeId) ?? (c.domain ? byDomain.get(c.domain) : undefined);
    if (known) {
      if (filters.excludeDuplicates) continue;
      if (filters.excludeContacted && !['new', 'audited'].includes(known.status)) continue;
      c.leadId = known._id;
      c.leadStatus = known.status;
    }
    out.push(c);
    if (out.length >= count) break;
  }
  return out;
}

async function loadExisting(userId: Types.ObjectId, places: RawPlace[]) {
  const candidates = places.map(normalizePlace).filter((c): c is Candidate => !!c);
  const placeIds = candidates.map((c) => c.placeId);
  const domains = candidates.map((c) => c.domain).filter(Boolean);
  return Lead.find({ userId, $or: [{ placeId: { $in: placeIds } }, { domain: { $in: domains } }] })
    .select('placeId domain status')
    .lean();
}

export async function estimateSearch(userId: Types.ObjectId, input: SearchInput) {
  const query = buildQuery(input);
  const requests = estimateRequests(input.count);
  const cached = await hasCachedQuery(query);
  const perRequest = env().PLACES_COST_PER_REQUEST;
  return {
    query,
    cached,
    maxRequests: cached ? 0 : requests,
    estimatedCostUsd: cached ? 0 : Number((requests * perRequest).toFixed(4)),
    costPerRequestUsd: perRequest,
  };
}

export async function runSearch(userId: Types.ObjectId, input: SearchInput) {
  const apiKey = requireKey('places', 'Google Places');
  const query = buildQuery(input);
  const estimate = await estimateSearch(userId, input);

  const { places, apiRequests, fromCache } = await searchPlaces(userId, apiKey, query, async (all) => {
    const existing = await loadExisting(userId, all);
    return selectCandidates(all, input.filters, existing, input.count).length >= input.count;
  });

  const existing = await loadExisting(userId, places);
  const results = selectCandidates(places, input.filters, existing, input.count);
  const cost = Number((apiRequests * env().PLACES_COST_PER_REQUEST).toFixed(4));

  const search = await Search.create({
    userId,
    country: input.country,
    city: input.city,
    niche: input.niche,
    count: input.count,
    filters: input.filters,
    results,
    resultsCount: results.length,
    costEstimate: estimate.estimatedCostUsd,
    cost,
    apiRequests,
    fromCache,
  });
  return dto(search.toObject());
}

export async function listSearches(userId: Types.ObjectId, page: number, pageSize: number) {
  const [rows, total] = await Promise.all([
    Search.find({ userId })
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .select('-results')
      .lean(),
    Search.countDocuments({ userId }),
  ]);
  return { data: rows.map(dto), total };
}

/** Returns a search with each result's current lead status refreshed from the database. */
export async function getSearch(userId: Types.ObjectId, searchId: Types.ObjectId) {
  const search = await Search.findOne({ _id: searchId, userId }).lean();
  if (!search) throw AppError.notFound('Search not found.');
  const leads = await Lead.find({ userId, $or: [{ placeId: { $in: search.results.map((r) => r.placeId) } }, { domain: { $in: search.results.map((r) => r.domain).filter(Boolean) } }] })
    .select('placeId domain status')
    .lean();
  const byPlace = new Map(leads.filter((l) => l.placeId).map((l) => [l.placeId!, l]));
  const byDomain = new Map(leads.map((l) => [l.domain, l]));
  const results = search.results.map((r) => {
    const lead = byPlace.get(r.placeId) ?? (r.domain ? byDomain.get(r.domain) : undefined);
    return { ...r, leadId: lead?._id, leadStatus: lead?.status };
  });
  return { ...dto(search), results };
}

/** Saves selected search results as leads (optionally into a named list) and optionally queues audits. */
export async function saveResults(
  userId: Types.ObjectId,
  searchId: Types.ObjectId,
  placeIds: string[],
  opts: { listName?: string; audit: boolean },
) {
  const search = await Search.findOne({ _id: searchId, userId }).lean();
  if (!search) throw AppError.notFound('Search not found.');
  const wanted = new Set(placeIds);
  const chosen = search.results.filter((r) => wanted.has(r.placeId));
  if (chosen.length === 0) throw AppError.badRequest('None of the selected businesses belong to this search.');

  const saved: { id: Types.ObjectId; businessName: string; created: boolean }[] = [];
  const skipped: { businessName: string; reason: string }[] = [];
  for (const c of chosen) {
    if (!c.websiteUrl) {
      skipped.push({ businessName: c.businessName, reason: 'No website to audit.' });
      continue;
    }
    const { lead, created } = await createLead(userId, {
      businessName: c.businessName,
      websiteUrl: c.websiteUrl,
      placeId: c.placeId,
      searchId,
      phone: c.phone,
      address: c.address,
      country: search.country,
      city: search.city,
      niche: search.niche,
      rating: c.rating ?? undefined,
      ratingCount: c.ratingCount ?? undefined,
    });
    if (opts.listName) await Lead.updateOne({ _id: lead._id, userId }, { $addToSet: { tags: opts.listName } });
    saved.push({ id: lead._id, businessName: lead.businessName, created });
  }

  const audits = opts.audit && saved.length ? await enqueueAudits(userId, saved.map((s) => s.id)) : null;
  return {
    saved: saved.map((s) => ({ id: String(s.id), businessName: s.businessName, created: s.created })),
    skipped,
    auditsQueued: audits?.queued.length ?? 0,
    auditsSkipped: audits?.skipped ?? [],
  };
}
