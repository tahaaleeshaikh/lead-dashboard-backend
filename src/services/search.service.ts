import type { Types } from 'mongoose';
import { env } from '../config/env.js';
import { dto } from '../lib/dto.js';
import { AppError } from '../lib/errors.js';
import { extractDomain, normalizeWebsiteUrl } from '../lib/url.js';
import { Lead } from '../models/lead.js';
import { Search } from '../models/search.js';
import { enqueueAudits } from './audit.service.js';
import { createLead } from './leads.service.js';
import { checkWebsite, type WebsiteVerdict } from './websiteCheck.service.js';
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

/** Booking, delivery and listing platforms: a page there is not the business's own website. */
const PLATFORM_SITE =
  /(^|\.)(tablecheck\.com|opentable\.com|sevenrooms\.com|resy\.com|zomato\.com|swiggy\.com|eazydiner\.com|dineout\.co\.in|magicpin\.in|dotpe\.in|petpooja\.com|tripadvisor\.[a-z.]+|justdial\.com|sulekha\.com|practo\.com|yelp\.[a-z.]+|foodpanda\.[a-z.]+|ubereats\.com|doordash\.com|grubhub\.com|deliveroo\.[a-z.]+|talabat\.com|careem\.com|booking\.com|agoda\.com|wixsite\.com|square\.site|toasttab\.com|ordering\.app)$/i;

/**
 * Hotel groups. Restaurants, spas and gyms inside hotels list the group's website, which they
 * cannot change, so it is not a lead for them. Only applied when the domain does not contain the
 * business's own name (so a hotel searched as a hotel keeps its site).
 */
const HOTEL_GROUP =
  /(hotel|resort|marriott|hilton|hyatt|ihg|accor|radisson|sheraton|novotel|pullman|shangri-la|fourseasons|ritzcarlton|oberoi|theleela|thelalit|theimperialindia|wyndham|kempinski|fairmont|movenpick|rotana|jumeirah|crowneplaza|holidayinn|ibis|lemontree|sarovar|fortune|westin|lemeridien|vivanta|seleqtions|ginger)/i;

/** Words of a business name that say nothing about which website is its own. */
const NAME_STOPWORDS = new Set(['the', 'and', 'restaurant', 'restaurants', 'hotel', 'hotels', 'resort', 'cafe', 'bar', 'grill', 'kitchen', 'house', 'food', 'foods', 'lounge', 'dining']);

/** True when the domain contains a distinctive word of the business name ("Indian Accent" -> indianaccent.com). */
export function domainMatchesName(domain: string, businessName: string): boolean {
  const label = domain.toLowerCase().replace(/[^a-z0-9]/g, '');
  return businessName
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !NAME_STOPWORDS.has(w))
    .some((w) => label.includes(w));
}

/** The business is itself a place to stay, so a hotel group's site is its own website. */
const LODGING = /\b(hotel|hotels|resort|motel|inn|lodge|guest ?house|hostel|suites)\b/i;

/** A website the business does not own: a booking platform, or its hotel group's site. */
export function isSharedWebsite(domain: string, businessName: string, types: string[] = []): boolean {
  if (PLATFORM_SITE.test(domain)) return true;
  if (LODGING.test(businessName) || types.some((t) => LODGING.test(t))) return false;
  return HOTEL_GROUP.test(domain) && !domainMatchesName(domain, businessName);
}

export const buildQuery = (i: Pick<SearchInput, 'niche' | 'city' | 'country'>) => `${i.niche.trim()} in ${i.city.trim()}, ${i.country.trim()}`;

/** Generic words that say nothing about the kind of business. */
const NICHE_STOPWORDS = new Set([
  'and', 'the', 'for', 'with', 'near', 'best', 'top', 'local', 'shop', 'shops', 'store', 'stores', 'service', 'services',
  'company', 'companies', 'business', 'businesses', 'center', 'centre', 'agency', 'agencies', 'clinic', 'clinics',
]);

/**
 * Short stems of the niche used to recognise its categories. The first 4 letters are enough to match
 * "Restaurant" and "North Indian restaurant", and also survive common typos ("restraunt").
 */
export function nicheStems(niche: string): string[] {
  const words = niche
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !NICHE_STOPWORDS.has(w));
  const extra = words.flatMap((w) => NICHE_SYNONYMS[w] ?? NICHE_SYNONYMS[w.replace(/s$/, '')] ?? []);
  return [...new Set([...words, ...extra].map((w) => w.slice(0, 4)))];
}

/** Other words Google uses for the same kind of business, so a niche typed one way still finds them. */
const NICHE_SYNONYMS: Record<string, string[]> = {
  lawyer: ['law', 'attorney', 'legal', 'advocate', 'solicitor'],
  advocate: ['law', 'attorney', 'legal', 'lawyer'],
  attorney: ['law', 'lawyer', 'legal'],
  legal: ['law', 'lawyer', 'attorney', 'advocate'],
  doctor: ['physician', 'medical', 'clinic'],
  dentist: ['dental', 'orthodontist'],
  dental: ['dentist', 'orthodontist'],
  restaurant: ['restaurant', 'eatery', 'bistro', 'diner', 'dhaba'],
  cafe: ['coffee', 'cafe'],
  coffee: ['cafe', 'coffee'],
  gym: ['fitness', 'gym'],
  salon: ['salon', 'beauty', 'hair', 'barber'],
  barber: ['barber', 'salon', 'hair'],
  mechanic: ['auto', 'car repair', 'garage', 'mechanic'],
  realtor: ['real estate', 'realtor', 'property'],
  plumber: ['plumb'],
  pharmacy: ['pharmacy', 'chemist', 'drug'],
  hotel: ['hotel', 'resort', 'inn', 'lodge'],
  school: ['school', 'academy'],
  bakery: ['bakery', 'cake', 'pastry'],
};

/** True when one of the place's categories (or its name) contains a word starting with a niche stem. */
export function matchesNiche(p: RawPlace, stems: string[]): boolean {
  const text = [...(p.types ?? []), p.displayName?.text ?? ''].join(' ').toLowerCase();
  const words = text.split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((w) => stems.some((s) => w.startsWith(s)));
}

/**
 * Keeps only places whose category or name fits the niche. Search APIs fill later result pages
 * with nearby businesses of other kinds (hotels, sweet shops, game zones...); those never pass.
 * A place without a category passes only when its name says the niche.
 */
export function nicheFilter(_places: RawPlace[], niche: string | undefined): (p: RawPlace) => boolean {
  const stems = niche ? nicheStems(niche) : [];
  if (stems.length === 0) return () => true;
  return (p) => matchesNiche(p, stems);
}

const plain = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Old and new names of the same city, so "Bangalore" also accepts addresses that say "Bengaluru". */
const CITY_ALIASES: string[][] = [
  ['bangalore', 'bengaluru'],
  ['bombay', 'mumbai'],
  ['madras', 'chennai'],
  ['calcutta', 'kolkata'],
  ['gurgaon', 'gurugram'],
  ['mysore', 'mysuru'],
  ['poona', 'pune'],
  ['baroda', 'vadodara'],
  ['trivandrum', 'thiruvananthapuram'],
  ['cochin', 'kochi'],
  ['benares', 'varanasi'],
  ['allahabad', 'prayagraj'],
  ['delhi', 'new delhi'],
  ['lyallpur', 'faisalabad'],
  ['nyc', 'new york'],
];

function cityNames(cityPlain: string): string[] {
  const group = CITY_ALIASES.find((g) => g.includes(cityPlain));
  return group ? group : [cityPlain];
}

/**
 * Keeps only places whose address names the searched city (or another name of it). A place
 * without an address passes here and is then judged by its map position (geoFilter).
 */
export function cityFilter(_places: RawPlace[], city: string | undefined): (p: RawPlace) => boolean {
  const c = city ? plain(city) : '';
  if (!c) return () => true;
  return (p) => !p.formattedAddress?.trim() || addressNamesCity(p, c);
}

/** cityPlain must already be passed through plain(). */
const addressNamesCity = (p: RawPlace, cityPlain: string) => {
  const address = ` ${plain(p.formattedAddress ?? '')} `;
  return cityNames(cityPlain).some((n) => address.includes(` ${n} `));
};

/** Farthest a business may be from the centre of the city's results (covers large metro areas). */
export const CITY_RADIUS_KM = 50;

function distanceKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLng = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

function median(values: number[]): number {
  const s = [...values].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * Keeps only places near the searched city, so businesses in other cities or countries are dropped
 * however their address is written. The centre is the median position of the places whose address
 * names the city (or of all places when fewer than 3 do); the median ignores the few far-away results.
 * Places without a position are kept, and nothing is filtered with fewer than 3 positions.
 */
export function geoFilter(places: RawPlace[], city: string | undefined): (p: RawPlace) => boolean {
  const located = places.filter((p) => p.location);
  if (located.length < 3) return () => true;
  const c = city ? plain(city) : '';
  const named = c ? located.filter((p) => addressNamesCity(p, c)) : [];
  const base = named.length >= 3 ? named : located;
  const centre = { latitude: median(base.map((p) => p.location!.latitude)), longitude: median(base.map((p) => p.location!.longitude)) };
  return (p) => !p.location || distanceKm(p.location, centre) <= CITY_RADIUS_KM;
}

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
      if (NOT_A_WEBSITE.test(url.hostname) || isSharedWebsite(domain, businessName, p.types)) {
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
  niche?: string,
  city?: string,
): Candidate[] {
  const fitsNiche = nicheFilter(places, niche);
  const inCity = cityFilter(places, city);
  const nearCity = geoFilter(places, city);
  const byPlace = new Map(existing.filter((e) => e.placeId).map((e) => [e.placeId!, e]));
  const byDomain = new Map(existing.map((e) => [e.domain, e]));
  const seenDomains = new Set<string>();
  const out: Candidate[] = [];

  for (const place of places) {
    if (!fitsNiche(place) || !inCity(place) || !nearCity(place)) continue;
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
  const cached = await hasCachedQuery(query, { country: input.country });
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

  // Each website is opened once per search to drop expired domains (games, casinos) and unrelated sites.
  const verdicts = new Map<string, WebsiteVerdict>();
  const stems = nicheStems(input.niche);
  const verified = async (candidates: Candidate[]) => {
    const out: Candidate[] = [];
    for (let i = 0; i < candidates.length && out.length < input.count; i += 6) {
      const batch = candidates.slice(i, i + 6);
      await Promise.all(
        batch.map(async (c) => {
          if (!c.websiteUrl || verdicts.has(c.websiteUrl)) return;
          verdicts.set(c.websiteUrl, await checkWebsite(c.websiteUrl, { domain: c.domain, businessName: c.businessName, nicheStems: stems }));
        }),
      );
      for (const c of batch) if (!c.websiteUrl || verdicts.get(c.websiteUrl)?.ok) out.push(c);
    }
    return out.slice(0, input.count);
  };

  const { places, apiRequests, fromCache } = await searchPlaces(userId, apiKey, query, async (all) => {
    const existing = await loadExisting(userId, all);
    return (await verified(selectCandidates(all, input.filters, existing, Infinity, input.niche, input.city))).length >= input.count;
  }, { country: input.country });

  const existing = await loadExisting(userId, places);
  const results = await verified(selectCandidates(places, input.filters, existing, Infinity, input.niche, input.city));
  const rejectedWebsites = [...verdicts.values()].filter((v) => !v.ok).length;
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
  return { ...dto(search.toObject()), rejectedWebsites };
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
