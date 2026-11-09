import { AppError } from '../../lib/errors.js';
import { safeFetch, type FetchResult } from '../../lib/http.js';
import { extractDomain } from '../../lib/url.js';
import { visibleText } from '../html.js';
import { Collector } from '../types.js';

export interface HomePage {
  url: string;
  status: number;
  html: string;
  headers: Headers;
  timeMs: number;
  bytes: number;
  redirects: { url: string; status: number }[];
  /** The certificate is invalid (expired, self-signed ...) but the site could still be read */
  tlsInvalid?: boolean;
}

export interface AvailabilityResult {
  collector: Collector;
  /** The homepage when it could be fetched and read, otherwise null */
  page: HomePage | null;
  /** Dead website: the audit stops (this is itself a lead) */
  siteDown: boolean;
  /** The server refused our automated request (401/403/429) */
  blocked: boolean;
}

const PARKED_PATTERNS = [
  /this domain (is|may be) for sale/i,
  /buy this domain/i,
  /domain (is )?parked/i,
  /parked (free|domain)/i,
  /this domain (has expired|is no longer registered)/i,
  /is available for purchase/i,
  /sedoparking|hugedomains|dan\.com\/buy|afternic/i,
];

export function looksParked(html: string): string | null {
  const text = visibleText(html);
  if (text.length > 4000) return null; // real sites have real content
  const hit = PARKED_PATTERNS.find((p) => p.test(text) || p.test(html.slice(0, 20_000)));
  return hit ? text.slice(0, 160) : null;
}

const toHome = (r: FetchResult): HomePage => ({
  url: r.url,
  status: r.status,
  html: r.body,
  headers: r.headers,
  timeMs: r.timeMs,
  bytes: r.bytes,
  redirects: r.redirects,
});

function swapScheme(url: string): string {
  return url.startsWith('https:') ? url.replace(/^https:/, 'http:') : url.replace(/^http:/, 'https:');
}

async function tryFetch(url: string, ignoreTlsErrors = false): Promise<{ res?: FetchResult; err?: AppError }> {
  try {
    return { res: await safeFetch(url, { timeoutMs: 20_000, ignoreTlsErrors }) };
  } catch (e) {
    if (e instanceof AppError) {
      if (e.code === 'URL_BLOCKED') throw e; // never audit private addresses
      return { err: e };
    }
    throw e;
  }
}

export async function checkAvailability(inputUrl: string): Promise<AvailabilityResult> {
  const c = new Collector();
  let { res, err } = await tryFetch(inputUrl);
  let schemeFallback: 'https_failed' | null = null;
  let tlsInvalid = false;

  // A bad certificate is a finding, not "site down": browsers still open it behind a warning.
  // Read the site anyway; the security check reports the exact certificate problem.
  if (!res && (err?.details as { code?: string } | undefined)?.code === 'TLS') {
    const lenient = await tryFetch(inputUrl, true);
    if (lenient.res) {
      res = lenient.res;
      tlsInvalid = true;
    }
  }

  if (!res) {
    // The site may only work on the other scheme (for example a broken HTTPS setup).
    const alt = await tryFetch(swapScheme(inputUrl));
    if (alt.res && inputUrl.startsWith('https:')) {
      schemeFallback = 'https_failed';
      res = alt.res;
    } else if (alt.res) {
      res = alt.res;
    }
  }

  if (!res) {
    c.fail({
      checkId: 'availability.live',
      category: 'availability',
      severity: 'critical',
      title: 'Website is not reachable',
      evidence: { url: inputUrl, value: err?.message ?? 'No response', },
      fixHint: 'Check that the domain is renewed, DNS points to a working server and the hosting account is active.',
      impact: 'Visitors and search engines cannot open the website at all.',
    });
    return { collector: c, page: null, siteDown: true, blocked: false };
  }

  const home: HomePage = { ...toHome(res), tlsInvalid };

  if ([401, 403, 429].includes(home.status)) {
    c.skip('availability.live', 'availability', `The website refused our automated request (HTTP ${home.status}), so it could not be checked.`);
    return { collector: c, page: null, siteDown: false, blocked: true };
  }

  if (home.status >= 400) {
    c.fail({
      checkId: 'availability.live',
      category: 'availability',
      severity: 'critical',
      title: `Homepage returns an error (HTTP ${home.status})`,
      evidence: { url: home.url, value: home.status },
      fixHint: 'Fix the server or page configuration so the homepage returns a normal 200 response.',
      impact: 'Visitors see an error page instead of the website.',
    });
    return { collector: c, page: null, siteDown: true, blocked: false };
  }
  c.pass('availability.live', 'availability');

  // HTTPS
  const httpsOk = home.url.startsWith('https:');
  c.check(httpsOk, 'availability.https', 'availability', () => ({
    checkId: 'availability.https',
    category: 'availability',
    severity: 'critical',
    title: schemeFallback ? 'HTTPS does not work (site only loads over HTTP)' : 'Website is not served over HTTPS',
    evidence: { url: home.url, value: schemeFallback ? 'The https:// address failed to load' : 'Final URL uses http://' },
    fixHint: 'Install an SSL certificate (free via Let\'s Encrypt) and serve the whole site over HTTPS.',
    impact: 'Browsers show a "Not secure" warning and Google ranks insecure sites lower.',
  }));

  // Response time
  const ms = home.timeMs;
  if (ms >= 3000) {
    c.fail({
      checkId: 'availability.response_time',
      category: 'availability',
      severity: ms >= 8000 ? 'critical' : 'warning',
      title: `Homepage is slow to respond (${(ms / 1000).toFixed(1)} s)`,
      evidence: { url: home.url, value: `${ms} ms` },
      fixHint: 'Improve hosting, enable caching and reduce server work on the homepage.',
      impact: 'Slow first loads make visitors leave before the page appears.',
    });
  } else c.pass('availability.response_time', 'availability');

  // Redirect chain
  if (home.redirects.length >= 3) {
    c.fail({
      checkId: 'availability.redirect_chain',
      category: 'availability',
      severity: 'warning',
      title: `Homepage goes through ${home.redirects.length} redirects`,
      evidence: { url: inputUrl, value: home.redirects.map((r) => `${r.status} ${r.url}`) },
      fixHint: 'Redirect directly to the final address in a single step.',
      impact: 'Every redirect adds delay before the page starts loading.',
    });
  } else c.pass('availability.redirect_chain', 'availability');

  // Parked or expired domain
  const parked = looksParked(home.html);
  c.check(!parked, 'availability.parked', 'availability', () => ({
    checkId: 'availability.parked',
    category: 'availability',
    severity: 'critical',
    title: 'Domain looks parked or for sale',
    evidence: { url: home.url, value: parked },
    fixHint: 'Point the domain to the real website or renew the hosting.',
    impact: 'Customers who type this address do not find the business.',
  }));

  const host = new URL(home.url).hostname;
  await checkHttpToHttps(c, host, httpsOk);
  await checkWww(c, host);

  return { collector: c, page: home, siteDown: false, blocked: false };
}

async function checkHttpToHttps(c: Collector, host: string, httpsOk: boolean): Promise<void> {
  if (!httpsOk) {
    c.skip('availability.http_redirect', 'availability', 'The website does not use HTTPS, so there is nothing to redirect to.');
    return;
  }
  try {
    const r = await safeFetch(`http://${host}/`, { followRedirects: false, timeoutMs: 10_000 });
    const location = r.headers.get('location') ?? '';
    const redirects = r.status >= 300 && r.status < 400 && /^https:\/\//i.test(new URL(location, `http://${host}/`).toString());
    c.check(redirects, 'availability.http_redirect', 'availability', () => ({
      checkId: 'availability.http_redirect',
      category: 'availability',
      severity: 'warning',
      title: 'http:// address does not redirect to https://',
      evidence: { url: `http://${host}/`, value: `HTTP ${r.status}` },
      fixHint: 'Add a permanent (301) redirect from http:// to https:// for all pages.',
      impact: 'Visitors who use the http:// address stay on an insecure copy of the site.',
    }));
  } catch (e) {
    if (e instanceof AppError && e.code === 'URL_BLOCKED') throw e;
    c.skip('availability.http_redirect', 'availability', 'The http:// address did not respond, so the redirect could not be tested.');
  }
}

async function checkWww(c: Collector, host: string): Promise<void> {
  const bare = extractDomain(host);
  const other = host.startsWith('www.') ? bare : `www.${bare}`;
  try {
    const r = await safeFetch(`https://${other}/`, { timeoutMs: 10_000, maxBytes: 200_000 });
    const finalHost = new URL(r.url).hostname;
    const sameHost = finalHost === host;
    const consistent = sameHost || r.status >= 400;
    c.check(consistent, 'availability.www_consistency', 'availability', () => ({
      checkId: 'availability.www_consistency',
      category: 'availability',
      severity: 'warning',
      title: 'Both www and non-www versions load separately',
      evidence: { url: r.url, value: `https://${host}/ and https://${other}/ both return content without redirecting to one address` },
      fixHint: 'Pick one version and 301-redirect the other to it.',
      impact: 'Search engines may treat the two versions as duplicate sites, splitting ranking strength.',
    }));
  } catch (e) {
    if (e instanceof AppError && e.code === 'URL_BLOCKED') {
      c.skip('availability.www_consistency', 'availability', 'The alternate address is not publicly reachable.');
      return;
    }
    const dns = e instanceof AppError && (e.details as { code?: string } | undefined)?.code === 'DNS';
    if (dns) {
      c.fail({
        checkId: 'availability.www_consistency',
        category: 'availability',
        severity: 'info',
        title: `${other} does not exist`,
        evidence: { url: `https://${other}/`, value: 'DNS lookup failed' },
        fixHint: `Add a DNS record for ${other} that redirects to ${host}.`,
        impact: 'Visitors who type the address with or without "www" may reach nothing.',
      });
    } else {
      c.skip('availability.www_consistency', 'availability', `${other} did not respond, so consistency could not be tested.`);
    }
  }
}
