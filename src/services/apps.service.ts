import { safeFetch } from '../lib/http.js';
import { logger } from '../lib/logger.js';

export type AppStore = 'apple' | 'google';

export interface AppLink {
  store: AppStore;
  /** Apple: numeric id. Google: package name. */
  appId: string;
  url: string;
}

export interface AppProblem {
  severity: 'critical' | 'warning' | 'info';
  text: string;
}

export interface AppInfo extends AppLink {
  name: string;
  rating?: number;
  ratingCount?: number;
  lastUpdated?: Date;
  version?: string;
  /** False when the store no longer lists the app */
  available: boolean;
  problems: AppProblem[];
  checkedAt: Date;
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

/** Pure: reads name, rating, rating count and last update from a Google Play app page. */
export function parsePlayPage(html: string): { name?: string; rating?: number; ratingCount?: number; lastUpdated?: Date } {
  const name = html.match(/<h1[^>]*>\s*<span[^>]*itemprop="name"[^>]*>([^<]+)</)?.[1];
  const rating = html.match(/"ratingValue"\s*:\s*"?([\d.]+)/)?.[1];
  const count = html.match(/"ratingCount"\s*:\s*"?(\d+)/)?.[1];
  const updated = html.match(/Updated on<\/div>\s*<div[^>]*>([^<]+)</)?.[1];
  const date = updated ? new Date(updated.trim()) : undefined;
  return {
    name: name ? decode(name.trim()) : undefined,
    rating: rating ? Math.round(Number(rating) * 10) / 10 : undefined,
    ratingCount: count ? Number(count) : undefined,
    lastUpdated: date && !Number.isNaN(date.getTime()) ? date : undefined,
  };
}

async function fetchApple(link: AppLink): Promise<Omit<AppInfo, keyof AppLink | 'problems' | 'checkedAt'>> {
  const r = await safeFetch(`https://itunes.apple.com/lookup?id=${link.appId}`, { timeoutMs: 15_000, maxBytes: 1024 * 1024 });
  const json = JSON.parse(r.body) as {
    results?: { trackName?: string; averageUserRating?: number; userRatingCount?: number; currentVersionReleaseDate?: string; version?: string }[];
  };
  const app = json.results?.[0];
  if (!app) return { name: '', available: false };
  const date = app.currentVersionReleaseDate ? new Date(app.currentVersionReleaseDate) : undefined;
  return {
    name: app.trackName ?? '',
    // Apple reports 0 for an app nobody has rated yet
    rating: app.averageUserRating && app.userRatingCount ? Math.round(app.averageUserRating * 10) / 10 : undefined,
    ratingCount: app.userRatingCount,
    lastUpdated: date && !Number.isNaN(date.getTime()) ? date : undefined,
    version: app.version,
    available: true,
  };
}

async function fetchGoogle(link: AppLink): Promise<Omit<AppInfo, keyof AppLink | 'problems' | 'checkedAt'>> {
  const r = await safeFetch(`${link.url}&hl=en&gl=us`, { timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024 });
  if (r.status === 404) return { name: '', available: false };
  if (r.status >= 400) throw new Error(`Google Play returned ${r.status}`);
  const p = parsePlayPage(r.body);
  return { name: p.name ?? '', rating: p.rating, ratingCount: p.ratingCount, lastUpdated: p.lastUpdated, available: true };
}

/** Looks up each app in its store. A store that cannot be reached returns the link without details. */
export async function auditApps(links: AppLink[]): Promise<AppInfo[]> {
  const out: AppInfo[] = [];
  for (const link of links.slice(0, 4)) {
    try {
      const data = link.store === 'apple' ? await fetchApple(link) : await fetchGoogle(link);
      out.push({ ...link, ...data, problems: appProblems(data), checkedAt: new Date() });
    } catch (err) {
      logger.warn({ err, app: link.url }, 'App lookup failed');
      out.push({ ...link, name: '', available: true, problems: [], checkedAt: new Date() });
    }
  }
  return out;
}
