import type { Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../config/env.js';
import { safeFetch } from '../lib/http.js';
import { logger } from '../lib/logger.js';
import { extractDomain } from '../lib/url.js';
import { jsonCall } from './ai.service.js';
import { recordUsage } from './usage.service.js';

export type AppStore = 'apple' | 'google';

export interface AppLink {
  store: AppStore;
  /** Apple: numeric id. Google: package name. */
  appId: string;
  url: string;
}

/** How we know the app belongs to the business. */
export type AppMatch = 'linked' | 'confirmed' | 'possible';

export interface AppProblem {
  severity: 'critical' | 'warning' | 'info';
  text: string;
}

export interface AppComplaint {
  topic: string;
  /** How many of the reviews read mention it */
  count: number;
  /** A real sentence from one of those reviews */
  quote: string;
}

export interface AppInfo extends AppLink {
  match: AppMatch;
  name: string;
  developer?: string;
  /** Support email shown in the store listing */
  supportEmail?: string;
  rating?: number;
  ratingCount?: number;
  lastUpdated?: Date;
  /** First published in the store */
  releasedAt?: Date;
  version?: string;
  /** False when the store no longer lists the app */
  available: boolean;
  problems: AppProblem[];
  /** Number of user reviews the AI read */
  reviewsRead?: number;
  complaints?: AppComplaint[];
  /** Design problems the AI saw in the store screenshots */
  designIssues?: AppProblem[];
  feedbackSummary?: string;
  /** What the app offers, read by the AI from the store description */
  features?: AppFeature[];
  /** The store's "What's new" text for the latest version */
  whatsNew?: string;
  /** The owner said this app found by name really belongs to the business */
  confirmedByUser?: boolean;
  checkedAt: Date;
}

export interface AppFeature {
  name: string;
  note?: string;
}

/** Pure: recognises a Google Play or App Store link and returns its canonical form. */
export function parseAppLink(href: string): AppLink | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host === 'play.google.com' && u.pathname.startsWith('/store/apps/details')) {
    const id = u.searchParams.get('id');
    if (!id || !/^[a-zA-Z][\w]*(\.[\w]+)+$/.test(id)) return null;
    return { store: 'google', appId: id, url: `https://play.google.com/store/apps/details?id=${id}` };
  }
  if (host === 'apps.apple.com' || host === 'itunes.apple.com') {
    const m = u.pathname.match(/\/id(\d{5,12})(?:\/|$)/);
    if (!m) return null;
    return { store: 'apple', appId: m[1]!, url: `https://apps.apple.com/app/id${m[1]}` };
  }
  return null;
}

const MONTH_MS = 30.44 * 86_400_000;

/** Pure: turns store data into problems a web/app agency could help with. */
export function appProblems(a: Pick<AppInfo, 'available' | 'rating' | 'ratingCount' | 'lastUpdated'>, now = new Date()): AppProblem[] {
  if (!a.available) return [{ severity: 'critical', text: 'The app is no longer available in the store, but the website still links to it.' }];
  const out: AppProblem[] = [];
  if (a.lastUpdated) {
    const months = Math.floor((now.getTime() - a.lastUpdated.getTime()) / MONTH_MS);
    if (months >= 36) out.push({ severity: 'critical', text: `The app has not been updated for ${Math.floor(months / 12)} years. It may not work well on new phones.` });
    else if (months >= 18) out.push({ severity: 'warning', text: `The app has not been updated for ${months} months.` });
  }
  if (a.rating !== undefined && (a.ratingCount ?? 0) >= 5) {
    if (a.rating < 3.5) out.push({ severity: 'critical', text: `The app is rated ${a.rating.toFixed(1)} out of 5. Low ratings keep new customers away.` });
    else if (a.rating < 4) out.push({ severity: 'warning', text: `The app is rated ${a.rating.toFixed(1)} out of 5, below the usual 4+ that customers trust.` });
  }
  if (a.ratingCount !== undefined && a.ratingCount < 10) out.push({ severity: 'info', text: 'The app has very few ratings, so few customers seem to use it.' });
  return out;
}

const decode = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

export interface StoreReview {
  rating?: number;
  text: string;
}

const clean = (s: string) => decode(s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/\n\s*/g, '\n').trim();

export interface PlayPage {
  name?: string;
  rating?: number;
  ratingCount?: number;
  lastUpdated?: Date;
  developerWebsite?: string;
  supportEmail?: string;
  reviews: StoreReview[];
  screenshots: string[];
  description?: string;
  whatsNew?: string;
  releasedAt?: Date;
}

/** Pure: reads what a Google Play app page shows: name, rating, last update, developer contact, a few reviews and screenshots. */
export function parsePlayPage(html: string): PlayPage {
  const name = html.match(/<h1[^>]*>\s*<span[^>]*itemprop="name"[^>]*>([^<]+)</)?.[1];
  const rating = html.match(/"ratingValue"\s*:\s*"?([\d.]+)/)?.[1];
  const count = html.match(/"ratingCount"\s*:\s*"?(\d+)/)?.[1];
  const updated = html.match(/Updated on<\/div>\s*<div[^>]*>([^<]+)</)?.[1];
  const date = updated ? new Date(updated.trim()) : undefined;

  const support = html.indexOf('App support');
  const supportHtml = support >= 0 ? html.slice(support, support + 8000) : '';
  const supportEmail = supportHtml.match(/mailto:([^"?\s]+@[^"?\s]+)"/)?.[1]?.toLowerCase();
  const developerWebsite = [...supportHtml.matchAll(/href="(https?:\/\/[^"]+)"/g)]
    .map((m) => decode(m[1]!))
    .find((u) => !/google\.com|privacy|policy|terms/i.test(u));

  const texts = [...html.matchAll(/class="h3YV2d">([^<]{3,2000})</g)].map((m) => decode(m[1]!.trim()));
  const stars = [...html.matchAll(/aria-label="Rated (\d) stars? out of five stars"[^>]*class="iXRFPc"/g)].map((m) => Number(m[1]));
  const reviews = texts.map((text, i) => ({ text, rating: stars[i] }));

  const screenshots = [...new Set([...html.matchAll(/<img[^>]+src="(https:\/\/play-lh\.googleusercontent\.com\/[^"=]+)=[^"]*"[^>]*alt="Screenshot image"/g)].map((m) => m[1]!))]
    .slice(0, 3)
    .map((u) => `${u}=w720`);

  const description = html.match(/data-g-id="description"[^>]*>([\s\S]*?)<\/div>/)?.[1];
  const newAt = html.search(/What(?:’|&#39;|')s new/);
  const whatsNew = newAt >= 0 ? html.slice(newAt, newAt + 4000).match(/itemprop="description"[^>]*>([\s\S]*?)<\/div>/)?.[1] : undefined;

  // The page data carries the app's dates as ["Nov 19, 2013",[1384886341,...]]; the earliest is the release date.
  const stamps = [...html.matchAll(/\["[A-Z][a-z]{2} \d{1,2}, \d{4}",\[(\d{9,11})[,\]]/g)].map((m) => Number(m[1]) * 1000).filter((t) => t > 1_200_000_000_000);
  const released = stamps.length >= 2 ? new Date(Math.min(...stamps)) : undefined;

  return {
    name: name ? decode(name.trim()) : undefined,
    rating: rating ? Math.round(Number(rating) * 10) / 10 : undefined,
    ratingCount: count ? Number(count) : undefined,
    lastUpdated: date && !Number.isNaN(date.getTime()) ? date : undefined,
    releasedAt: released,
    developerWebsite,
    supportEmail,
    reviews,
    screenshots,
    description: description ? clean(description).slice(0, 4000) : undefined,
    whatsNew: whatsNew ? clean(whatsNew).slice(0, 1000) : undefined,
  };
}

/** Pure: reviews from Google Play's review endpoint answer (rating at [2], text at [4] of each review). */
export function parsePlayReviews(body: string): { reviews: StoreReview[]; next?: string } {
  for (const line of body.split('\n')) {
    if (!line.includes('UsvDTd')) continue;
    try {
      const outer = JSON.parse(line) as unknown[][];
      const inner = JSON.parse(String(outer[0]?.[2] ?? 'null')) as [unknown[][] | null, unknown[] | null] | null;
      const list = inner?.[0] ?? [];
      const reviews = list
        .map((r) => ({ rating: typeof r[2] === 'number' ? (r[2] as number) : undefined, text: typeof r[4] === 'string' ? (r[4] as string).trim() : '' }))
        .filter((r) => r.text);
      const next = inner?.[1]?.[1];
      return { reviews, next: typeof next === 'string' ? next : undefined };
    } catch {
      return { reviews: [] };
    }
  }
  return { reviews: [] };
}

/** Words that only say what kind of business it is, so they cannot identify one business. */
const CATEGORY_WORDS = new Set([
  'the', 'and', 'app', 'apps', 'official', 'online', 'order', 'delivery', 'pk', 'pakistan', 'india', 'uae', 'uk', 'usa',
  'restaurant', 'restaurants', 'cafe', 'coffee', 'bakery', 'kitchen', 'grill', 'pizza', 'burger', 'food', 'foods',
  'dental', 'dentist', 'dentistry', 'clinic', 'clinics', 'medical', 'hospital', 'pharmacy', 'health', 'care', 'doctor',
  'salon', 'spa', 'beauty', 'gym', 'fitness', 'hotel', 'school', 'academy', 'store', 'shop', 'mart', 'services', 'group',
]);

/** Lower-case words of a name, apostrophes removed ("Xander's Cafe" -> ["xanders", "cafe"]). */
export function nameWords(name: string): string[] {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
}

/**
 * Pure: an app name matches a business when every identifying (non-category) word of the business name is
 * a whole word of the app name, or the whole business name is one word of it ("FamilyDental"). A name made
 * only of category words never matches. "DH Dental" never matches "NBDHE Dental Hygiene Boards".
 */
export function namesMatch(businessName: string, appName: string): boolean {
  const b = nameWords(businessName);
  const a = nameWords(appName);
  const identifying = b.filter((w) => !CATEGORY_WORDS.has(w));
  if (!identifying.length || !a.length) return false;
  if (identifying.every((w) => a.includes(w))) return true;
  const joined = b.filter((w) => w !== 'the' && w !== 'and').join('');
  return a.some((w) => w === joined);
}

/** Pure: the developer's website or support email belongs to the business's own domain. */
export function developerMatches(domain: string, developerWebsite?: string, supportEmail?: string): boolean {
  const own = domain.toLowerCase().replace(/^www\./, '');
  const sameSite = (d: string) => d === own || d.endsWith(`.${own}`) || own.endsWith(`.${d}`);
  if (developerWebsite) {
    try {
      if (sameSite(extractDomain(developerWebsite))) return true;
    } catch {
      /* not a URL */
    }
  }
  const emailDomain = supportEmail?.split('@')[1];
  return !!emailDomain && sameSite(emailDomain);
}

interface StoreData {
  name: string;
  developer?: string;
  developerWebsite?: string;
  supportEmail?: string;
  rating?: number;
  ratingCount?: number;
  lastUpdated?: Date;
  version?: string;
  available: boolean;
  reviews: StoreReview[];
  screenshots: string[];
  description?: string;
  whatsNew?: string;
  releasedAt?: Date;
}

interface AppleResult {
  trackId?: number;
  trackName?: string;
  sellerName?: string;
  sellerUrl?: string;
  averageUserRating?: number;
  userRatingCount?: number;
  currentVersionReleaseDate?: string;
  version?: string;
  screenshotUrls?: string[];
  description?: string;
  releaseNotes?: string;
  releaseDate?: string;
}

function appleData(app: AppleResult): Omit<StoreData, 'reviews'> {
  const date = app.currentVersionReleaseDate ? new Date(app.currentVersionReleaseDate) : undefined;
  return {
    name: app.trackName ?? '',
    developer: app.sellerName,
    developerWebsite: app.sellerUrl,
    // Apple reports 0 for an app nobody has rated yet
    rating: app.averageUserRating && app.userRatingCount ? Math.round(app.averageUserRating * 10) / 10 : undefined,
    ratingCount: app.userRatingCount,
    lastUpdated: date && !Number.isNaN(date.getTime()) ? date : undefined,
    version: app.version,
    available: true,
    screenshots: (app.screenshotUrls ?? []).slice(0, 3),
    releasedAt: app.releaseDate && !Number.isNaN(new Date(app.releaseDate).getTime()) ? new Date(app.releaseDate) : undefined,
    description: app.description?.trim().slice(0, 4000),
    whatsNew: app.releaseNotes?.trim().slice(0, 1000),
  };
}

async function appleJson<T>(url: string): Promise<T> {
  const r = await safeFetch(url, { timeoutMs: 15_000, maxBytes: 2 * 1024 * 1024 });
  if (r.status >= 400) throw new Error(`Apple returned ${r.status}`);
  return JSON.parse(r.body) as T;
}

const MAX_REVIEWS = 100;

/** Up to 100 recent App Store reviews (Apple's public feed, 50 per page). */
async function appleReviews(appId: string, country: string): Promise<StoreReview[]> {
  const out: StoreReview[] = [];
  for (const page of [1, 2]) {
    try {
      const json = await appleJson<{ feed?: { entry?: { 'im:rating'?: { label?: string }; title?: { label?: string }; content?: { label?: string } }[] } }>(
        `https://itunes.apple.com/${country}/rss/customerreviews/page=${page}/id=${appId}/sortby=mostrecent/json`,
      );
      const entries = json.feed?.entry ?? [];
      out.push(...entries.map((e) => ({ rating: Number(e['im:rating']?.label) || undefined, text: [e.title?.label, e.content?.label].filter(Boolean).join('. ').trim() })).filter((r) => r.text));
      if (entries.length < 50) break;
    } catch {
      break;
    }
  }
  return out.slice(0, MAX_REVIEWS);
}

/** Up to 100 newest Google Play reviews from the endpoint the Play website itself uses (40 per request). */
async function playReviews(appId: string, country: string): Promise<StoreReview[]> {
  const out: StoreReview[] = [];
  let token: string | undefined;
  for (let i = 0; i < 3 && out.length < MAX_REVIEWS; i++) {
    const req = JSON.stringify([[['UsvDTd', JSON.stringify([null, null, [2, 2, [40, null, token ?? null], null, []], [appId, 7]]), null, 'generic']]]);
    try {
      const res = await fetch(`https://play.google.com/_/PlayStoreUi/data/batchexecute?hl=en&gl=${country}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: new URLSearchParams({ 'f.req': req }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) break;
      const page = parsePlayReviews(await res.text());
      out.push(...page.reviews);
      token = page.next;
      if (!token || page.reviews.length === 0) break;
    } catch {
      break;
    }
  }
  return out.slice(0, MAX_REVIEWS);
}

async function fetchApple(link: AppLink, country: string): Promise<StoreData> {
  // Many local apps are listed only in their own country's store.
  for (const cc of [...new Set([country, 'us'])]) {
    const json = await appleJson<{ results?: AppleResult[] }>(`https://itunes.apple.com/lookup?id=${link.appId}&country=${cc}`);
    const app = json.results?.[0];
    if (app) return { ...appleData(app), reviews: await appleReviews(link.appId, cc) };
  }
  return { name: '', available: false, reviews: [], screenshots: [] };
}

async function fetchGoogle(link: AppLink, country: string): Promise<StoreData> {
  const r = await safeFetch(`${link.url}&hl=en&gl=${country}`, { timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024 });
  if (r.status === 404) return { name: '', available: false, reviews: [], screenshots: [] };
  if (r.status >= 400) throw new Error(`Google Play returned ${r.status}`);
  const p = parsePlayPage(r.body);
  const more = await playReviews(link.appId, country);
  return { ...p, reviews: more.length > p.reviews.length ? more : p.reviews, name: p.name ?? '', available: true };
}

const FEEDBACK_SYSTEM = `You review a small business's mobile app for a web/app agency.
You receive JSON with the app's store description, its "What's new" notes, recent user reviews (lowest ratings first), and possibly screenshots of the store listing.

STRICT RULES
- features: what the app lets customers do, taken ONLY from the description and "What's new" (for example online ordering, table booking, loyalty points, order tracking, payment methods). Short names; "note" only for a useful detail stated there. No features the text does not state.
- complaints: group what users complain about (for example login, crashes, slow, payment, delivery, customer support, design). Count only reviews that really say it. Every "quote" must be copied word for word from one review (at most 25 words). Skip praise.
- designIssues: only problems you can actually see in the screenshots (cluttered layout, tiny text, low contrast, outdated look, inconsistent style). If no screenshots are given, return an empty list. Never guess what the app does inside.
- summary: 1-2 plain sentences a business owner understands, using only the reviews and screenshots.
- Never invent numbers, features or problems.

Return ONE JSON object and nothing else:
{ "features": [ { "name": "Online ordering", "note": "delivery and pickup" } ],          // up to 12
  "complaints": [ { "topic": "short name", "count": 3, "quote": "exact words" } ],   // up to 5, most common first
  "designIssues": [ { "severity": "warning", "text": "one sentence" } ],               // up to 4; severity: critical | warning | info
  "summary": "..." }`;

const feedbackSchema = z.object({
  features: z.array(z.object({ name: z.string().trim().min(1).max(60), note: z.string().trim().max(160).optional() })).max(16).default([]),
  complaints: z.array(z.object({ topic: z.string().trim().min(1).max(60), count: z.number().int().min(1), quote: z.string().trim().min(1).max(400) })).max(8),
  designIssues: z.array(z.object({ severity: z.enum(['critical', 'warning', 'info']), text: z.string().trim().min(1).max(300) })).max(6),
  summary: z.string().trim().max(600),
});

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Pure: keeps only complaints whose quote really appears in a review, with counts no higher than the reviews read. */
export function verifiedComplaints(list: AppComplaint[], reviews: StoreReview[]): AppComplaint[] {
  const texts = reviews.map((r) => squash(r.text));
  return list
    .filter((c) => {
      const q = squash(c.quote.replace(/^["“]|["”]$/g, ''));
      return q.length >= 3 && texts.some((t) => t.includes(q));
    })
    .map((c) => ({ ...c, count: Math.min(c.count, reviews.length) }))
    .slice(0, 5);
}

const stem = (w: string) => w.slice(0, 5);

/** Pure: keeps features whose name shares a meaningful word with the store text (drops anything the AI made up). */
export function verifiedFeatures(list: AppFeature[], storeText: string): AppFeature[] {
  const words = new Set(squash(storeText).split(' ').filter((w) => w.length >= 4).map(stem));
  return list.filter((f) => squash(f.name).split(' ').some((w) => w.length >= 4 && words.has(stem(w)))).slice(0, 12);
}

/** Asks the AI for the app's features, what users complain about (bugs included), and visible design problems. */
async function analyzeFeedback(ctx: { userId: Types.ObjectId; leadId: Types.ObjectId }, name: string, data: StoreData) {
  // Unhappy reviews first: they carry the bugs and complaints worth pitching on.
  const sorted = [...data.reviews].sort((a, b) => (a.rating ?? 3) - (b.rating ?? 3));
  const reviews = sorted.slice(0, MAX_REVIEWS).map((r) => ({ stars: r.rating, text: r.text.slice(0, 300) }));
  if (reviews.length === 0 && data.screenshots.length === 0 && !data.description) return null;
  const { data: out } = await jsonCall({
    userId: ctx.userId,
    leadId: ctx.leadId,
    task: 'fast',
    system: FEEDBACK_SYSTEM,
    user: JSON.stringify({ app: name, rating: data.rating ?? null, description: data.description ?? '', whatsNew: data.whatsNew ?? '', reviews }),
    images: data.screenshots,
    maxTokens: 1600,
    note: 'app feedback',
    schema: feedbackSchema,
  });
  return {
    features: verifiedFeatures(out.features, `${data.description ?? ''} ${data.whatsNew ?? ''}`),
    reviewsRead: reviews.length,
    complaints: verifiedComplaints(out.complaints, data.reviews),
    designIssues: data.screenshots.length ? out.designIssues.slice(0, 4) : [],
    feedbackSummary: out.summary,
  };
}

export interface AuditAppsOptions {
  /** ISO country code of the business, for the local store */
  country: string;
  /** The business's own domain, to confirm apps found by name */
  domain: string;
  /** Write the AI review/screenshot analysis (needs an AI key) */
  ai?: { userId: Types.ObjectId; leadId: Types.ObjectId } | null;
}

/** Looks up each app in its store, adds the problems found, and (with AI) what users complain about. */
export async function auditApps(candidates: (AppLink & { match: AppMatch; confirmedByUser?: boolean })[], opts: AuditAppsOptions): Promise<AppInfo[]> {
  const out: AppInfo[] = [];
  for (const link of candidates.slice(0, 6)) {
    try {
      const data = link.store === 'apple' ? await fetchApple(link, opts.country) : await fetchGoogle(link, opts.country);
      // An app found by name becomes "confirmed" when its developer's website or email is the business's own.
      const match: AppMatch = link.match === 'possible' && developerMatches(opts.domain, data.developerWebsite, data.supportEmail) ? 'confirmed' : link.match;
      const info: AppInfo = {
        ...link,
        match,
        name: data.name,
        developer: data.developer,
        supportEmail: data.supportEmail,
        rating: data.rating,
        ratingCount: data.ratingCount,
        lastUpdated: data.lastUpdated,
        releasedAt: data.releasedAt,
        version: data.version,
        available: data.available,
        problems: appProblems(data),
        whatsNew: data.whatsNew,
        checkedAt: new Date(),
      };
      if (opts.ai && data.available) {
        try {
          Object.assign(info, await analyzeFeedback(opts.ai, data.name, data));
        } catch (err) {
          logger.warn({ err, app: link.url }, 'App feedback analysis failed');
        }
      }
      out.push(info);
    } catch (err) {
      logger.warn({ err, app: link.url }, 'App lookup failed');
      out.push({ ...link, name: '', available: true, problems: [], checkedAt: new Date() });
    }
  }
  return out;
}

export interface FindAppsInput {
  /** "store:appId" keys to skip: apps already linked, or ones the owner said are not theirs */
  skip?: Set<string>;
  businessName: string;
  domain: string;
  country: string;
  userId: Types.ObjectId;
  leadId: Types.ObjectId;
}

/** At most this many apps per store are taken from a name search. */
const PER_STORE = 3;

/**
 * Searches the stores by business name (also when the website already links an app, to find separate ones). Apple's search is free;
 * Google Play is searched through Serper (one request). Results are "confirmed" when the developer's
 * website/email is the business's domain, otherwise "possible" when the names match.
 */
export async function findAppsByName(i: FindAppsInput): Promise<(AppLink & { match: AppMatch })[]> {
  const found: (AppLink & { match: AppMatch })[] = [];
  if (!nameWords(i.businessName).some((w) => !CATEGORY_WORDS.has(w))) return found;

  try {
    const json = await appleJson<{ results?: AppleResult[] }>(
      `https://itunes.apple.com/search?term=${encodeURIComponent(i.businessName)}&entity=software&country=${i.country}&limit=10`,
    );
    const hits = (json.results ?? []).filter(
      (r) => r.trackId && !i.skip?.has(`apple:${r.trackId}`) && (developerMatches(i.domain, r.sellerUrl) || namesMatch(i.businessName, r.trackName ?? '')),
    );
    for (const hit of hits.slice(0, PER_STORE)) {
      found.push({ store: 'apple', appId: String(hit.trackId), url: `https://apps.apple.com/app/id${hit.trackId}`, match: developerMatches(i.domain, hit.sellerUrl) ? 'confirmed' : 'possible' });
    }
  } catch (err) {
    logger.warn({ err }, 'App Store search failed');
  }

  const serperKey = env().SERPER_API_KEY;
  if (serperKey) {
    try {
      const res = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-API-KEY': serperKey },
        body: JSON.stringify({ q: `${i.businessName} site:play.google.com/store/apps`, gl: i.country, num: 10 }),
        signal: AbortSignal.timeout(15_000),
      });
      await recordUsage({ userId: i.userId, leadId: i.leadId, service: 'places', units: 1, cost: env().PLACES_COST_PER_REQUEST, note: 'app search' });
      if (res.ok) {
        const json = (await res.json()) as { organic?: { link?: string; title?: string }[] };
        const seen = new Set<string>();
        const hits = (json.organic ?? [])
          .map((o) => ({ link: o.link ? parseAppLink(o.link) : null, title: (o.title ?? '').replace(/\s*[-–]\s*Apps on Google Play.*$/i, '') }))
          .filter((o) => o.link && namesMatch(i.businessName, o.title) && !i.skip?.has(`google:${o.link.appId}`) && !seen.has(o.link.appId) && seen.add(o.link.appId));
        // auditApps confirms each one from the developer's website/email
        for (const hit of hits.slice(0, PER_STORE)) found.push({ ...hit.link!, match: 'possible' });
      }
    } catch (err) {
      logger.warn({ err }, 'Google Play search failed');
    }
  }
  return found;
}
