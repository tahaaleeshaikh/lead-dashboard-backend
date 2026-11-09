/** Adds https:// when no scheme is given and strips fragments. Throws on invalid input. */
export function normalizeWebsiteUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Empty URL');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported URL scheme');
  if (!url.hostname.includes('.')) throw new Error('Invalid hostname');
  url.hash = '';
  return url.toString();
}

/** Lower-case hostname without a leading "www." (used to de-duplicate leads). */
export function extractDomain(input: string): string {
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`);
  return url.hostname.toLowerCase().replace(/^www\./, '');
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Same registrable site? (compares hostnames ignoring a leading www.) */
export function sameSite(a: string, b: string): boolean {
  try {
    return extractDomain(a) === extractDomain(b);
  } catch {
    return false;
  }
}
