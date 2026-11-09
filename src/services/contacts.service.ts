import dns from 'node:dns/promises';
import * as cheerio from 'cheerio';
import type { Types } from 'mongoose';
import { AppError } from '../lib/errors.js';
import { safeFetch } from '../lib/http.js';
import { logger } from '../lib/logger.js';
import { extractDomain } from '../lib/url.js';
import { Lead } from '../models/lead.js';
import { logActivity } from './activity.service.js';

export type Candidate = { email: string; source: string; kind: 'found' | 'verified' | 'guessed' };

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const IMAGE_LIKE = /\.(png|jpe?g|gif|webp|svg|ico|css|js)$/i;
const JUNK_LOCAL = /^(example|test|you|your|name|email|user|username|someone|john|jane|sentry|wix|wixpress|noreply|no-reply|donotreply|do-not-reply|mailer-daemon|postmaster)$/i;
const JUNK_DOMAINS = /(^|\.)(example\.(com|org)|sentry\.io|wixpress\.com|domain\.com|email\.com|yourdomain\.com|mysite\.com)$/i;
const GUESS_PREFIXES = ['info', 'contact', 'hello'];
const CONTACT_PATHS = ['/contact', '/contact-us', '/about', '/about-us'];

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
  const footerText = $('footer').text();
  for (const m of footerText.match(EMAIL_RE) ?? []) add(m, 'footer');
  // de-obfuscate "name [at] domain [dot] com"
  const bodyText = $('body').text().replace(/\s*[\[(]\s*at\s*[\])]\s*/gi, '@').replace(/\s*[\[(]\s*dot\s*[\])]\s*/gi, '.');
  for (const m of bodyText.match(EMAIL_RE) ?? []) add(m, 'text');
  return [...out].map(([email, where]) => ({ email, where }));
}

/** Pure: puts info@/contact@ first, ignores personal-looking addresses only as a tie-breaker. */
export function rankCandidates(list: Candidate[], siteDomain: string): Candidate[] {
  const score = (c: Candidate) => {
    const [local, domain] = c.email.split('@') as [string, string];
    let s = c.kind === 'verified' ? 40 : c.kind === 'found' ? 30 : 0;
    if (domain === siteDomain || domain.endsWith(`.${siteDomain}`)) s += 20; // belongs to the business itself
    if (GUESS_PREFIXES.includes(local) || ['sales', 'office', 'enquiries', 'enquiry', 'admin', 'support'].includes(local)) s += 5;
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
}

/** Crawls the home, /contact and /about pages for addresses, then adds guesses only if the domain can receive mail. */
export async function discoverContacts(websiteUrl: string, domain: string): Promise<ContactResult> {
  const origin = new URL(websiteUrl).origin;
  const urls = [`${origin}/`, ...CONTACT_PATHS.map((p) => `${origin}${p}`)];
  const found = new Map<string, Candidate>();
  const pagesChecked: string[] = [];

  const mxOk = await hasMx(domain);
  for (const url of urls) {
    try {
      const r = await safeFetch(url, { timeoutMs: 12_000, maxBytes: 2 * 1024 * 1024 });
      if (r.status >= 400 || !/html/i.test(r.headers.get('content-type') ?? 'text/html')) continue;
      pagesChecked.push(url);
      for (const { email, where } of extractEmails(r.body)) {
        if (found.has(email)) continue;
        const own = email.endsWith(`@${domain}`) || email.endsWith(`.${domain}`);
        const label = `${new URL(url).pathname === '/' ? 'home page' : new URL(url).pathname} (${where === 'mailto' ? 'mailto link' : where === 'footer' ? 'footer' : 'page text'})`;
        // "verified" = found on the site AND its domain really accepts email (MX record exists)
        const domainOk = own ? mxOk : await hasMx(email.split('@')[1]!);
        found.set(email, { email, source: label, kind: domainOk ? 'verified' : 'found' });
      }
    } catch (e) {
      if (e instanceof AppError && e.code === 'URL_BLOCKED') throw e;
      // a missing /contact page is normal
    }
  }

  const candidates: Candidate[] = [...found.values()];
  // Guesses (info@, contact@, hello@) are offered only when nothing was found and the domain can receive mail.
  if (candidates.length === 0 && mxOk) {
    for (const p of GUESS_PREFIXES) candidates.push({ email: `${p}@${domain}`, source: 'common pattern, not confirmed', kind: 'guessed' });
  }
  const ranked = rankCandidates(candidates, domain);
  return { candidates: ranked, pagesChecked, best: ranked[0] ?? null };
}

/** Finds contact addresses for a lead and saves the best one when the lead has no email yet. */
export async function findLeadContacts(userId: Types.ObjectId, leadId: Types.ObjectId): Promise<{ candidates: Candidate[]; applied: Candidate | null; pagesChecked: number }> {
  const lead = await Lead.findOne({ _id: leadId, userId });
  if (!lead) throw AppError.notFound('Lead not found.');
  const domain = lead.domain || extractDomain(lead.websiteUrl);
  const result = await discoverContacts(lead.websiteUrl, domain);

  lead.emailCandidates = result.candidates as never;
  let applied: Candidate | null = null;
  // Never overwrite an address the user typed by hand.
  if (result.best && (!lead.email || lead.emailSource === 'guessed')) {
    lead.email = result.best.email;
    lead.emailSource = result.best.kind;
    applied = result.best;
  }
  await lead.save();
  if (applied) await logActivity(userId, leadId, 'contact_found', { email: applied.email, kind: applied.kind, source: applied.source }).catch(() => undefined);
  logger.info({ leadId: String(leadId), found: result.candidates.length }, 'Contact discovery finished');
  return { candidates: result.candidates, applied, pagesChecked: result.pagesChecked.length };
}
