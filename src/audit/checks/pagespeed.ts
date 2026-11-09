import { AppError } from '../../lib/errors.js';
import { mapGoogleError } from '../../services/keyTest.service.js';
import type { PageSpeedScores } from '../scoring.js';
import { Collector } from '../types.js';

type Strategy = 'mobile' | 'desktop';

interface LhAudit {
  score: number | null;
  numericValue?: number;
  title?: string;
  details?: { overallSavingsBytes?: number; overallSavingsMs?: number; items?: unknown[] };
}
interface PsiResponse {
  lighthouseResult?: {
    categories?: Record<string, { score: number | null; auditRefs?: { id: string; weight: number }[] }>;
    audits?: Record<string, LhAudit>;
  };
  loadingExperience?: { metrics?: Record<string, { percentile?: number }> };
}

export interface PsiRun {
  strategy: Strategy;
  scores: { performance?: number; accessibility?: number; seo?: number; bestPractices?: number };
  metrics: { lcpMs?: number; cls?: number; tbtMs?: number; inpMs?: number; totalBytes?: number };
  response: PsiResponse;
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? undefined : Math.round(v * 100));

async function fetchPsi(url: string, strategy: Strategy, apiKey?: string): Promise<PsiResponse> {
  const params = new URLSearchParams({ url, strategy });
  for (const c of ['performance', 'accessibility', 'seo', 'best-practices']) params.append('category', c);
  if (apiKey) params.set('key', apiKey);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params}`, {
        signal: AbortSignal.timeout(80_000),
      });
      if (res.ok) return (await res.json()) as PsiResponse;
      const json = (await res.json().catch(() => null)) as { error?: { message?: string; status?: string } } | null;
      // Retry once on Google-side errors, never on quota / key problems
      if (res.status >= 500 && attempt === 0) {
        lastErr = mapGoogleError(res.status, json, 'PageSpeed Insights');
        continue;
      }
      // PSI returns 500 with a message when the tested site itself cannot be loaded
      if (res.status === 500 && /fail|lighthouse|unable/i.test(json?.error?.message ?? '')) {
        throw new AppError(502, 'SITE_UNREACHABLE', `PageSpeed could not load the website: ${json?.error?.message ?? ''}`);
      }
      throw mapGoogleError(res.status, json, 'PageSpeed Insights');
    } catch (e) {
      if (e instanceof AppError && e.code !== 'EXTERNAL_API_ERROR') throw e;
      lastErr = e;
      // Only Google-side 5xx errors are retried; timeouts and network errors are not (too slow).
      if (!(e instanceof AppError)) break;
    }
  }
  throw lastErr instanceof AppError ? lastErr : new AppError(504, 'EXTERNAL_API_ERROR', 'PageSpeed Insights did not respond in time.');
}

export function parsePsi(strategy: Strategy, response: PsiResponse): PsiRun {
  const lh = response.lighthouseResult;
  const cats = lh?.categories ?? {};
  const audits = lh?.audits ?? {};
  return {
    strategy,
    response,
    scores: {
      performance: pct(cats.performance?.score),
      accessibility: pct(cats.accessibility?.score),
      seo: pct(cats.seo?.score),
      bestPractices: pct(cats['best-practices']?.score),
    },
    metrics: {
      lcpMs: audits['largest-contentful-paint']?.numericValue,
      cls: audits['cumulative-layout-shift']?.numericValue,
      tbtMs: audits['total-blocking-time']?.numericValue,
      inpMs: response.loadingExperience?.metrics?.INTERACTION_TO_NEXT_PAINT?.percentile,
      totalBytes: audits['total-byte-weight']?.numericValue,
    },
  };
}

const KB = 1024;
const MB = 1024 * 1024;

/** Turns parsed PageSpeed data into issues. Pure and unit-tested. */
export function evaluatePsi(c: Collector, run: PsiRun, url: string): void {
  const { strategy, scores, metrics, response } = run;
  const audits = response.lighthouseResult?.audits ?? {};
  const label = strategy === 'mobile' ? 'mobile' : 'desktop';
  const id = (name: string) => `performance.${strategy}.${name}`;

  if (scores.performance !== undefined) {
    const s = scores.performance;
    c.check(s >= 90, id('score'), 'performance', () => ({
      checkId: id('score'),
      category: 'performance',
      severity: s < 50 ? 'critical' : 'warning',
      title: `Poor ${label} performance score (${s}/100)`,
      evidence: { url, value: `${s}/100 (Google PageSpeed, ${label})` },
      fixHint: 'Compress images, remove unused scripts, enable caching and use a faster host or CDN.',
      impact: 'Slow pages lose visitors and rank lower on Google.',
    }));
  } else {
    c.skip(id('score'), 'performance', 'PageSpeed returned no performance score.');
  }

  if (metrics.lcpMs !== undefined) {
    const lcp = metrics.lcpMs;
    c.check(lcp <= 2500, id('lcp'), 'performance', () => ({
      checkId: id('lcp'),
      category: 'performance',
      severity: lcp > 4000 ? 'critical' : 'warning',
      title: `Main content appears slowly on ${label} (LCP ${(lcp / 1000).toFixed(1)} s)`,
      evidence: { url, value: `LCP ${Math.round(lcp)} ms (good is under 2500 ms)` },
      fixHint: 'Optimize the largest image or heading on the page, preload it and reduce server response time.',
      impact: 'Visitors wait for the page to look ready; Google uses this speed in rankings.',
    }));
  }

  if (metrics.cls !== undefined) {
    const cls = metrics.cls;
    c.check(cls <= 0.1, id('cls'), 'performance', () => ({
      checkId: id('cls'),
      category: 'performance',
      severity: cls > 0.25 ? 'critical' : 'warning',
      title: `Page layout jumps while loading on ${label} (CLS ${cls.toFixed(2)})`,
      evidence: { url, value: `CLS ${cls.toFixed(3)} (good is under 0.1)` },
      fixHint: 'Set width and height on images and embeds, and reserve space for ads and banners.',
      impact: 'Content that shifts causes accidental taps and a poor impression.',
    }));
  }

  // INP comes from real-user data and is only present for sites with enough traffic.
  if (metrics.inpMs !== undefined) {
    const inp = metrics.inpMs;
    c.check(inp <= 200, id('inp'), 'performance', () => ({
      checkId: id('inp'),
      category: 'performance',
      severity: inp > 500 ? 'critical' : 'warning',
      title: `Slow response to taps and clicks (INP ${Math.round(inp)} ms)`,
      evidence: { url, value: `INP ${Math.round(inp)} ms (good is under 200 ms), real-user data` },
      fixHint: 'Reduce heavy JavaScript running on the main thread.',
      impact: 'The site feels sluggish when people interact with it.',
    }));
  } else if (strategy === 'mobile') {
    c.skip(id('inp'), 'performance', 'Not enough real-user data from Google to measure INP for this site.');
  }

  if (metrics.totalBytes !== undefined && strategy === 'mobile') {
    const bytes = metrics.totalBytes;
    c.check(bytes <= 2 * MB, id('page_weight'), 'performance', () => ({
      checkId: id('page_weight'),
      category: 'performance',
      severity: bytes > 5 * MB ? 'critical' : 'warning',
      title: `Page is very heavy (${(bytes / MB).toFixed(1)} MB)`,
      evidence: { url, value: `${(bytes / MB).toFixed(2)} MB total transfer size` },
      fixHint: 'Compress images, use modern formats such as WebP and remove unneeded libraries.',
      impact: 'Heavy pages are slow on mobile data and cost visitors money.',
    }));
  }

  if (strategy === 'mobile') {
    const img = audits['uses-optimized-images'];
    const imgSavings = img?.details?.overallSavingsBytes ?? 0;
    if (img) {
      c.check(!(img.score !== null && img.score < 1 && imgSavings > 100 * KB), id('images'), 'performance', () => ({
        checkId: id('images'),
        category: 'performance',
        severity: 'warning',
        title: 'Images are not compressed',
        evidence: { url, value: `About ${Math.round(imgSavings / KB)} KB could be saved by compressing images` },
        fixHint: 'Compress images (or convert to WebP/AVIF) before uploading them.',
        impact: 'Oversized images are the most common reason for slow pages.',
      }));
    }

    const comp = audits['uses-text-compression'];
    if (comp) {
      c.check(!(comp.score !== null && comp.score < 1 && (comp.details?.overallSavingsBytes ?? 0) > 20 * KB), id('compression'), 'performance', () => ({
        checkId: id('compression'),
        category: 'performance',
        severity: 'warning',
        title: 'Text files are sent without compression',
        evidence: { url, value: `About ${Math.round((comp.details?.overallSavingsBytes ?? 0) / KB)} KB could be saved with gzip/brotli` },
        fixHint: 'Enable gzip or brotli compression on the web server.',
        impact: 'More data is downloaded than necessary, slowing every page.',
      }));
    }

    const blocking = audits['render-blocking-resources'];
    if (blocking) {
      const items = blocking.details?.items?.length ?? 0;
      const ms = blocking.details?.overallSavingsMs ?? 0;
      c.check(!(blocking.score !== null && blocking.score < 1 && items >= 2 && ms >= 300), id('render_blocking'), 'performance', () => ({
        checkId: id('render_blocking'),
        category: 'performance',
        severity: 'warning',
        title: `${items} scripts or stylesheets block the page from showing`,
        evidence: { url, value: `${items} render-blocking files, about ${Math.round(ms)} ms could be saved` },
        fixHint: 'Defer non-critical JavaScript and inline or preload critical CSS.',
        impact: 'Visitors stare at a blank screen while these files load.',
      }));
    }
  }

  // Accessibility is scored once (the result is the same for both strategies)
  if (strategy === 'mobile' && scores.accessibility !== undefined) {
    const a = scores.accessibility;
    const refs = response.lighthouseResult?.categories?.accessibility?.auditRefs ?? [];
    const failing = refs
      .filter((r) => r.weight > 0 && audits[r.id]?.score !== null && (audits[r.id]?.score ?? 1) < 1)
      .map((r) => audits[r.id]?.title)
      .filter((t): t is string => !!t)
      .slice(0, 5);
    c.check(a >= 90, 'accessibility.score', 'accessibility', () => ({
      checkId: 'accessibility.score',
      category: 'accessibility',
      severity: a < 50 ? 'critical' : 'warning',
      title: `Accessibility problems (score ${a}/100)`,
      evidence: { url, value: { score: `${a}/100`, failingChecks: failing } },
      fixHint: 'Fix contrast, add labels and alt text, and make sure everything works with a keyboard.',
      impact: 'People with disabilities cannot use the site properly, and accessibility rules (such as ADA/EAA) may apply.',
    }));
  }
}

export interface PageSpeedResult {
  collector: Collector;
  scores: PageSpeedScores;
  runs: PsiRun[];
}

/** Runs mobile and desktop PageSpeed in parallel. Failures become skipped checks, never problems. */
export async function checkPageSpeed(url: string, apiKey: string | null): Promise<PageSpeedResult> {
  const c = new Collector();
  const settled = await Promise.allSettled([
    fetchPsi(url, 'mobile', apiKey ?? undefined),
    fetchPsi(url, 'desktop', apiKey ?? undefined),
  ]);
  const runs: PsiRun[] = [];
  const strategies: Strategy[] = ['mobile', 'desktop'];
  settled.forEach((s, i) => {
    const strategy = strategies[i]!;
    if (s.status === 'fulfilled') {
      const run = parsePsi(strategy, s.value);
      runs.push(run);
      evaluatePsi(c, run, url);
    } else {
      const reason = s.reason instanceof AppError ? s.reason.message : 'PageSpeed Insights failed.';
      const hint = s.reason instanceof AppError && s.reason.code === 'QUOTA_EXCEEDED' && !apiKey ? ' Add a PageSpeed API key in Settings for a higher quota.' : '';
      c.skip(`performance.${strategy}.score`, 'performance', reason + hint);
      if (strategy === 'mobile') c.skip('accessibility.score', 'accessibility', reason + hint);
    }
  });
  const mobile = runs.find((r) => r.strategy === 'mobile');
  const desktop = runs.find((r) => r.strategy === 'desktop');
  return {
    collector: c,
    runs,
    scores: {
      mobilePerformance: mobile?.scores.performance,
      desktopPerformance: desktop?.scores.performance,
      accessibility: mobile?.scores.accessibility,
    },
  };
}
