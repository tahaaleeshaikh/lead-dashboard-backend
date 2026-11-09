import * as cheerio from 'cheerio';
import { extractDomain } from '../lib/url.js';
import type { PageAnalysis } from './types.js';

const SKIP_EXTENSIONS = /\.(pdf|jpe?g|png|gif|webp|svg|ico|zip|rar|7z|mp3|mp4|mov|avi|docx?|xlsx?|pptx?|css|js|xml|json|woff2?|ttf)(\?|$)/i;

/** Resolves a link against the page URL. Returns null for mailto:, tel:, javascript:, anchors etc. */
export function resolveLink(href: string | undefined, base: string): URL | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || /^(mailto|tel|javascript|sms|data|whatsapp):/i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

export function isCrawlableUrl(url: URL): boolean {
  return !SKIP_EXTENSIONS.test(url.pathname + url.search);
}

/** Pure HTML analysis (no network). Used by the crawler and unit-tested with fixtures. */
export function analyzeHtml(html: string, pageUrl: string): PageAnalysis {
  const $ = cheerio.load(html);
  const pageDomain = safeDomain(pageUrl);
  const isHttps = pageUrl.startsWith('https:');

  const internal = new Set<string>();
  const external = new Set<string>();
  $('a[href]').each((_, el) => {
    const url = resolveLink($(el).attr('href'), pageUrl);
    if (!url) return;
    if (safeDomain(url.toString()) === pageDomain) {
      if (isCrawlableUrl(url)) internal.add(url.toString());
    } else {
      external.add(url.toString());
    }
  });

  const mixedActive = new Set<string>();
  const mixedPassive = new Set<string>();
  if (isHttps) {
    const grab = (selector: string, attr: string, into: Set<string>) =>
      $(selector).each((_, el) => {
        const v = $(el).attr(attr)?.trim();
        if (v && /^http:\/\//i.test(v)) into.add(v);
      });
    grab('script[src]', 'src', mixedActive);
    grab('link[rel~="stylesheet"][href]', 'href', mixedActive);
    grab('iframe[src]', 'src', mixedActive);
    grab('img[src]', 'src', mixedPassive);
    grab('video[src], audio[src], source[src]', 'src', mixedPassive);
  }

  const imgs = $('img');
  let missingAlt = 0;
  imgs.each((_, el) => {
    // An empty alt="" is valid (decorative); a missing alt attribute is the problem.
    if ($(el).attr('alt') === undefined) missingAlt++;
  });

  return {
    url: pageUrl,
    title: $('head > title').first().text().replace(/\s+/g, ' ').trim() || $('title').first().text().replace(/\s+/g, ' ').trim(),
    metaDescription: ($('meta[name="description" i]').attr('content') ?? '').trim(),
    h1Count: $('h1').length,
    canonical: ($('link[rel="canonical" i]').attr('href') ?? '').trim(),
    metaRobots: ($('meta[name="robots" i]').attr('content') ?? '').trim().toLowerCase(),
    hasViewportMeta: $('meta[name="viewport" i]').length > 0,
    imgCount: imgs.length,
    imgMissingAlt: missingAlt,
    jsonLdCount: $('script[type="application/ld+json"]').length,
    hasMicrodata: $('[itemscope]').length > 0,
    internalLinks: [...internal],
    externalLinks: [...external],
    mixedActive: [...mixedActive],
    mixedPassive: [...mixedPassive],
    hasOgImage: $('meta[property="og:image"]').length > 0,
  };
}

function safeDomain(url: string): string {
  try {
    return extractDomain(url);
  } catch {
    return '';
  }
}

/** Visible text of a page, used to detect parked or expired domains. */
export function visibleText(html: string): string {
  const $ = cheerio.load(html);
  $('script, style, noscript').remove();
  return $('body').text().replace(/\s+/g, ' ').trim();
}
