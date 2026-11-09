import { AppError } from '../../lib/errors.js';
import { safeFetch } from '../../lib/http.js';
import { parseRobots, type RobotsRules } from '../../lib/robots.js';
import { extractDomain } from '../../lib/url.js';
import { analyzeHtml, isCrawlableUrl, resolveLink } from '../html.js';
import type { PageAnalysis } from '../types.js';
import type { HomePage } from './availability.js';

export interface CrawlPage extends PageAnalysis {
  status: number;
  bytes: number;
  timeMs: number;
  isHtml: boolean;
  linkedFrom?: string;
}

export interface BrokenLink {
  url: string;
  status?: number;
  error?: string;
  foundOn: string;
}

export interface CrawlResult {
  pages: CrawlPage[];
  brokenInternal: BrokenLink[];
  brokenExternal: BrokenLink[];
  externalChecked: number;
  skippedByRobots: number;
  reachedPageLimit: boolean;
  deadlineHit: boolean;
}

export const MAX_PAGES = 30;
const SKIP_EXTERNAL = /(^|\.)(facebook|instagram|linkedin|twitter|x|tiktok|pinterest|youtube|youtu|wa|t|whatsapp|google|goo|bit|maps\.app\.goo)\.(com|me|gl|ly|be|gl)$/i;

function normalizeKey(url: string): string {
  const u = new URL(url);
  u.hash = '';
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
  return u.toString();
}

export interface CrawlOptions {
  maxPages?: number;
  /** Stop fetching new pages after this many ms */
  deadlineMs?: number;
  maxExternalChecks?: number;
  robots?: RobotsRules | null;
  /** The site's certificate is invalid; still crawl it (the certificate problem is reported separately) */
  ignoreTlsErrors?: boolean;
}

/**
 * Crawls up to 30 internal pages breadth-first (1 request/second/domain, robots.txt respected),
 * then checks a sample of external links. Read-only: never submits forms.
 */
export async function crawlSite(home: HomePage, opts: CrawlOptions = {}): Promise<CrawlResult> {
  const maxPages = opts.maxPages ?? MAX_PAGES;
  const deadline = Date.now() + (opts.deadlineMs ?? 40_000);
  const robots = opts.robots ?? null;
  const siteDomain = extractDomain(home.url);

  const pages: CrawlPage[] = [];
  const brokenInternal: BrokenLink[] = [];
  const externalFoundOn = new Map<string, string>();
  const visited = new Set<string>([normalizeKey(home.url)]);
  let skippedByRobots = 0;
  let reachedPageLimit = false;
  let deadlineHit = false;

  const homeAnalysis = analyzeHtml(home.html, home.url);
  pages.push({ ...homeAnalysis, status: home.status, bytes: home.bytes, timeMs: home.timeMs, isHtml: true });

  const queue: { url: string; from: string }[] = [];
  const enqueue = (analysis: PageAnalysis) => {
    for (const link of analysis.internalLinks) {
      const key = normalizeKey(link);
      if (visited.has(key)) continue;
      visited.add(key);
      queue.push({ url: link, from: analysis.url });
    }
    for (const ext of analysis.externalLinks) if (!externalFoundOn.has(ext)) externalFoundOn.set(ext, analysis.url);
  };
  enqueue(homeAnalysis);

  while (queue.length > 0) {
    if (pages.length >= maxPages) {
      reachedPageLimit = true;
      break;
    }
    if (Date.now() > deadline) {
      deadlineHit = true;
      break;
    }
    const next = queue.shift()!;
    const u = new URL(next.url);
    if (robots && !robots.isAllowed(u.pathname + u.search)) {
      skippedByRobots++;
      continue;
    }
    try {
      const r = await safeFetch(next.url, { timeoutMs: 12_000, ignoreTlsErrors: opts.ignoreTlsErrors });
      const finalDomain = extractDomain(r.url);
      const contentType = r.headers.get('content-type') ?? '';
      const isHtml = /html|xml/i.test(contentType) || (contentType === '' && /<html/i.test(r.body.slice(0, 2000)));
      if (r.status >= 400) {
        brokenInternal.push({ url: next.url, status: r.status, foundOn: next.from });
        continue;
      }
      if (finalDomain !== siteDomain || !isHtml) continue; // redirected away or not a page
      const analysis = analyzeHtml(r.body, r.url);
      pages.push({ ...analysis, status: r.status, bytes: r.bytes, timeMs: r.timeMs, isHtml, linkedFrom: next.from });
      enqueue(analysis);
    } catch (e) {
      if (e instanceof AppError && e.code === 'URL_BLOCKED') continue;
      const detail = e instanceof AppError ? ((e.details as { code?: string } | undefined)?.code ?? e.message) : 'error';
      // Timeouts of a single page are not proof of a broken link; only DNS/refused errors are.
      if (detail === 'DNS' || detail === 'REFUSED') brokenInternal.push({ url: next.url, error: detail, foundOn: next.from });
    }
  }

  const { broken: brokenExternal, checked: externalChecked } = await checkExternalLinks(
    externalFoundOn,
    opts.maxExternalChecks ?? 20,
    deadline + 15_000,
  );

  return { pages, brokenInternal, brokenExternal, externalChecked, skippedByRobots, reachedPageLimit, deadlineHit };
}

async function checkExternalLinks(
  found: Map<string, string>,
  max: number,
  until: number,
): Promise<{ broken: BrokenLink[]; checked: number }> {
  const candidates = [...found.entries()]
    .filter(([url]) => {
      try {
        return !SKIP_EXTERNAL.test(new URL(url).hostname) && isCrawlableUrl(new URL(url));
      } catch {
        return false;
      }
    })
    .slice(0, max);
  const broken: BrokenLink[] = [];
  let checked = 0;
  let index = 0;

  const worker = async () => {
    while (index < candidates.length && Date.now() < until) {
      const [url, foundOn] = candidates[index++]!;
      try {
        let r = await safeFetch(url, { method: 'HEAD', timeoutMs: 8_000 });
        if (r.status === 405 || r.status === 501 || r.status === 403) r = await safeFetch(url, { timeoutMs: 8_000, maxBytes: 64 * 1024 });
        checked++;
        if (r.status === 404 || r.status === 410) broken.push({ url, status: r.status, foundOn });
      } catch (e) {
        if (e instanceof AppError && e.code === 'URL_BLOCKED') continue;
        checked++;
        const code = e instanceof AppError ? (e.details as { code?: string } | undefined)?.code : undefined;
        if (code === 'DNS') broken.push({ url, error: 'Domain does not exist', foundOn });
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  return { broken, checked };
}

export interface SiteFiles {
  robots: { found: boolean; status: number | null; blocksAll: boolean; sitemaps: string[]; rules: RobotsRules | null; url: string };
  sitemap: { found: boolean; url: string; urlCount: number } | null;
}

const looksLikeHtml = (body: string) => /<(!doctype html|html|head|body)/i.test(body.slice(0, 1000));

/** Fetches robots.txt and sitemap.xml (soft-404 HTML pages do not count as found). */
export async function fetchSiteFiles(homeUrl: string, botName: string, ignoreTlsErrors = false): Promise<SiteFiles> {
  const origin = new URL(homeUrl).origin;
  const robotsUrl = `${origin}/robots.txt`;
  const out: SiteFiles = {
    robots: { found: false, status: null, blocksAll: false, sitemaps: [], rules: null, url: robotsUrl },
    sitemap: null,
  };

  try {
    const r = await safeFetch(robotsUrl, { timeoutMs: 10_000, maxBytes: 512 * 1024, ignoreTlsErrors });
    out.robots.status = r.status;
    if (r.status === 200 && !looksLikeHtml(r.body)) {
      const rules = parseRobots(r.body, botName);
      out.robots = { ...out.robots, found: true, rules, sitemaps: rules.sitemaps, blocksAll: !rules.isAllowed('/') };
    }
  } catch {
    // robots.txt unreachable: treated as "not found" status null
  }

  const sitemapUrls = [...out.robots.sitemaps.slice(0, 2), `${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`];
  for (const url of [...new Set(sitemapUrls)]) {
    try {
      resolveLink(url, origin);
      const r = await safeFetch(url, { timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024, ignoreTlsErrors });
      if (r.status === 200 && /<(urlset|sitemapindex)/i.test(r.body)) {
        out.sitemap = { found: true, url, urlCount: (r.body.match(/<loc>/gi) ?? []).length };
        break;
      }
    } catch {
      // try next candidate
    }
  }
  if (!out.sitemap) out.sitemap = { found: false, url: `${origin}/sitemap.xml`, urlCount: 0 };
  return out;
}
