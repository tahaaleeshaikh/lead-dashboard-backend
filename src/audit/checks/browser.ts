import { chromium, devices, type Browser, type BrowserContext, type Page } from 'playwright';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { assertPublicHost } from '../../lib/ssrf.js';
import { writeStorageFile } from '../../lib/storage.js';
import { extractDomain } from '../../lib/url.js';
import { Collector } from '../types.js';

// ---------- shared browser (one Chromium process, one isolated context per audit page) ----------

let browserPromise: Promise<Browser> | null = null;

export async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = chromium
      .launch({ headless: true, args: process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [] })
      .catch((err) => {
        browserPromise = null;
        throw err;
      });
  }
  const browser = await browserPromise;
  if (!browser.isConnected()) {
    browserPromise = null;
    return getBrowser();
  }
  return browser;
}

export async function closeBrowser(): Promise<void> {
  if (!browserPromise) return;
  const b = await browserPromise.catch(() => null);
  browserPromise = null;
  await b?.close().catch(() => undefined);
}

export interface SavedScreenshot {
  type: 'desktop' | 'mobile';
  file: string;
  width: number;
  height: number;
}

export interface BrowserResult {
  collector: Collector;
  screenshots: SavedScreenshot[];
  raw: Record<string, unknown>;
}

interface FailedRequest {
  url: string;
  status?: number;
  error?: string;
  type: string;
  firstParty: boolean;
}

const DESKTOP = { width: 1366, height: 768 };
const MOBILE_DEVICE = devices['iPhone 13'];

/** Blocks every request to private/loopback addresses, even from inside the page (SSRF protection). */
async function installGuard(context: BrowserContext): Promise<void> {
  await context.route('**/*', async (route) => {
    try {
      const u = new URL(route.request().url());
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        await assertPublicHost(u.hostname);
      } else if (!['data:', 'blob:', 'about:'].includes(u.protocol)) {
        return await route.abort('blockedbyclient');
      }
      await route.continue();
    } catch {
      await route.abort('blockedbyclient').catch(() => undefined);
    }
  });
}

async function loadPage(page: Page, url: string): Promise<number | null> {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  return response?.status() ?? null;
}

function friendlyLaunchError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // Only claim "not installed" when that is really the problem; other launch failures keep their own reason.
  if (/executable doesn't exist/i.test(msg)) {
    return 'The Chromium browser is not installed on the server. Run "npm run browsers" in the backend folder.';
  }
  return `The browser could not be started on the server (${msg.split('\n')[0]}). See the server log for details.`;
}

const trunc = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}...` : s);

// ---------- desktop: screenshot, console errors, failed requests ----------

export function evaluateRuntime(
  c: Collector,
  pageUrl: string,
  jsErrors: { text: string; uncaught: boolean }[],
  failed: FailedRequest[],
): void {
  if (jsErrors.length === 0) c.pass('functionality.js_errors', 'functionality');
  else {
    const uncaught = jsErrors.filter((e) => e.uncaught).length;
    c.fail({
      checkId: 'functionality.js_errors',
      category: 'functionality',
      severity: uncaught > 0 || jsErrors.length >= 3 ? 'warning' : 'info',
      title: `${jsErrors.length} JavaScript error${jsErrors.length > 1 ? 's' : ''} on the homepage`,
      evidence: { url: pageUrl, value: jsErrors.slice(0, 5).map((e) => trunc(e.text)), screenshot: 'desktop' },
      fixHint: 'Open the browser console, fix the failing scripts and remove plugins that no longer work.',
      impact: 'Parts of the page (menus, forms, sliders) may silently stop working.',
    });
  }

  const first = failed.filter((f) => f.firstParty);
  const third = failed.filter((f) => !f.firstParty);
  if (first.length === 0) c.pass('functionality.failed_requests', 'functionality');
  else {
    const severe = first.some((f) => ['document', 'stylesheet', 'script'].includes(f.type) || (f.status ?? 0) >= 500);
    c.fail({
      checkId: 'functionality.failed_requests',
      category: 'functionality',
      severity: severe ? 'critical' : 'warning',
      title: `${first.length} file${first.length > 1 ? 's' : ''} of the website fail to load`,
      evidence: {
        url: pageUrl,
        value: first.slice(0, 8).map((f) => ({ url: trunc(f.url, 160), problem: f.status ? `HTTP ${f.status}` : f.error, type: f.type })),
        screenshot: 'desktop',
      },
      fixHint: 'Fix the broken file paths or restore the missing files.',
      impact: 'Missing images, styles or scripts make the page look or behave broken.',
    });
  }
  if (third.length >= 3) {
    c.fail({
      checkId: 'functionality.third_party_failures',
      category: 'functionality',
      severity: 'info',
      title: `${third.length} external resources fail to load`,
      evidence: { url: pageUrl, value: third.slice(0, 6).map((f) => ({ url: trunc(f.url, 160), problem: f.status ? `HTTP ${f.status}` : f.error })) },
      fixHint: 'Remove or update embeds, fonts or trackers that no longer exist.',
      impact: 'Broken third-party widgets slow the page down and may leave empty gaps.',
    });
  } else c.pass('functionality.third_party_failures', 'functionality');
}

async function desktopChecks(browser: Browser, url: string, auditId: string, c: Collector, shots: SavedScreenshot[], raw: Record<string, unknown>) {
  let context: BrowserContext | null = null;
  try {
    context = await browser.newContext({
      viewport: DESKTOP,
      ignoreHTTPSErrors: true,
      userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 ${env().AUDIT_USER_AGENT}`,
    });
    await installGuard(context);
    const page = await context.newPage();
    const siteDomain = extractDomain(url);

    const jsErrors: { text: string; uncaught: boolean }[] = [];
    const failed: FailedRequest[] = [];
    page.on('console', (m) => {
      // "Failed to load resource" lines are covered by the failed-request check below
      if (m.type() === 'error' && !/^Failed to load resource/i.test(m.text())) jsErrors.push({ text: m.text(), uncaught: false });
    });
    page.on('pageerror', (e) => jsErrors.push({ text: `Uncaught: ${e.message}`, uncaught: true }));
    const isFirstParty = (u: string) => {
      try {
        return extractDomain(u) === siteDomain;
      } catch {
        return false;
      }
    };
    page.on('response', (r) => {
      if (r.status() >= 400) failed.push({ url: r.url(), status: r.status(), type: r.request().resourceType(), firstParty: isFirstParty(r.url()) });
    });
    page.on('requestfailed', (r) => {
      const error = r.failure()?.errorText ?? 'failed';
      if (/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/i.test(error)) return; // navigation cancels and our own SSRF guard
      failed.push({ url: r.url(), error, type: r.resourceType(), firstParty: isFirstParty(r.url()) });
    });

    try {
      await loadPage(page, url);
    } catch (e) {
      const reason = `The page did not finish loading in a real browser (${trunc(String((e as Error).message).split('\n')[0] ?? '', 120)}).`;
      c.skip('functionality.js_errors', 'functionality', reason);
      c.skip('functionality.failed_requests', 'functionality', reason);
      c.skip('functionality.third_party_failures', 'functionality', reason);
      c.skip('capture.desktop_screenshot', 'functionality', reason);
      return;
    }

    const buf = await page.screenshot({ type: 'jpeg', quality: 70, fullPage: false });
    const file = `screenshots/${auditId}/desktop.jpg`;
    await writeStorageFile(file, buf);
    shots.push({ type: 'desktop', file, width: DESKTOP.width, height: DESKTOP.height });
    c.pass('capture.desktop_screenshot', 'functionality');

    evaluateRuntime(c, url, jsErrors, failed);
    raw.desktop = { jsErrors: jsErrors.length, failedRequests: failed.length };
  } finally {
    await context?.close().catch(() => undefined);
  }
}

// ---------- mobile: viewport, overflow, tap targets, text size, menu ----------

interface MobileMetrics {
  vw: number;
  meta: string | null;
  scrollW: number;
  tapTotal: number;
  tapSmall: number;
  tapSamples: string[];
  chars: number;
  smallChars: number;
}

/**
 * A viewport tag is fine when it says width=device-width, or when it sets an initial-scale and no
 * fixed width (browsers then use the device width). A fixed width such as width=1024 is a problem.
 */
export function viewportIsResponsive(meta: string | null): boolean {
  if (!meta) return false;
  if (/width\s*=\s*device-width/i.test(meta)) return true;
  const hasFixedWidth = /(^|[,;\s])width\s*=\s*\d+/i.test(meta);
  return !hasFixedWidth && /initial-scale\s*=\s*[\d.]+/i.test(meta);
}

export function evaluateMobile(c: Collector, url: string, m: MobileMetrics): void {
  const hasDeviceWidth = viewportIsResponsive(m.meta);
  c.check(hasDeviceWidth, 'mobile.viewport', 'mobile', () => ({
    checkId: 'mobile.viewport',
    category: 'mobile',
    severity: 'critical',
    title: m.meta ? 'Viewport tag is not set for mobile' : 'Website is missing the mobile viewport tag',
    evidence: { url, value: m.meta ?? 'No <meta name="viewport"> found', screenshot: 'mobile' },
    fixHint: 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> to the page head.',
    impact: 'Phones show a tiny zoomed-out desktop page that nobody can read without pinching.',
  }));

  c.check(m.scrollW <= m.vw + 1, 'mobile.horizontal_scroll', 'mobile', () => ({
    checkId: 'mobile.horizontal_scroll',
    category: 'mobile',
    severity: 'warning',
    title: 'Page scrolls sideways on mobile',
    evidence: { url, value: `Content is ${m.scrollW}px wide on a ${m.vw}px screen`, screenshot: 'mobile' },
    fixHint: 'Find the element wider than the screen (often images, tables or fixed widths) and make it responsive.',
    impact: 'Sideways scrolling feels broken and hides content.',
  }));

  if (m.tapTotal === 0) {
    c.skip('mobile.tap_targets', 'mobile', 'No tappable elements were found.');
  } else {
    c.check(!(m.tapSmall >= 5 && m.tapSmall / m.tapTotal >= 0.15), 'mobile.tap_targets', 'mobile', () => ({
      checkId: 'mobile.tap_targets',
      category: 'mobile',
      severity: 'warning',
      title: `${m.tapSmall} buttons and links are too small to tap`,
      evidence: { url, value: { smallTargets: m.tapSmall, totalTargets: m.tapTotal, examples: m.tapSamples }, screenshot: 'mobile' },
      fixHint: 'Make buttons and links at least 24x24 px (ideally 44x44 px) with space around them.',
      impact: 'Visitors miss the button or tap the wrong one, which is frustrating on a phone.',
    }));
  }

  if (m.chars < 100) {
    c.skip('mobile.text_size', 'mobile', 'Not enough text on the page to measure text size.');
  } else {
    const ratio = m.smallChars / m.chars;
    c.check(ratio <= 0.25, 'mobile.text_size', 'mobile', () => ({
      checkId: 'mobile.text_size',
      category: 'mobile',
      severity: 'warning',
      title: 'Much of the text is too small to read on a phone',
      evidence: { url, value: `${Math.round(ratio * 100)}% of the text is smaller than 12px`, screenshot: 'mobile' },
      fixHint: 'Use at least 16px for body text on mobile.',
      impact: 'Visitors must zoom in to read, and many will leave instead.',
    }));
  }
}

const MENU_TOGGLES = [
  'button[aria-expanded]',
  '[aria-label*="menu" i]',
  'button[class*="burger" i]',
  'button[class*="menu-toggle" i]',
  '.hamburger',
  '.navbar-toggler',
  '.menu-toggle',
  '[class*="mobile-menu-button" i]',
].join(',');

async function menuSnapshot(page: Page, toggle: ReturnType<Page['locator']>) {
  return page.evaluate(
    (el) => {
      const visibleLinks = [...document.querySelectorAll('a[href]')].filter((a) => {
        const r = a.getBoundingClientRect();
        const s = getComputedStyle(a);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      }).length;
      return {
        visibleLinks,
        expanded: el.getAttribute('aria-expanded'),
        toggleClass: el.className?.toString() ?? '',
        bodyClass: document.body.className?.toString() ?? '',
        htmlClass: document.documentElement.className?.toString() ?? '',
      };
    },
    await toggle.elementHandle().then((h) => h!),
  );
}

async function mobileChecks(browser: Browser, url: string, auditId: string, c: Collector, shots: SavedScreenshot[], raw: Record<string, unknown>) {
  let context: BrowserContext | null = null;
  const skipAll = (reason: string) => {
    for (const id of ['mobile.viewport', 'mobile.horizontal_scroll', 'mobile.tap_targets', 'mobile.text_size', 'mobile.menu', 'capture.mobile_screenshot']) {
      c.skip(id, 'mobile', reason);
    }
  };
  try {
    context = await browser.newContext({
      ...MOBILE_DEVICE,
      deviceScaleFactor: 1,
      ignoreHTTPSErrors: true,
      userAgent: `${MOBILE_DEVICE.userAgent} ${env().AUDIT_USER_AGENT}`,
    });
    await installGuard(context);
    const page = await context.newPage();
    try {
      await loadPage(page, url);
    } catch (e) {
      skipAll(`The page did not finish loading on a phone-sized screen (${trunc(String((e as Error).message).split('\n')[0] ?? '', 120)}).`);
      return;
    }

    const metrics = await page.evaluate<MobileMetrics>(() => {
      const vw = window.innerWidth;
      const scale = Math.min(1, window.screen.width / vw);
      const meta = document.querySelector('meta[name=viewport]')?.getAttribute('content') ?? null;
      const scrollW = document.documentElement.scrollWidth;

      const nodes = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button]')].slice(0, 600);
      const targets: { el: Element; r: DOMRect }[] = [];
      for (const el of nodes) {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue;
        targets.push({ el, r });
      }
      let tapSmall = 0;
      const tapSamples: string[] = [];
      for (const { el, r } of targets) {
        const w = r.width * scale;
        const h = r.height * scale;
        if (w >= 24 && h >= 24) continue;
        // WCAG 2.2 exception: links inside a sentence of text
        const s = getComputedStyle(el);
        const parentText = el.parentElement?.textContent?.trim().length ?? 0;
        if (el.tagName === 'A' && s.display === 'inline' && parentText > (el.textContent?.trim().length ?? 0) + 20) continue;
        // WCAG 2.2 spacing exception: fine when a 24x24 area centred on the target touches no other target
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const half = 12 / scale;
        const crowded = targets.some(({ el: other, r: o }) => {
          if (other === el || other.contains(el) || el.contains(other)) return false;
          return o.left < cx + half && o.right > cx - half && o.top < cy + half && o.bottom > cy - half;
        });
        if (!crowded) continue;
        tapSmall++;
        if (tapSamples.length < 5) {
          const label = (el.textContent || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 40);
          tapSamples.push(`${label} (${Math.round(w)}x${Math.round(h)})`);
        }
      }
      const tapTotal = targets.length;

      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let chars = 0;
      let smallChars = 0;
      let visited = 0;
      while (walker.nextNode() && visited < 3000) {
        visited++;
        const text = walker.currentNode.textContent?.trim() ?? '';
        const p = walker.currentNode.parentElement;
        if (text.length < 3 || !p || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(p.tagName)) continue;
        const s = getComputedStyle(p);
        const r = p.getBoundingClientRect();
        if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0 || r.height === 0) continue;
        chars += text.length;
        if (parseFloat(s.fontSize) * scale < 12) smallChars += text.length;
      }
      return { vw, meta, scrollW, tapTotal, tapSmall, tapSamples, chars, smallChars };
    });

    const buf = await page.screenshot({ type: 'jpeg', quality: 70, fullPage: false });
    const file = `screenshots/${auditId}/mobile.jpg`;
    await writeStorageFile(file, buf);
    shots.push({ type: 'mobile', file, width: MOBILE_DEVICE.viewport.width, height: MOBILE_DEVICE.viewport.height });
    c.pass('capture.mobile_screenshot', 'mobile');

    evaluateMobile(c, url, metrics);
    raw.mobile = metrics;

    // Overlapping elements cannot be detected reliably without many false alarms.
    c.skip('mobile.overlap', 'mobile', 'Overlapping elements cannot be detected reliably by automation, so this was not reported.');

    // Interaction test: does the mobile menu react to a tap?
    const candidates = await page.locator(MENU_TOGGLES).all();
    let toggle: (typeof candidates)[number] | null = null;
    for (const cand of candidates.slice(0, 12)) {
      if (await cand.isVisible().catch(() => false)) {
        toggle = cand;
        break;
      }
    }
    if (!toggle) {
      c.skip('mobile.menu', 'mobile', 'No mobile menu button was found to test.');
    } else {
      try {
        const before = await menuSnapshot(page, toggle);
        await toggle.click({ timeout: 4_000 });
        await page.waitForTimeout(900);
        const after = await menuSnapshot(page, toggle);
        const changed = JSON.stringify(before) !== JSON.stringify(after);
        c.check(changed, 'mobile.menu', 'mobile', () => ({
          checkId: 'mobile.menu',
          category: 'mobile',
          severity: 'warning',
          title: 'Mobile menu does not respond when tapped',
          evidence: { url, value: 'After tapping the menu button, no menu opened (no new links, class or aria-expanded change)', screenshot: 'mobile' },
          fixHint: 'Check the menu script for errors and test the menu on a real phone.',
          impact: 'Visitors on phones cannot reach other pages of the website.',
        }));
      } catch {
        c.skip('mobile.menu', 'mobile', 'The menu button could not be tapped by automation, so the result is unknown.');
      }
    }
  } finally {
    await context?.close().catch(() => undefined);
  }
}

/** Runs the desktop and mobile browser checks in parallel and always closes every context. */
export async function runBrowserChecks(url: string, auditId: string): Promise<BrowserResult> {
  const c = new Collector();
  const screenshots: SavedScreenshot[] = [];
  const raw: Record<string, unknown> = {};

  let browser: Browser;
  try {
    browser = await getBrowser();
  } catch (err) {
    logger.error({ err }, 'Could not launch Chromium');
    const reason = friendlyLaunchError(err);
    for (const [id, cat] of [
      ['functionality.js_errors', 'functionality'],
      ['functionality.failed_requests', 'functionality'],
      ['mobile.viewport', 'mobile'],
      ['mobile.horizontal_scroll', 'mobile'],
      ['mobile.tap_targets', 'mobile'],
      ['mobile.text_size', 'mobile'],
    ] as const) {
      c.skip(id, cat, reason);
    }
    return { collector: c, screenshots, raw };
  }

  const desktopCollector = new Collector();
  const mobileCollector = new Collector();
  const results = await Promise.allSettled([
    desktopChecks(browser, url, auditId, desktopCollector, screenshots, raw),
    mobileChecks(browser, url, auditId, mobileCollector, screenshots, raw),
  ]);
  c.merge(desktopCollector);
  c.merge(mobileCollector);
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      logger.warn({ err: r.reason, part: i === 0 ? 'desktop' : 'mobile' }, 'Browser check crashed');
      c.skip(i === 0 ? 'browser.desktop' : 'browser.mobile', i === 0 ? 'functionality' : 'mobile', `The ${i === 0 ? 'desktop' : 'mobile'} browser check failed unexpectedly.`);
    }
  });
  return { collector: c, screenshots, raw };
}

/** Opens a page in the shared browser and returns its HTML after scripts ran (for sites built with JavaScript). */
export async function renderPageHtml(url: string, timeoutMs = 20_000): Promise<string> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    viewport: DESKTOP,
    ignoreHTTPSErrors: true,
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 ${env().AUDIT_USER_AGENT}`,
  });
  try {
    await installGuard(context);
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
    return await page.content();
  } finally {
    await context.close().catch(() => undefined);
  }
}
