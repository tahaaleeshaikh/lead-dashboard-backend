import { describe, expect, it } from 'vitest';
import { looksParked } from '../src/audit/checks/availability.js';
import { evaluateMobile, evaluateRuntime } from '../src/audit/checks/browser.js';
import type { CrawlPage, CrawlResult, SiteFiles } from '../src/audit/checks/crawl.js';
import { evaluatePsi, parsePsi } from '../src/audit/checks/pagespeed.js';
import { evaluateLinks, evaluateSeo } from '../src/audit/checks/seo.js';
import { evaluateCertificate, evaluateHeaders, evaluateMixedContent } from '../src/audit/checks/security.js';
import { analyzeHtml } from '../src/audit/html.js';
import { Collector, type PageAnalysis } from '../src/audit/types.js';

// ---------- fixtures (saved HTML) ----------
const GOOD_HTML = `<!doctype html><html><head>
  <title>Smile Dental Clinic | Family Dentist in Lahore</title>
  <meta name="description" content="Gentle family dentistry in Lahore: check-ups, whitening, implants and emergency care. Book online today.">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta property="og:image" content="/og.jpg">
  <link rel="canonical" href="https://smile.example/">
  <script type="application/ld+json">{"@type":"Dentist"}</script>
</head><body>
  <h1>Welcome to Smile Dental</h1>
  <img src="/a.jpg" alt="Our clinic"><img src="/b.jpg" alt="">
  <a href="/about">About</a> <a href="/contact#form">Contact</a> <a href="https://other.example/x">Partner</a>
  <a href="mailto:a@b.c">mail</a> <a href="tel:123">tel</a> <a href="/brochure.pdf">pdf</a> <a href="#top">top</a>
</body></html>`;

const BAD_HTML = `<html><head></head><body>
  <h1>One</h1><h1>Two</h1>
  <img src="/1.jpg"><img src="/2.jpg"><img src="/3.jpg" alt="ok"><img src="/4.jpg"><img src="/5.jpg"><img src="/6.jpg">
  <script src="http://cdn.example/app.js"></script>
  <link rel="stylesheet" href="http://cdn.example/site.css">
  <img src="http://cdn.example/logo.png">
  <meta name="robots" content="NOINDEX, follow">
</body></html>`;

describe('analyzeHtml', () => {
  it('extracts SEO data from a good page', () => {
    const a = analyzeHtml(GOOD_HTML, 'https://smile.example/');
    expect(a.title).toBe('Smile Dental Clinic | Family Dentist in Lahore');
    expect(a.metaDescription).toMatch(/^Gentle family dentistry/);
    expect(a.h1Count).toBe(1);
    expect(a.canonical).toBe('https://smile.example/');
    expect(a.hasViewportMeta).toBe(true);
    expect(a.jsonLdCount).toBe(1);
    expect(a.hasOgImage).toBe(true);
    expect(a.imgCount).toBe(2);
    expect(a.imgMissingAlt).toBe(0); // alt="" is valid (decorative)
  });

  it('collects internal and external links, skipping mailto, tel, anchors and files', () => {
    const a = analyzeHtml(GOOD_HTML, 'https://smile.example/');
    expect(a.internalLinks.sort()).toEqual(['https://smile.example/about', 'https://smile.example/contact']);
    expect(a.externalLinks).toEqual(['https://other.example/x']);
  });

  it('finds problems on a bad page', () => {
    const a = analyzeHtml(BAD_HTML, 'https://bad.example/');
    expect(a.title).toBe('');
    expect(a.h1Count).toBe(2);
    expect(a.imgMissingAlt).toBe(6); // 7 images, only one has alt text
    expect(a.mixedActive).toEqual(['http://cdn.example/app.js', 'http://cdn.example/site.css']);
    expect(a.mixedPassive).toEqual(['http://cdn.example/logo.png']);
  });

  it('does not report mixed content on an http page', () => {
    expect(analyzeHtml(BAD_HTML, 'http://bad.example/').mixedActive).toEqual([]);
  });
});

describe('parked domain detection', () => {
  it('flags a parking page', () => {
    expect(looksParked('<html><body><h1>mybiz.com</h1><p>This domain is for sale. Buy this domain today.</p></body></html>')).not.toBeNull();
  });
  it('does not flag a normal small page', () => {
    expect(looksParked('<html><body><h1>Joe Plumbing</h1><p>Call us for fast repairs.</p></body></html>')).toBeNull();
  });
});

// ---------- helpers ----------
const page = (over: Partial<CrawlPage> = {}): CrawlPage => ({
  ...(analyzeHtml(GOOD_HTML, 'https://smile.example/') as PageAnalysis),
  status: 200,
  bytes: 1000,
  timeMs: 100,
  isHtml: true,
  ...over,
});
const crawlOf = (pages: CrawlPage[], extra: Partial<CrawlResult> = {}): CrawlResult => ({
  pages,
  brokenInternal: [],
  brokenExternal: [],
  externalChecked: 3,
  skippedByRobots: 0,
  reachedPageLimit: false,
  deadlineHit: false,
  ...extra,
});
const goodFiles: SiteFiles = {
  robots: { found: true, status: 200, blocksAll: false, sitemaps: [], rules: null, url: 'https://smile.example/robots.txt' },
  sitemap: { found: true, url: 'https://smile.example/sitemap.xml', urlCount: 10 },
};
const failedIds = (c: Collector) => c.checks.filter((x) => x.status === 'failed').map((x) => x.checkId);

describe('SEO checks', () => {
  it('passes a healthy site with no issues', () => {
    const c = new Collector();
    const home = page();
    evaluateSeo(c, home, crawlOf([home, page({ url: 'https://smile.example/about', title: 'About us', metaDescription: 'About the team' })]), goodFiles);
    expect(c.issues).toEqual([]);
    expect(c.checks.every((x) => x.status !== 'failed')).toBe(true);
  });

  it('reports missing title, meta description, H1, canonical, noindex and structured data with evidence', () => {
    const c = new Collector();
    const bad = analyzeHtml(BAD_HTML, 'https://bad.example/');
    const home = page({ ...bad, h1Count: 0 });
    evaluateSeo(c, home, crawlOf([home]), { ...goodFiles, sitemap: { found: false, url: 'https://bad.example/sitemap.xml', urlCount: 0 } });
    expect(failedIds(c)).toEqual(
      expect.arrayContaining(['seo.title', 'seo.meta_description', 'seo.h1', 'seo.canonical', 'seo.indexability', 'seo.image_alt', 'seo.structured_data', 'seo.sitemap']),
    );
    const title = c.issues.find((i) => i.checkId === 'seo.title')!;
    expect(title.severity).toBe('critical');
    expect(title.evidence.url).toBe('https://bad.example/');
    expect(title.evidence.value).toBeDefined();
    expect(c.issues.find((i) => i.checkId === 'seo.indexability')!.severity).toBe('critical');
  });

  it('flags an over-long title and duplicate titles across pages', () => {
    const c = new Collector();
    const home = page({ title: 'x'.repeat(80) });
    const a = page({ url: 'https://smile.example/a', title: 'Same' });
    const b = page({ url: 'https://smile.example/b', title: 'same' });
    evaluateSeo(c, home, crawlOf([home, a, b]), goodFiles);
    expect(c.issues.find((i) => i.checkId === 'seo.title')!.title).toMatch(/too long/);
    expect(failedIds(c)).toContain('seo.duplicate_titles');
  });

  it('detects noindex from the X-Robots-Tag header', () => {
    const c = new Collector();
    const home = page();
    evaluateSeo(c, home, crawlOf([home]), goodFiles, new Headers({ 'x-robots-tag': 'noindex' }));
    expect(failedIds(c)).toContain('seo.indexability');
  });

  it('flags robots.txt that blocks everything as critical, and skips when robots could not be fetched', () => {
    const c1 = new Collector();
    const home = page();
    evaluateSeo(c1, home, crawlOf([home]), { ...goodFiles, robots: { ...goodFiles.robots, blocksAll: true } });
    expect(c1.issues.find((i) => i.checkId === 'seo.robots')!.severity).toBe('critical');

    const c2 = new Collector();
    evaluateSeo(c2, home, crawlOf([home]), { ...goodFiles, robots: { ...goodFiles.robots, found: false, status: null } });
    expect(c2.checks.find((x) => x.checkId === 'seo.robots')!.status).toBe('skipped');
    expect(c2.issues.find((i) => i.checkId === 'seo.robots')).toBeUndefined();
  });
});

describe('link checks', () => {
  it('reports broken internal and external links with evidence', () => {
    const c = new Collector();
    evaluateLinks(
      c,
      crawlOf([page()], {
        brokenInternal: [{ url: 'https://smile.example/old', status: 404, foundOn: 'https://smile.example/' }],
        brokenExternal: [{ url: 'https://gone.example/', error: 'Domain does not exist', foundOn: 'https://smile.example/' }],
      }),
      'https://smile.example/',
    );
    expect(failedIds(c)).toEqual(['functionality.broken_internal_links', 'functionality.broken_external_links']);
    expect(JSON.stringify(c.issues[0]!.evidence.value)).toContain('/old');
  });

  it('skips the external check when there was nothing to check', () => {
    const c = new Collector();
    evaluateLinks(c, crawlOf([page()], { externalChecked: 0 }), 'https://smile.example/');
    expect(c.checks.find((x) => x.checkId === 'functionality.broken_external_links')!.status).toBe('skipped');
  });
});

describe('security checks', () => {
  const day = 86_400_000;
  const cert = (daysLeft: number, extra: Partial<Parameters<typeof evaluateCertificate>[2] & object> = {}) => ({
    validFrom: new Date(Date.now() - 100 * day),
    validTo: new Date(Date.now() + daysLeft * day),
    issuer: "Let's Encrypt",
    authError: null,
    hostnameError: null,
    ...extra,
  });

  it('passes a valid certificate', () => {
    const c = new Collector();
    evaluateCertificate(c, 'smile.example', cert(90));
    expect(c.issues).toEqual([]);
    expect(c.checks[0]!.status).toBe('passed');
  });

  it('flags an expired certificate as critical', () => {
    const c = new Collector();
    evaluateCertificate(c, 'smile.example', cert(-5));
    expect(c.issues[0]!.severity).toBe('critical');
    expect(c.issues[0]!.title).toMatch(/expired/);
  });

  it('grades expiry soon: <14 days critical, <30 days warning', () => {
    const a = new Collector();
    evaluateCertificate(a, 'x.example', cert(10));
    expect(a.issues[0]!.severity).toBe('critical');
    const b = new Collector();
    evaluateCertificate(b, 'x.example', cert(20));
    expect(b.issues[0]!.severity).toBe('warning');
  });

  it('flags hostname mismatch and self-signed certificates as critical', () => {
    const a = new Collector();
    evaluateCertificate(a, 'x.example', cert(90, { hostnameError: 'Host: x.example. is not in the cert' }));
    expect(a.issues[0]!.title).toMatch(/does not match/);
    const b = new Collector();
    evaluateCertificate(b, 'x.example', cert(90, { authError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }));
    expect(b.issues[0]!.severity).toBe('critical');
  });

  it('reports an incomplete chain only as a warning (browsers usually repair it)', () => {
    const c = new Collector();
    evaluateCertificate(c, 'x.example', cert(90, { authError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', chainEndsInSelfSigned: false }));
    expect(c.issues[0]!.severity).toBe('warning');
    expect(c.issues[0]!.title).toMatch(/incomplete/);
  });

  it('reports a chain that ends in an untrusted self-signed certificate as critical', () => {
    const c = new Collector();
    evaluateCertificate(c, 'x.example', cert(90, { authError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', chainEndsInSelfSigned: true }));
    expect(c.issues[0]!.severity).toBe('critical');
    expect(c.issues[0]!.title).toMatch(/not trusted/);
  });

  it('skips (never reports) when the certificate could not be read', () => {
    const c = new Collector();
    evaluateCertificate(c, 'x.example', null);
    expect(c.issues).toEqual([]);
    expect(c.checks[0]!.status).toBe('skipped');
  });

  it('checks security headers and exposed versions', () => {
    const bad = new Collector();
    evaluateHeaders(bad, 'https://x.example/', new Headers({ server: 'Apache/2.4.41 (Ubuntu)', 'x-powered-by': 'PHP/7.4.3' }));
    expect(failedIds(bad)).toEqual(['security.hsts', 'security.csp', 'security.x_frame_options', 'security.server_version']);

    const good = new Collector();
    evaluateHeaders(
      good,
      'https://x.example/',
      new Headers({ 'strict-transport-security': 'max-age=31536000', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", server: 'nginx' }),
    );
    expect(good.issues).toEqual([]);
  });

  it('skips HSTS on http sites', () => {
    const c = new Collector();
    evaluateHeaders(c, 'http://x.example/', new Headers());
    expect(c.checks.find((x) => x.checkId === 'security.hsts')!.status).toBe('skipped');
  });

  it('grades mixed content: scripts/styles critical, images warning', () => {
    const active = new Collector();
    evaluateMixedContent(active, [analyzeHtml(BAD_HTML, 'https://bad.example/')]);
    expect(active.issues[0]!.severity).toBe('critical');

    const passive = new Collector();
    evaluateMixedContent(passive, [{ url: 'https://x.example/', mixedActive: [], mixedPassive: ['http://x/y.png'] }]);
    expect(passive.issues[0]!.severity).toBe('warning');

    const none = new Collector();
    evaluateMixedContent(none, [analyzeHtml(GOOD_HTML, 'https://smile.example/')]);
    expect(none.checks[0]!.status).toBe('passed');
  });
});

describe('PageSpeed evaluation', () => {
  const lh = (perf: number, extra: Record<string, unknown> = {}) => ({
    lighthouseResult: {
      categories: { performance: { score: perf }, accessibility: { score: 0.6, auditRefs: [{ id: 'color-contrast', weight: 3 }] }, seo: { score: 0.9 }, 'best-practices': { score: 0.8 } },
      audits: {
        'largest-contentful-paint': { score: 0, numericValue: 5200 },
        'cumulative-layout-shift': { score: 0, numericValue: 0.4 },
        'total-blocking-time': { score: 0.5, numericValue: 300 },
        'total-byte-weight': { score: 0, numericValue: 6 * 1024 * 1024 },
        'uses-optimized-images': { score: 0.3, details: { overallSavingsBytes: 900_000 } },
        'uses-text-compression': { score: 0, details: { overallSavingsBytes: 120_000 } },
        'render-blocking-resources': { score: 0.4, details: { overallSavingsMs: 800, items: [1, 2, 3] } },
        'color-contrast': { score: 0, title: 'Background and foreground colors do not have a sufficient contrast ratio' },
        ...extra,
      },
    },
  });

  it('parses scores and metrics', () => {
    const run = parsePsi('mobile', lh(0.42));
    expect(run.scores.performance).toBe(42);
    expect(run.scores.accessibility).toBe(60);
    expect(run.metrics.lcpMs).toBe(5200);
  });

  it('turns slow-site data into evidenced issues', () => {
    const c = new Collector();
    evaluatePsi(c, parsePsi('mobile', lh(0.42)), 'https://slow.example/');
    expect(failedIds(c)).toEqual(
      expect.arrayContaining([
        'performance.mobile.score',
        'performance.mobile.lcp',
        'performance.mobile.cls',
        'performance.mobile.page_weight',
        'performance.mobile.images',
        'performance.mobile.compression',
        'performance.mobile.render_blocking',
        'accessibility.score',
      ]),
    );
    expect(c.issues.find((i) => i.checkId === 'performance.mobile.score')!.severity).toBe('critical');
    expect(c.issues.find((i) => i.checkId === 'accessibility.score')!.evidence.value).toMatchObject({ failingChecks: [expect.stringContaining('contrast')] });
  });

  it('reports nothing for a fast site', () => {
    const c = new Collector();
    const fast = {
      lighthouseResult: {
        categories: { performance: { score: 0.98 }, accessibility: { score: 0.97 } },
        audits: { 'largest-contentful-paint': { score: 1, numericValue: 1200 }, 'cumulative-layout-shift': { score: 1, numericValue: 0.01 }, 'total-byte-weight': { score: 1, numericValue: 500_000 } },
      },
    };
    evaluatePsi(c, parsePsi('mobile', fast), 'https://fast.example/');
    expect(c.issues).toEqual([]);
  });

  it('skips INP (never a problem) when there is no real-user data', () => {
    const c = new Collector();
    evaluatePsi(c, parsePsi('mobile', lh(0.9)), 'https://x.example/');
    expect(c.checks.find((x) => x.checkId === 'performance.mobile.inp')!.status).toBe('skipped');
  });
});

describe('browser check logic', () => {
  const metrics = { vw: 390, meta: 'width=device-width, initial-scale=1', scrollW: 390, tapTotal: 40, tapSmall: 0, tapSamples: [], chars: 2000, smallChars: 0 };

  it('passes a well-built mobile page', () => {
    const c = new Collector();
    evaluateMobile(c, 'https://x.example/', metrics);
    expect(c.issues).toEqual([]);
  });

  it('flags missing viewport, sideways scroll, tiny tap targets and tiny text', () => {
    const c = new Collector();
    evaluateMobile(c, 'https://x.example/', { ...metrics, meta: null, scrollW: 640, tapSmall: 12, tapSamples: ['Menu (16x16)'], smallChars: 1200 });
    expect(failedIds(c)).toEqual(['mobile.viewport', 'mobile.horizontal_scroll', 'mobile.tap_targets', 'mobile.text_size']);
    expect(c.issues[0]!.severity).toBe('critical');
    expect(c.issues[0]!.evidence.screenshot).toBe('mobile');
  });

  it('accepts a viewport with initial-scale and no fixed width (as Wikipedia uses) but not a fixed width', () => {
    for (const ok of ['width=device-width, initial-scale=1', 'initial-scale=1,user-scalable=yes', 'initial-scale=1.0']) {
      const c = new Collector();
      evaluateMobile(c, 'https://x.example/', { ...metrics, meta: ok });
      expect(c.issues, ok).toEqual([]);
    }
    for (const bad of ['width=1024', 'width=980, initial-scale=1', 'user-scalable=no', '']) {
      const c = new Collector();
      evaluateMobile(c, 'https://x.example/', { ...metrics, meta: bad || null });
      expect(failedIds(c), bad).toContain('mobile.viewport');
    }
  });

  it('does not flag a few small targets', () => {
    const c = new Collector();
    evaluateMobile(c, 'https://x.example/', { ...metrics, tapSmall: 3 });
    expect(c.issues).toEqual([]);
  });

  it('reports console errors and failing files, and ignores a few third-party failures', () => {
    const c = new Collector();
    evaluateRuntime(
      c,
      'https://x.example/',
      [{ text: 'Uncaught: x is not defined', uncaught: true }],
      [
        { url: 'https://x.example/app.css', status: 404, type: 'stylesheet', firstParty: true },
        { url: 'https://track.example/p.gif', status: 404, type: 'image', firstParty: false },
      ],
    );
    expect(failedIds(c)).toEqual(['functionality.js_errors', 'functionality.failed_requests']);
    expect(c.issues.find((i) => i.checkId === 'functionality.failed_requests')!.severity).toBe('critical');
  });

  it('is clean when nothing failed', () => {
    const c = new Collector();
    evaluateRuntime(c, 'https://x.example/', [], []);
    expect(c.issues).toEqual([]);
  });
});

describe('Collector', () => {
  it('records a failed check once even if it raises several issues', () => {
    const c = new Collector();
    const base = { checkId: 'x.y', category: 'seo' as const, severity: 'info' as const, title: 't', evidence: {}, fixHint: '' };
    c.fail(base);
    c.fail({ ...base, title: 't2' });
    expect(c.issues).toHaveLength(2);
    expect(c.checks.filter((x) => x.checkId === 'x.y')).toHaveLength(1);
  });
});
