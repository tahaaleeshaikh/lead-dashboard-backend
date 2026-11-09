import { Collector, type PageAnalysis } from '../types.js';
import type { BrokenLink, CrawlPage, CrawlResult, SiteFiles } from './crawl.js';

const MAX_LIST = 5;

function duplicates(pages: CrawlPage[], pick: (p: CrawlPage) => string): { value: string; urls: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const p of pages) {
    const v = pick(p).trim().toLowerCase();
    if (!v) continue;
    groups.set(v, [...(groups.get(v) ?? []), p.url]);
  }
  return [...groups.entries()].filter(([, urls]) => urls.length > 1).map(([value, urls]) => ({ value, urls }));
}

/** On-page SEO checks. Pure: works on crawl data and site files (unit-tested with fixtures). */
export function evaluateSeo(c: Collector, home: PageAnalysis, crawl: CrawlResult, files: SiteFiles, homeHeaders?: Headers): void {
  const url = home.url;

  // Title
  if (!home.title) {
    c.fail({
      checkId: 'seo.title',
      category: 'seo',
      severity: 'critical',
      title: 'Homepage has no title tag',
      evidence: { url, value: 'Missing <title>' },
      fixHint: 'Add a clear title of 30-60 characters with the business name and main service.',
      impact: 'Google shows a random or empty headline in search results, so fewer people click.',
    });
  } else if (home.title.length > 65) {
    c.fail({
      checkId: 'seo.title',
      category: 'seo',
      severity: 'warning',
      title: `Homepage title is too long (${home.title.length} characters)`,
      evidence: { url, value: home.title },
      fixHint: 'Shorten the title to about 60 characters so Google does not cut it off.',
      impact: 'The end of the title is cut off in search results.',
    });
  } else c.pass('seo.title', 'seo');

  // Meta description
  if (!home.metaDescription) {
    c.fail({
      checkId: 'seo.meta_description',
      category: 'seo',
      severity: 'warning',
      title: 'Homepage has no meta description',
      evidence: { url, value: 'Missing <meta name="description">' },
      fixHint: 'Write a 120-160 character summary that invites people to click.',
      impact: 'Google picks random text for the search snippet, which usually converts worse.',
    });
  } else if (home.metaDescription.length > 170) {
    c.fail({
      checkId: 'seo.meta_description',
      category: 'seo',
      severity: 'info',
      title: `Meta description is too long (${home.metaDescription.length} characters)`,
      evidence: { url, value: home.metaDescription },
      fixHint: 'Keep it under about 160 characters.',
      impact: 'The description is cut off in search results.',
    });
  } else c.pass('seo.meta_description', 'seo');

  // H1
  if (home.h1Count === 0) {
    c.fail({
      checkId: 'seo.h1',
      category: 'seo',
      severity: 'warning',
      title: 'Homepage has no H1 heading',
      evidence: { url, value: '0 <h1> elements' },
      fixHint: 'Add one H1 that states what the business does and where.',
      impact: 'Search engines and screen readers lose the main topic of the page.',
    });
  } else if (home.h1Count > 1) {
    c.fail({
      checkId: 'seo.h1',
      category: 'seo',
      severity: 'info',
      title: `Homepage has ${home.h1Count} H1 headings`,
      evidence: { url, value: `${home.h1Count} <h1> elements` },
      fixHint: 'Use a single H1 and H2/H3 for the other headings.',
      impact: 'The main topic of the page is less clear to search engines.',
    });
  } else c.pass('seo.h1', 'seo');

  // Canonical
  c.check(!!home.canonical, 'seo.canonical', 'seo', () => ({
    checkId: 'seo.canonical',
    category: 'seo',
    severity: 'info',
    title: 'Homepage has no canonical tag',
    evidence: { url, value: 'Missing <link rel="canonical">' },
    fixHint: 'Add a canonical link pointing to the preferred address of the page.',
    impact: 'Duplicate versions of the page can compete with each other in Google.',
  }));

  // Indexability
  const xRobots = (homeHeaders?.get('x-robots-tag') ?? '').toLowerCase();
  const noindex = /noindex/.test(home.metaRobots) || /noindex/.test(xRobots);
  c.check(!noindex, 'seo.indexability', 'seo', () => ({
    checkId: 'seo.indexability',
    category: 'seo',
    severity: 'critical',
    title: 'Homepage is hidden from Google (noindex)',
    evidence: { url, value: /noindex/.test(home.metaRobots) ? `meta robots: ${home.metaRobots}` : `X-Robots-Tag: ${xRobots}` },
    fixHint: 'Remove the noindex instruction (often left on from development).',
    impact: 'The website cannot appear in Google search results at all.',
  }));

  // Image alt text (homepage)
  if (home.imgCount > 0) {
    const missing = home.imgMissingAlt;
    c.check(missing === 0 || missing / home.imgCount < 0.2, 'seo.image_alt', 'seo', () => ({
      checkId: 'seo.image_alt',
      category: 'seo',
      severity: 'warning',
      title: `${missing} of ${home.imgCount} images on the homepage have no alt text`,
      evidence: { url, value: `${missing}/${home.imgCount} images without alt attribute` },
      fixHint: 'Add a short description as alt text to every meaningful image.',
      impact: 'Images cannot appear in Google Images and screen-reader users miss the content.',
    }));
  } else c.skip('seo.image_alt', 'seo', 'No images found on the homepage.');

  // Structured data
  c.check(home.jsonLdCount > 0 || home.hasMicrodata, 'seo.structured_data', 'seo', () => ({
    checkId: 'seo.structured_data',
    category: 'seo',
    severity: 'info',
    title: 'No structured data (schema.org) found',
    evidence: { url, value: 'No JSON-LD or microdata on the homepage' },
    fixHint: 'Add LocalBusiness structured data with name, address, phone and opening hours.',
    impact: 'Google cannot show rich results such as ratings, hours or the business panel.',
  }));

  // robots.txt
  if (files.robots.blocksAll) {
    c.fail({
      checkId: 'seo.robots',
      category: 'seo',
      severity: 'critical',
      title: 'robots.txt blocks all search engines',
      evidence: { url: files.robots.url, value: 'Disallow: / for all crawlers' },
      fixHint: 'Remove the "Disallow: /" rule so search engines can read the site.',
      impact: 'Google is told not to crawl the website, so it will not rank.',
    });
  } else if (!files.robots.found) {
    if (files.robots.status === null) c.skip('seo.robots', 'seo', 'robots.txt could not be fetched.');
    else
      c.fail({
        checkId: 'seo.robots',
        category: 'seo',
        severity: 'info',
        title: 'No robots.txt file',
        evidence: { url: files.robots.url, value: `HTTP ${files.robots.status}` },
        fixHint: 'Add a robots.txt that points to the sitemap.',
        impact: 'Search engines get no crawling guidance.',
      });
  } else c.pass('seo.robots', 'seo');

  // sitemap.xml
  const sm = files.sitemap;
  if (sm) {
    c.check(sm.found, 'seo.sitemap', 'seo', () => ({
      checkId: 'seo.sitemap',
      category: 'seo',
      severity: 'warning',
      title: 'No XML sitemap found',
      evidence: { url: sm.url, value: 'No valid sitemap at /sitemap.xml or in robots.txt' },
      fixHint: 'Generate a sitemap.xml and submit it in Google Search Console.',
      impact: 'New and deep pages are discovered more slowly by Google.',
    }));
  }

  // Site-wide: duplicates and coverage
  const htmlPages = crawl.pages.filter((p) => p.isHtml && p.status < 400);
  if (htmlPages.length >= 2) {
    const dupTitles = duplicates(htmlPages, (p) => p.title);
    c.check(dupTitles.length === 0, 'seo.duplicate_titles', 'seo', () => ({
      checkId: 'seo.duplicate_titles',
      category: 'seo',
      severity: 'warning',
      title: `${dupTitles.length} title${dupTitles.length > 1 ? 's are' : ' is'} used on more than one page`,
      evidence: { url, value: dupTitles.slice(0, MAX_LIST).map((d) => ({ title: d.value, pages: d.urls.slice(0, 4) })) },
      fixHint: 'Give every page its own descriptive title.',
      impact: 'Pages compete with each other and Google cannot tell them apart.',
    }));

    const dupDesc = duplicates(htmlPages, (p) => p.metaDescription);
    c.check(dupDesc.length === 0, 'seo.duplicate_descriptions', 'seo', () => ({
      checkId: 'seo.duplicate_descriptions',
      category: 'seo',
      severity: 'info',
      title: `${dupDesc.length} meta description${dupDesc.length > 1 ? 's are' : ' is'} repeated on several pages`,
      evidence: { url, value: dupDesc.slice(0, MAX_LIST).map((d) => ({ description: d.value.slice(0, 100), pages: d.urls.slice(0, 4) })) },
      fixHint: 'Write a unique description for each page.',
      impact: 'Search snippets look identical and are less enticing.',
    }));

    const noTitle = htmlPages.filter((p) => !p.title);
    c.check(noTitle.length === 0 || noTitle.length / htmlPages.length < 0.3, 'seo.site_titles', 'seo', () => ({
      checkId: 'seo.site_titles',
      category: 'seo',
      severity: 'warning',
      title: `${noTitle.length} of ${htmlPages.length} crawled pages have no title`,
      evidence: { url, value: noTitle.slice(0, MAX_LIST).map((p) => p.url) },
      fixHint: 'Add a unique title to every page.',
      impact: 'These pages look broken in search results.',
    }));
  }
}

/** Broken internal and external links from the crawl. */
export function evaluateLinks(c: Collector, crawl: CrawlResult, homeUrl: string): void {
  const fmt = (b: BrokenLink) => ({ url: b.url, problem: b.status ? `HTTP ${b.status}` : b.error, foundOn: b.foundOn });

  const internal = crawl.brokenInternal;
  c.check(internal.length === 0, 'functionality.broken_internal_links', 'functionality', () => ({
    checkId: 'functionality.broken_internal_links',
    category: 'functionality',
    severity: internal.length >= 3 ? 'critical' : 'warning',
    title: `${internal.length} broken internal link${internal.length > 1 ? 's' : ''} found`,
    evidence: { url: homeUrl, value: internal.slice(0, 10).map(fmt) },
    fixHint: 'Fix or remove links that lead to missing pages, or add redirects to the new address.',
    impact: 'Visitors hit "page not found" errors, and Google sees a poorly maintained site.',
  }));

  if (crawl.externalChecked === 0) {
    c.skip('functionality.broken_external_links', 'functionality', 'No external links were found to check.');
  } else {
    const external = crawl.brokenExternal;
    c.check(external.length === 0, 'functionality.broken_external_links', 'functionality', () => ({
      checkId: 'functionality.broken_external_links',
      category: 'functionality',
      severity: 'warning',
      title: `${external.length} broken external link${external.length > 1 ? 's' : ''} found`,
      evidence: { url: homeUrl, value: external.slice(0, 10).map(fmt) },
      fixHint: 'Update or remove links to pages that no longer exist.',
      impact: 'Outgoing links that fail make the site look neglected.',
    }));
  }
}
