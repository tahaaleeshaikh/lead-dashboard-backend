import { Agent, fetch as undiciFetch } from 'undici';
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { parsePublicUrl, safeLookup } from './ssrf.js';

const agent = new Agent({
  connect: { lookup: safeLookup as never, timeout: 10_000 },
  headersTimeout: 15_000,
  bodyTimeout: 15_000,
});

/** Used only to still read a site whose certificate is invalid, so the audit can report the certificate problem. */
const lenientAgent = new Agent({
  connect: { lookup: safeLookup as never, timeout: 10_000, rejectUnauthorized: false },
  headersTimeout: 15_000,
  bodyTimeout: 15_000,
});

export interface FetchOptions {
  /** Accept invalid TLS certificates (expired, self-signed). SSRF protection stays on. */
  ignoreTlsErrors?: boolean;
  method?: 'GET' | 'HEAD';
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** When false, a 3xx response is returned as-is instead of being followed */
  followRedirects?: boolean;
  headers?: Record<string, string>;
}

export interface FetchResult {
  /** Final URL after redirects */
  url: string;
  status: number;
  headers: Headers;
  body: string;
  bytes: number;
  truncated: boolean;
  redirects: { url: string; status: number }[];
  timeMs: number;
}

export const MAX_PAGE_BYTES = 5 * 1024 * 1024;

/** Per-domain limiter: at most 1 request per second to the same host. */
class DomainLimiter {
  private next = new Map<string, number>();
  constructor(private readonly gapMs = 1000) {}

  async wait(host: string): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.next.get(host) ?? 0);
    this.next.set(host, slot + this.gapMs);
    const delay = slot - now;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  }
}

export function createDomainLimiter(gapMs = 1000): DomainLimiter {
  return new DomainLimiter(gapMs);
}

const sharedLimiter = createDomainLimiter();

/**
 * SSRF-safe fetch: validates scheme and every redirect hop, resolves DNS at connect time,
 * enforces timeouts and a maximum body size. Never throws for HTTP error statuses.
 */
export async function safeFetch(rawUrl: string, opts: FetchOptions = {}, limiter = sharedLimiter): Promise<FetchResult> {
  const method = opts.method ?? 'GET';
  const maxBytes = opts.maxBytes ?? MAX_PAGE_BYTES;
  const maxRedirects = opts.maxRedirects ?? 5;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const started = Date.now();
  const redirects: { url: string; status: number }[] = [];
  let current = parsePublicUrl(rawUrl);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    await limiter.wait(current.host);
    let res;
    try {
      res = await undiciFetch(current.toString(), {
        method,
        redirect: 'manual',
        dispatcher: opts.ignoreTlsErrors ? lenientAgent : agent,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'user-agent': env().AUDIT_USER_AGENT,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
          ...(opts.headers ?? {}),
        },
      });
    } catch (err) {
      throw mapFetchError(err, current);
    }

    if (res.status >= 300 && res.status < 400 && res.headers.get('location') && opts.followRedirects !== false) {
      redirects.push({ url: current.toString(), status: res.status });
      await res.body?.cancel().catch(() => undefined);
      const nextUrl = new URL(res.headers.get('location')!, current);
      current = parsePublicUrl(nextUrl.toString()); // re-validate every hop
      continue;
    }

    let body = '';
    let bytes = 0;
    let truncated = false;
    if (method === 'GET' && res.body) {
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of res.body) {
          const buf = Buffer.from(chunk as Uint8Array);
          bytes += buf.length;
          if (bytes > maxBytes) {
            truncated = true;
            break;
          }
          chunks.push(buf);
        }
      } catch (err) {
        throw mapFetchError(err, current);
      }
      await res.body.cancel().catch(() => undefined);
      body = Buffer.concat(chunks).toString('utf8');
    } else {
      await res.body?.cancel().catch(() => undefined);
    }

    return {
      url: current.toString(),
      status: res.status,
      headers: res.headers as unknown as Headers,
      body,
      bytes,
      truncated,
      redirects,
      timeMs: Date.now() - started,
    };
  }
  throw new AppError(502, 'SITE_UNREACHABLE', 'Too many redirects.');
}

function mapFetchError(err: unknown, url: URL): AppError {
  if (err instanceof AppError) return err;
  const e = err as { name?: string; code?: string; cause?: { code?: string; message?: string }; message?: string };
  const code = e.cause?.code ?? e.code;
  if (code === 'EBLOCKED') return new AppError(400, 'URL_BLOCKED', 'This address resolves to a private network.');
  if (e.name === 'TimeoutError' || e.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') {
    return new AppError(504, 'SITE_UNREACHABLE', `${url.host} took too long to respond.`, { code: 'TIMEOUT' });
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new AppError(502, 'SITE_UNREACHABLE', `${url.host} could not be found (DNS failure).`, { code: 'DNS' });
  }
  if (typeof code === 'string' && (code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || code.includes('CERT') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'HOSTNAME_MISMATCH')) {
    return new AppError(502, 'SITE_UNREACHABLE', `${url.host} has an invalid SSL certificate.`, { code: 'TLS' });
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
    return new AppError(502, 'SITE_UNREACHABLE', `${url.host} refused the connection.`, { code: 'REFUSED' });
  }
  return new AppError(502, 'SITE_UNREACHABLE', `${url.host} could not be reached.`, { code: code ?? 'UNKNOWN' });
}
