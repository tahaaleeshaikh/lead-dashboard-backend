import dnsCallback from 'node:dns';
import dns from 'node:dns/promises';
import net from 'node:net';
import { AppError } from './errors.js';

/** True for loopback, private, link-local, CGNAT, multicast, reserved and unspecified addresses. */
export function isPrivateIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateV4(ip);
  if (version === 6) return isPrivateV6(ip);
  return true; // not an IP: treat as unsafe
}

function isPrivateV4(ip: string): boolean {
  const p = ip.split('.').map(Number);
  const [a, b] = [p[0] ?? 0, p[1] ?? 0];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && p[2] === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isPrivateV6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped?.[1]) return isPrivateV4(mapped[1]);
  const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex?.[1] && mappedHex[2]) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = parseInt(lower.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'metadata.google.internal']);

function urlBlocked(message: string): AppError {
  return new AppError(400, 'URL_BLOCKED', message);
}

/** Synchronous checks: scheme, credentials, literal IPs, obvious local hostnames. */
export function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw urlBlocked('That is not a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw urlBlocked('Only http and https addresses are allowed.');
  }
  if (url.username || url.password) throw urlBlocked('URLs with credentials are not allowed.');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw urlBlocked('Local addresses are not allowed.');
  }
  if (net.isIP(host) && isPrivateIp(host)) throw urlBlocked('Private network addresses are not allowed.');
  return url;
}

const hostCache = new Map<string, { ok: boolean; at: number }>();
const HOST_CACHE_MS = 60_000;

/** Resolves the hostname and rejects if ANY address is non-public. */
export async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw urlBlocked('Private network addresses are not allowed.');
    return;
  }
  const hit = hostCache.get(host);
  if (hit && Date.now() - hit.at < HOST_CACHE_MS) {
    if (!hit.ok) throw urlBlocked('This address resolves to a private network.');
    return;
  }
  let addrs: { address: string }[];
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new AppError(502, 'SITE_UNREACHABLE', 'The domain could not be resolved.');
  }
  const ok = addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address));
  hostCache.set(host, { ok, at: Date.now() });
  if (!ok) throw urlBlocked('This address resolves to a private network.');
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  const url = parsePublicUrl(raw);
  await assertPublicHost(url.hostname);
  return url;
}

/**
 * dns.lookup replacement used as the connect-time lookup. Validating at connect time
 * (not only before the request) defeats DNS rebinding and redirects to internal hosts.
 */
export function safeLookup(
  hostname: string,
  options: dnsCallback.LookupOptions | undefined,
  callback: (err: NodeJS.ErrnoException | null, address: string | dnsCallback.LookupAddress[], family?: number) => void,
): void {
  dnsCallback.lookup(hostname, { ...(options ?? {}), all: true }, (err, addresses) => {
    if (err) return callback(err, '', 4);
    const list = addresses as dnsCallback.LookupAddress[];
    if (list.length === 0 || list.some((a) => isPrivateIp(a.address))) {
      const e: NodeJS.ErrnoException = new Error('Blocked: address resolves to a private network');
      e.code = 'EBLOCKED';
      return callback(e, '', 4);
    }
    if (options?.all) return callback(null, list);
    const first = list[0]!;
    return callback(null, first.address, first.family);
  });
}
