import * as cheerio from 'cheerio';
import { safeFetch } from '../lib/http.js';
import { extractDomain } from '../lib/url.js';

/**
 * Many local businesses list a domain that expired and now shows something else: an online
 * casino or game, a parked page, or another company. Before a search result is shown, its
 * website is opened once to make sure it is really about this kind of business.
 */

/** Gambling, games, adult and spam words that a real local business website does not use. */
const SPAM =
  /\b(casino|slots?|slot online|slot gacor|gacor|togel|judi|poker|sportsbook|betting|bet now|jackpot|sbobet|pragmatic play|deposit bonus|bonus deposit|online games?|play games?|free games?|game online|porn|xxx|escort|viagra|cialis|domain (is )?for sale|buy this domain|this domain may be for sale|parked domain)\b/i;

/** Words of a business name that identify it (not its category). */
const NAME_NOISE = new Set(['the', 'and', 'restaurant', 'restaurants', 'cafe', 'clinic', 'hotel', 'shop', 'store', 'center', 'centre', 'services', 'service', 'company', 'pvt', 'ltd', 'limited', 'private', 'llc', 'inc', 'best', 'new']);

const plain = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export interface WebsiteVerdict {
  ok: boolean;
  /** Why a website was rejected, in plain words */
  reason?: string;
}

export interface JudgeInput {
  html: string;
  /** Where the page ended up after redirects */
  finalUrl: string;
  /** The domain the business listing points to */
  domain: string;
  businessName: string;
  /** Short stems of the niche (from nicheStems), e.g. ["rest"] for "restaurant" */
  nicheStems: string[];
}

/** Pure: decides whether a fetched home page really belongs to this business / niche. */
export function judgeWebsite(i: JudgeInput): WebsiteVerdict {
  const $ = cheerio.load(i.html);
  const title = $('title').first().text();
  const meta = $('meta[name="description"]').attr('content') ?? $('meta[property="og:description"]').attr('content') ?? '';
  $('script, style, noscript, template').remove();
  $('body *').prepend(' ').append(' ');
  const body = $('body').text().replace(/\s+/g, ' ').slice(0, 8000);
  const text = `${title} ${meta} ${body}`;

  if (SPAM.test(`${title} ${meta}`) || (SPAM.test(body) && (body.match(new RegExp(SPAM.source, 'gi'))?.length ?? 0) >= 3)) {
    return { ok: false, reason: 'The website shows online games, gambling or spam, not this business (the domain probably changed owner).' };
  }

  const nameWords = plain(i.businessName)
    .split(' ')
    .filter((w) => w.length >= 3 && !NAME_NOISE.has(w));
  const finalDomain = (() => {
    try {
      return extractDomain(i.finalUrl);
    } catch {
      return i.domain;
    }
  })();
  // Only the domain the page really ends on counts: an expired domain still carries the business name.
  const finalDomainText = finalDomain.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const nameInDomain = nameWords.some((w) => finalDomainText.includes(w));

  // Redirected to a different website that does not carry the business name.
  if (finalDomain !== i.domain && !finalDomain.endsWith(`.${i.domain}`) && !i.domain.endsWith(`.${finalDomain}`) && !nameInDomain) {
    const pageText = plain(text);
    if (!nameWords.some((w) => ` ${pageText} `.includes(` ${w} `))) {
      return { ok: false, reason: `The website redirects to ${finalDomain}, another website.` };
    }
  }

  const words = plain(text).split(' ');
  // Too little text to judge (a site built with JavaScript): keep it.
  if (words.length < 40) return { ok: true };

  const hasName = nameInDomain || nameWords.some((w) => words.includes(w));
  const hasNiche = i.nicheStems.length === 0 || words.some((w) => i.nicheStems.some((s) => w.startsWith(s)));
  if (!hasName && !hasNiche) return { ok: false, reason: 'The website is not about this business or its kind of work.' };
  return { ok: true };
}

/** Opens a home page and judges it. A site that cannot be opened is kept: a broken website is itself a lead. */
export async function checkWebsite(websiteUrl: string, input: Omit<JudgeInput, 'html' | 'finalUrl'>): Promise<WebsiteVerdict> {
  try {
    const r = await safeFetch(websiteUrl, { timeoutMs: 9_000, maxBytes: 800 * 1024, ignoreTlsErrors: true });
    if (r.status >= 400 || !/html/i.test(r.headers.get('content-type') ?? 'text/html')) return { ok: true };
    return judgeWebsite({ ...input, html: r.body, finalUrl: r.url || websiteUrl });
  } catch {
    return { ok: true };
  }
}
