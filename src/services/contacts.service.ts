import dns from 'node:dns/promises';
import * as cheerio from 'cheerio';
import type { Types } from 'mongoose';
import { AppError } from '../lib/errors.js';
import { safeFetch } from '../lib/http.js';
import { logger } from '../lib/logger.js';
import { extractDomain } from '../lib/url.js';
import { Lead } from '../models/lead.js';
import { logActivity } from './activity.service.js';
import { renderPageHtml } from '../audit/checks/browser.js';
import { countryCode } from '../lib/country.js';
import { aiAvailable } from './analysis.service.js';
import { auditApps, findAppsByName, parseAppLink, type AppInfo, type AppLink } from './apps.service.js';

export type Candidate = { email: string; source: string; kind: 'found' | 'verified' | 'guessed'; role?: EmailRole };

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const IMAGE_LIKE = /\.(png|jpe?g|gif|webp|svg|ico|css|js)$/i;
const JUNK_LOCAL = /^(example|test|you|your|name|email|user|username|someone|john|jane|sentry|wix|wixpress|noreply|no-reply|donotreply|do-not-reply|mailer-daemon|postmaster)$/i;
const JUNK_DOMAINS = /(^|\.)(example\.(com|org)|sentry\.io|wixpress\.com|domain\.com|email\.com|yourdomain\.com|mysite\.com)$/i;
const GUESS_PREFIXES = ['info', 'contact', 'hello'];
const CONTACT_PATHS = ['/contact', '/contact-us', '/about', '/about-us', '/team', '/our-team'];

/** Pure: finds email addresses in a page (mailto links first, then text), cleaned and de-duplicated. */
export function extractEmails(html: string): { email: string; where: 'mailto' | 'footer' | 'text' }[] {
  const $ = cheerio.load(html);
  const out = new Map<string, 'mailto' | 'footer' | 'text'>();
  const add = (raw: string, where: 'mailto' | 'footer' | 'text') => {
    const email = raw.trim().replace(/^mailto:/i, '').split('?')[0]!.replace(/[.,;:)>\]]+$/, '').toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(email) || email.length > 120) return;
    const [local, domain] = email.split('@') as [string, string];
    if (IMAGE_LIKE.test(email) || JUNK_LOCAL.test(local) || JUNK_DOMAINS.test(domain)) return;
    if (!out.has(email)) out.set(email, where);
  };

  $('a[href^="mailto:" i]').each((_, el) => {
    for (const part of ($(el).attr('href') ?? '').replace(/^mailto:/i, '').split(',')) add(decodeURIComponent(part), 'mailto');
  });
  $('script, style, noscript').remove();
  // Separate neighbouring elements, otherwise "a@b.com</span><span>Lahore" reads as "a@b.comLahore".
  $('body *').prepend(' ').append(' ');
  const footerText = $('footer').text();
  for (const m of footerText.match(EMAIL_RE) ?? []) add(m, 'footer');
  // de-obfuscate "name [at] domain [dot] com"
  const bodyText = $('body').text().replace(/\s*[\[(]\s*at\s*[\])]\s*/gi, '@').replace(/\s*[\[(]\s*dot\s*[\])]\s*/gi, '.');
  for (const m of bodyText.match(EMAIL_RE) ?? []) add(m, 'text');
  return [...out].map(([email, where]) => ({ email, where }));
}

export const SOCIAL_PLATFORMS = ['facebook', 'instagram', 'linkedin', 'x', 'tiktok', 'youtube'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];
export type Socials = Partial<Record<SocialPlatform, string>>;

/** Paths on social sites that are share buttons, posts or widgets, not the business's profile. */
const SOCIAL_JUNK = /^\/(sharer|share|sharing|intent|dialog|plugins|tr|p|reel|watch|embed|hashtag|explore|search|home|login|signup|privacy|legal|help|about|policies)(\/|\.php|$)/i;

/** Pure: recognises a link to a business profile on a social network and returns a clean URL. */
export function parseSocialLink(href: string): { platform: SocialPlatform; url: string } | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^(www|m|mobile|web|business|[a-z]{2}-[a-z]{2}|[a-z]{2})\./, '');
  const path = u.pathname.replace(/\/+$/, '');
  if (!path || path === '/' || SOCIAL_JUNK.test(path)) return null;
  const clean = (base: string, p: string) => `${base}${p}`;
  if (host === 'facebook.com' || host === 'fb.com') {
    if (path === '/profile.php') {
      const id = u.searchParams.get('id');
      return id ? { platform: 'facebook', url: `https://www.facebook.com/profile.php?id=${id}` } : null;
    }
    return { platform: 'facebook', url: clean('https://www.facebook.com', path) };
  }
  if (host === 'instagram.com') return { platform: 'instagram', url: clean('https://www.instagram.com', path.split('/').slice(0, 2).join('/')) };
  if (host === 'linkedin.com' && /^\/(company|in|school)\/[^/]+/.test(path)) {
    return { platform: 'linkedin', url: clean('https://www.linkedin.com', path.split('/').slice(0, 3).join('/')) };
  }
  if (host === 'twitter.com' || host === 'x.com') return { platform: 'x', url: clean('https://x.com', path.split('/').slice(0, 2).join('/')) };
  if (host === 'tiktok.com' && path.startsWith('/@')) return { platform: 'tiktok', url: clean('https://www.tiktok.com', path.split('/').slice(0, 2).join('/')) };
  if ((host === 'youtube.com' && /^\/(@|channel\/|c\/|user\/)/.test(path)) || host === 'youtu.be') {
    if (host === 'youtu.be') return null; // a single video, not the channel
    return { platform: 'youtube', url: clean('https://www.youtube.com', path.split('/').slice(0, path.startsWith('/@') ? 2 : 3).join('/')) };
  }
  return null;
}

/** Same number written differently ("+92 300 1234567" / "03001234567") has the same last 9 digits. */
const phoneKey = (p: string) => p.replace(/\D/g, '').slice(-9);

/** Adds a phone unless the same number is already in the set. */
function addPhone(set: Set<string>, p: string | null): void {
  if (p && ![...set].some((x) => phoneKey(x) === phoneKey(p))) set.add(p);
}

/** Pure: a phone number from a tel: link or structured data, kept only when it has a plausible number of digits. */
export function cleanPhone(raw: string): string | null {
  const text = decodeURIComponent(raw.replace(/^tel:/i, '')).replace(/[^\d+()\-.\s]/g, '').trim();
  const digits = text.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return text.replace(/\s+/g, ' ');
}

const OWNER_TITLE = '(?:Owner|Co-?Owner|Founder|Co-?Founder|CEO|Chief Executive(?: Officer)?|Managing Director|Proprietor|Principal|Director)';
const PERSON_NAME = "((?:(?:Dr|Mr|Mrs|Ms|Prof)\\.?\\s+)?[A-Z][a-z'’-]+(?:\\s+[A-Z][a-z'’-]+){1,2})";
const TITLE_THEN_NAME = new RegExp(`\\b${OWNER_TITLE}\\s*(?:[:\\-–—,]|&\\s*\\w+\\s*[:\\-–—,]?)\\s*${PERSON_NAME}`, 'g');
const NAME_THEN_TITLE = new RegExp(`${PERSON_NAME}\\s*(?:[,\\-–—|(]|\\bis\\s+(?:the\\s+|our\\s+)?)\\s*(?:the\\s+)?${OWNER_TITLE}\\b`, 'g');
/** Capitalised words that look like a name but are not one. */
const NOT_A_NAME = /\b(Our|The|Meet|About|Contact|Team|Home|Services|Welcome|Read|More|Message|From|And|With|Clinic|Restaurant|Company|Ltd|Limited|Group|Private|Hospital|Center|Centre|Agency)\b/;

export interface OwnerCandidate {
  name: string;
  /** Job title found next to the name, if any */
  title: string;
  source: 'structured data' | 'page text';
}

/** Pure: finds the owner/founder in schema.org data first, then in phrases like "Founder: Ayesha Khan". */
export function extractOwners(html: string): OwnerCandidate[] {
  const $ = cheerio.load(html);
  const out = new Map<string, OwnerCandidate>();
  const add = (name: unknown, title: string, source: OwnerCandidate['source']) => {
    if (typeof name !== 'string') return;
    const n = name.replace(/\s+/g, ' ').trim();
    if (n.length < 4 || n.length > 60 || n.split(' ').length < 2 || NOT_A_NAME.test(n)) return;
    if (!out.has(n.toLowerCase())) out.set(n.toLowerCase(), { name: n, title, source });
  };

  $('script[type="application/ld+json"]').each((_, el) => {
    let data: unknown;
    try {
      data = JSON.parse($(el).text());
    } catch {
      return;
    }
    const visit = (v: unknown, depth: number) => {
      if (!v || typeof v !== 'object' || depth > 6) return;
      if (Array.isArray(v)) return v.forEach((x) => visit(x, depth + 1));
      const o = v as Record<string, unknown>;
      for (const key of ['founder', 'founders', 'owner', 'ceo']) {
        const f = o[key];
        for (const p of Array.isArray(f) ? f : [f]) add(typeof p === 'string' ? p : (p as { name?: unknown } | undefined)?.name, key === 'ceo' ? 'CEO' : key.replace(/s$/, '').replace(/^./, (c) => c.toUpperCase()), 'structured data');
      }
      if (o['@type'] === 'Person' && typeof o.jobTitle === 'string' && new RegExp(OWNER_TITLE, 'i').test(o.jobTitle)) add(o.name, o.jobTitle, 'structured data');
      for (const x of Object.values(o)) visit(x, depth + 1);
    };
    visit(data, 0);
  });

  $('script, style, noscript').remove();
  const text = $('body').text().replace(/\s+/g, ' ');
  for (const re of [TITLE_THEN_NAME, NAME_THEN_TITLE]) {
    for (const m of text.matchAll(re)) {
      const title = m[0].match(new RegExp(OWNER_TITLE))?.[0] ?? '';
      add(m[1], title, 'page text');
    }
  }
  return [...out.values()].slice(0, 3);
}

export type SiteType = 'landing' | 'app_landing' | 'website' | 'webapp';

export interface SiteKind {
  type: SiteType;
  /** Plain reasons shown to the user, for example "Has a login / sign-up" */
  reasons: string[];
  /** Different pages the home page links to */
  pages: number;
}

const AUTH_PATH = /\/(log-?in|sign-?in|sign-?up|register|account|my-account|dashboard|profile|auth)(\/|$|\?)/i;
const AUTH_TEXT = /^(log ?in|sign ?in|sign ?up|register|create (an )?account|my account)$/i;
const COMMERCE_PATH = /\/(cart|checkout|basket|order-?online|online-?order|shop|store|products?)(\/|$|\?)/i;
const COMMERCE_TEXT = /^(add to cart|add to bag|checkout|view cart|cart|order online|order now|buy now|shop now)$/i;
const ASSET = /\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp4|mp3)$/i;

/**
 * Pure: what kind of website the home page shows. A web app lets visitors log in or buy on the site
 * itself; a landing page links to three pages or fewer (an app landing page also links to its app);
 * anything with more pages is a full website.
 */
export function classifySite(html: string, pageUrl: string, appLinks: number): SiteKind {
  const $ = cheerio.load(html);
  const base = new URL(pageUrl);
  const paths = new Set<string>();
  let auth = $('input[type="password"]').length > 0;
  let commerce = false;
  $('a[href], button').each((_, el) => {
    const label = $(el).text().replace(/\s+/g, ' ').trim();
    const href = $(el).attr('href');
    let url: URL | null = null;
    if (href) {
      try {
        url = new URL(href, base);
      } catch {
        url = null;
      }
    }
    const own = url ? url.hostname.replace(/^www\./, '') === base.hostname.replace(/^www\./, '') : !href;
    if (own) {
      if (AUTH_TEXT.test(label) || (url && AUTH_PATH.test(url.pathname))) auth = true;
      if (COMMERCE_TEXT.test(label) || (url && COMMERCE_PATH.test(url.pathname))) commerce = true;
    }
    if (url && own && /^https?:$/.test(url.protocol) && !ASSET.test(url.pathname)) {
      const path = url.pathname.replace(/\/+$/, '') || '/';
      if (path !== '/') paths.add(path.toLowerCase());
    }
  });

  const pages = paths.size;
  const reasons: string[] = [];
  if (auth) reasons.push('Has a login or sign-up on its own site');
  if (commerce) reasons.push('Takes orders or payments on its own site (cart, checkout or online ordering)');
  if (auth || commerce) return { type: 'webapp', reasons, pages };
  if (pages <= 3) {
    reasons.push(pages === 0 ? 'Everything is on one page' : `Only ${pages} other ${pages === 1 ? 'page' : 'pages'} linked from the home page`);
    if (appLinks > 0) reasons.push('Links to its app in the App Store or Google Play');
    return { type: appLinks > 0 ? 'app_landing' : 'landing', reasons, pages };
  }
  reasons.push(`${pages} pages linked from the home page`);
  return { type: 'website', reasons, pages };
}

export interface PageContacts {
  phones: string[];
  whatsappUrls: string[];
  socials: Socials;
  apps: AppLink[];
  /** Same-site pages worth checking for contact details (contact, about, team...) */
  contactPages: string[];
}

const CONTACT_LINK = /(contact|about|team|our-story|get-in-touch|reach-us|find-us|location|impressum|kontakt)/i;

/** Pure: everything except emails and owners that a page reveals about how to reach the business. */
export function extractPageContacts(html: string, pageUrl: string): PageContacts {
  const $ = cheerio.load(html);
  const base = new URL(pageUrl);
  const phones = new Set<string>();
  const whatsapp = new Set<string>();
  const socials: Socials = {};
  const apps = new Map<string, AppLink>();
  const pages = new Set<string>();

  $('a[href]').each((_, el) => {
    const href = ($(el).attr('href') ?? '').trim();
    if (/^tel:/i.test(href)) {
      addPhone(phones, cleanPhone(href));
      return;
    }
    let abs: URL;
    try {
      abs = new URL(href, base);
    } catch {
      return;
    }
    const host = abs.hostname.toLowerCase();
    if (host === 'wa.me' || host === 'api.whatsapp.com' || host === 'wa.link') {
      whatsapp.add(abs.toString());
      const number = host === 'wa.me' ? abs.pathname.slice(1) : (abs.searchParams.get('phone') ?? '');
      addPhone(phones, number ? cleanPhone(number) : null);
      return;
    }
    const app = parseAppLink(abs.toString());
    if (app) {
      apps.set(`${app.store}:${app.appId}`, app);
      return;
    }
    const social = parseSocialLink(abs.toString());
    if (social) {
      socials[social.platform] ??= social.url;
      return;
    }
    const label = $(el).text().replace(/\s+/g, ' ').trim();
    if (abs.host === base.host && (CONTACT_LINK.test(abs.pathname) || (label.length <= 25 && CONTACT_LINK.test(label)))) {
      abs.hash = '';
      abs.search = '';
      pages.add(abs.toString());
    }
  });

  $('script[type="application/ld+json"]').each((_, el) => {
    for (const m of $(el).text().matchAll(/"telephone"\s*:\s*"([^"]+)"/g)) {
      addPhone(phones, cleanPhone(m[1]!));
    }
  });

  return { phones: [...phones].slice(0, 5), whatsappUrls: [...whatsapp].slice(0, 2), socials, apps: [...apps.values()], contactPages: [...pages].slice(0, 6) };
}

const GENERIC_LOCAL = /^(info|contact|hello|hi|sales|office|enquir(y|ies)|inquir(y|ies)|admin|support|help|team|mail|booking|bookings|reservations?|orders?|service|services|care|customercare|marketing|accounts?|billing|hr|jobs|careers|reception|frontdesk|appointments?)$/i;

export type EmailRole = 'owner' | 'generic' | 'other';

/** Pure: owner = address contains the owner's first or last name; generic = info@, sales@...; other = anything else. */
export function emailRole(email: string, owners: OwnerCandidate[]): EmailRole {
  const local = email.split('@')[0]!.toLowerCase();
  const nameParts = owners.flatMap((o) =>
    o.name
      .toLowerCase()
      .replace(/^(dr|mr|mrs|ms|prof)\.?\s+/, '')
      .split(/\s+/)
      .filter((p) => p.length >= 3),
  );
  if (nameParts.some((p) => local.includes(p.replace(/[^a-z]/g, '')))) return 'owner';
  return GENERIC_LOCAL.test(local.replace(/[0-9._-]+$/, '')) ? 'generic' : 'other';
}

/** Pure: puts info@/contact@ first, ignores personal-looking addresses only as a tie-breaker. */
export function rankCandidates(list: Candidate[], siteDomain: string): Candidate[] {
  const score = (c: Candidate) => {
    const [local, domain] = c.email.split('@') as [string, string];
    let s = c.kind === 'verified' ? 40 : c.kind === 'found' ? 30 : 0;
    if (domain === siteDomain || domain.endsWith(`.${siteDomain}`)) s += 20; // belongs to the business itself
    if (GUESS_PREFIXES.includes(local) || ['sales', 'office', 'enquiries', 'enquiry', 'admin', 'support'].includes(local)) s += 5;
    if (c.role === 'owner') s += 15; // the owner's own address reaches the decision maker
    return s;
  };
  return [...list].sort((a, b) => score(b) - score(a));
}

export async function hasMx(domain: string): Promise<boolean> {
  try {
    const records = await dns.resolveMx(domain);
    return records.length > 0;
  } catch {
    return false;
  }
}

export interface ContactResult {
  candidates: Candidate[];
  pagesChecked: string[];
  best: Candidate | null;
  phones: string[];
  whatsappUrls: string[];
  socials: Socials;
  apps: AppLink[];
  owners: OwnerCandidate[];
  /** What kind of website it is (null when the home page could not be read) */
  site: SiteKind | null;
}

const MAX_PAGES = 7;
/** Pages rendered in the browser per lead (rendering is slow, so only the first few). */
const MAX_RENDERED = 3;

/** Pure: true when a page's HTML has almost no text or links, so its content is built by JavaScript. */
export function needsRendering(html: string): boolean {
  const $ = cheerio.load(html);
  $('script, style, noscript, template').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  return text.length < 400 || $('a[href]').length < 5;
}

/** Same page for crawling purposes: ignores "www.", a trailing slash, query and hash. */
const pageKey = (u: string) => {
  const x = new URL(u);
  return `${x.hostname.replace(/^www\./, '')}${x.pathname.replace(/\/+$/, '') || '/'}`.toLowerCase();
};

/**
 * Crawls the home page, the contact/about/team pages it links to and the usual paths for emails,
 * phones, WhatsApp, social profiles, app links and the owner's name. Email guesses (info@...) are
 * added only when nothing was found and the domain can receive mail.
 */
export async function discoverContacts(websiteUrl: string, domain: string): Promise<ContactResult> {
  const origin = new URL(websiteUrl).origin;
  const queue = [`${origin}/`];
  const seen = new Set<string>();
  const found = new Map<string, Candidate>();
  const pagesChecked: string[] = [];
  const phones = new Set<string>();
  const whatsapp = new Set<string>();
  const socials: Socials = {};
  const apps = new Map<string, AppLink>();
  const owners = new Map<string, OwnerCandidate>();

  const mxOk = await hasMx(domain);
  let rendered = 0;
  let homeHtml: string | null = null;
  let homeUrl = `${origin}/`;
  for (let i = 0; i < queue.length && pagesChecked.length < MAX_PAGES; i++) {
    const url = queue[i]!;
    if (seen.has(pageKey(url))) continue;
    seen.add(pageKey(url));
    try {
      // Read the site even with a broken certificate: the audit reports that problem separately.
      const r = await safeFetch(url, { timeoutMs: 12_000, maxBytes: 2 * 1024 * 1024, ignoreTlsErrors: true });
      if (r.status >= 400 || !/html/i.test(r.headers.get('content-type') ?? 'text/html')) continue;
      if (r.url) seen.add(pageKey(r.url)); // a redirect target is not fetched again
      pagesChecked.push(url);
      const page = new URL(url).pathname === '/' ? 'home page' : new URL(url).pathname;
      let html = r.body;
      if (rendered < MAX_RENDERED && needsRendering(html)) {
        rendered++;
        html = await renderPageHtml(r.url || url).catch(() => html);
      }

      for (const { email, where } of extractEmails(html)) {
        if (found.has(email)) continue;
        const own = email.endsWith(`@${domain}`) || email.endsWith(`.${domain}`);
        const label = `${page} (${where === 'mailto' ? 'mailto link' : where === 'footer' ? 'footer' : 'page text'})`;
        // "verified" = found on the site AND its domain really accepts email (MX record exists)
        const domainOk = own ? mxOk : await hasMx(email.split('@')[1]!);
        found.set(email, { email, source: label, kind: domainOk ? 'verified' : 'found' });
      }
      const c = extractPageContacts(html, r.url || url);
      c.phones.forEach((p) => addPhone(phones, p));
      c.whatsappUrls.forEach((w) => whatsapp.add(w));
      for (const [k, v] of Object.entries(c.socials)) socials[k as SocialPlatform] ??= v;
      c.apps.forEach((a) => apps.set(`${a.store}:${a.appId}`, a));
      for (const o of extractOwners(html)) if (!owners.has(o.name.toLowerCase())) owners.set(o.name.toLowerCase(), o);

      if (i === 0) {
        homeHtml = html;
        homeUrl = r.url || url;
        // Pages the home page links to come first, then the usual paths.
        for (const p of [...c.contactPages, ...CONTACT_PATHS.map((x) => `${origin}${x}`)]) if (!queue.some((q) => pageKey(q) === pageKey(p))) queue.push(p);
      }
    } catch (e) {
      if (e instanceof AppError && e.code === 'URL_BLOCKED') throw e;
      // a missing /contact page is normal
    }
  }

  const ownerList = [...owners.values()].sort((a, b) => (a.source === b.source ? 0 : a.source === 'structured data' ? -1 : 1)).slice(0, 3);
  const candidates: Candidate[] = [...found.values()].map((c) => ({ ...c, role: emailRole(c.email, ownerList) }));
  // Guesses (info@, contact@, hello@) are offered only when nothing was found and the domain can receive mail.
  if (candidates.length === 0 && mxOk) {
    for (const p of GUESS_PREFIXES) candidates.push({ email: `${p}@${domain}`, source: 'common pattern, not confirmed', kind: 'guessed', role: 'generic' });
  }
  const ranked = rankCandidates(candidates, domain);
  return {
    candidates: ranked,
    pagesChecked,
    best: ranked[0] ?? null,
    phones: [...phones].slice(0, 5),
    whatsappUrls: [...whatsapp].slice(0, 2),
    socials,
    apps: [...apps.values()],
    owners: ownerList,
    site: homeHtml ? classifySite(homeHtml, homeUrl, apps.size) : null,
  };
}

export interface LeadContactsResult {
  candidates: Candidate[];
  applied: Candidate | null;
  pagesChecked: number;
  phones: string[];
  socials: Socials;
  owner: OwnerCandidate | null;
  apps: AppInfo[];
}

/** Finds contact details for a lead, audits its apps and saves everything. The user's own edits are never overwritten. */
export async function findLeadContacts(userId: Types.ObjectId, leadId: Types.ObjectId): Promise<LeadContactsResult> {
  const lead = await Lead.findOne({ _id: leadId, userId });
  if (!lead) throw AppError.notFound('Lead not found.');
  const domain = lead.domain || extractDomain(lead.websiteUrl);
  lead.contactsStatus = 'running';
  await lead.save();

  let result: ContactResult;
  let apps: AppInfo[];
  try {
    result = await discoverContacts(lead.websiteUrl, domain);
    const country = countryCode(lead.country) ?? 'us';
    const key = (a: { store: string; appId: string }) => `${a.store}:${a.appId}`;
    const rejected = new Set<string>(lead.rejectedApps ?? []);
    const userConfirmed = new Set((lead.apps ?? []).filter((a) => a.confirmedByUser).map(key));
    // Apps the website links to, plus separate apps found in the stores by the business name.
    const linked = result.apps.filter((a) => !rejected.has(key(a))).map((a) => ({ ...a, match: 'linked' as const }));
    const byName = await findAppsByName({ businessName: lead.businessName, domain, country, userId, leadId, skip: new Set([...rejected, ...linked.map(key)]) });
    // An app the owner already confirmed stays confirmed.
    const candidates = [...linked, ...byName].map((a) => (userConfirmed.has(key(a)) ? { ...a, match: 'confirmed' as const, confirmedByUser: true } : a));
    apps = await auditApps(candidates, { country, domain, ai: aiAvailable() ? { userId, leadId } : null });
  } catch (e) {
    await Lead.updateOne({ _id: leadId }, { $set: { contactsStatus: 'failed', contactsCheckedAt: new Date() } });
    throw e;
  }

  lead.emailCandidates = result.candidates as never;
  let applied: Candidate | null = null;
  // Never overwrite an address the user typed by hand.
  if (result.best && (!lead.email || lead.emailSource === 'guessed')) {
    lead.email = result.best.email;
    lead.emailSource = result.best.kind;
    applied = result.best;
  }
  const extraPhones = result.phones.filter((p) => !lead.phone || phoneKey(p) !== phoneKey(lead.phone));
  // The first number becomes the main phone when the lead has none; the rest are "other phones".
  if (!lead.phone && extraPhones[0]) lead.phone = extraPhones.shift()!;
  lead.phones = extraPhones as never;
  if (!lead.whatsappUrl && result.whatsappUrls[0]) lead.whatsappUrl = result.whatsappUrls[0];
  lead.socials = result.socials as never;
  const owner = result.owners[0] ?? null;
  if (owner) {
    lead.ownerName = owner.name;
    lead.ownerTitle = owner.title;
  }
  lead.apps = apps.map((a) => ({ ...a, confirmedByUser: a.confirmedByUser || undefined })) as never;
  if (result.site) {
    lead.siteType = result.site.type;
    lead.siteTypeReasons = result.site.reasons as never;
    lead.sitePages = result.site.pages;
  }
  lead.contactsStatus = 'done';
  lead.contactsCheckedAt = new Date();
  await lead.save();

  if (applied) await logActivity(userId, leadId, 'contact_found', { email: applied.email, kind: applied.kind, source: applied.source }).catch(() => undefined);
  logger.info({ leadId: String(leadId), emails: result.candidates.length, phones: result.phones.length, apps: apps.length }, 'Contact discovery finished');
  return { candidates: result.candidates, applied, pagesChecked: result.pagesChecked.length, phones: result.phones, socials: result.socials, owner, apps };
}

/** The owner confirms that an app found by name is the business's own, or removes it for good. */
export async function decideLeadApp(userId: Types.ObjectId, leadId: Types.ObjectId, input: { store: 'apple' | 'google'; appId: string; decision: 'confirm' | 'reject' }) {
  const lead = await Lead.findOne({ _id: leadId, userId });
  if (!lead) throw AppError.notFound('Lead not found.');
  const app = (lead.apps ?? []).find((a) => a.store === input.store && a.appId === input.appId);
  if (!app) throw AppError.notFound('That app is not on this lead.');
  if (input.decision === 'confirm') {
    app.match = 'confirmed';
    app.confirmedByUser = true;
  } else {
    lead.apps = (lead.apps ?? []).filter((a) => a !== app) as never;
    lead.rejectedApps = [...new Set([...(lead.rejectedApps ?? []), `${input.store}:${input.appId}`])] as never;
  }
  await lead.save();
  return lead.toObject();
}
