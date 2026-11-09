import tls from 'node:tls';
import { safeLookup } from '../../lib/ssrf.js';
import { Collector } from '../types.js';
import type { CrawlPage } from './crawl.js';

export interface CertInfo {
  validTo: Date;
  validFrom: Date;
  issuer: string;
  /** OpenSSL verification error code, or null when the chain is trusted */
  authError: string | null;
  /** Result of the hostname match (null when it matches) */
  hostnameError: string | null;
  /** The chain the server sent ends in a self-signed certificate (self-signed leaf or untrusted root) */
  chainEndsInSelfSigned?: boolean;
}

/** Opens a TLS connection (SSRF-safe lookup) and reads the certificate. Returns null when it cannot connect. */
export function fetchCertificate(host: string, timeoutMs = 10_000): Promise<CertInfo | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: CertInfo | null) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const socket = tls.connect({
      host,
      port: 443,
      servername: host,
      rejectUnauthorized: false,
      lookup: safeLookup as never,
      timeout: timeoutMs,
    });
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate(true);
      if (!cert || !cert.valid_to) {
        socket.destroy();
        return done(null);
      }
      // Walk the chain the server sent: does it end in a self-signed certificate?
      let end = cert;
      const seen = new Set<unknown>();
      while (end.issuerCertificate && end.issuerCertificate !== end && !seen.has(end.issuerCertificate)) {
        seen.add(end);
        end = end.issuerCertificate;
      }
      const chainEndsInSelfSigned = end.issuerCertificate === end;
      const hostErr = tls.checkServerIdentity(host, cert);
      done({
        validTo: new Date(cert.valid_to),
        validFrom: new Date(cert.valid_from),
        issuer: String((cert.issuer as { O?: string; CN?: string } | undefined)?.O ?? (cert.issuer as { CN?: string } | undefined)?.CN ?? 'unknown'),
        authError: socket.authorized ? null : String(socket.authorizationError ?? 'UNKNOWN'),
        hostnameError: hostErr ? hostErr.message : null,
        chainEndsInSelfSigned,
      });
      socket.end();
    });
    socket.once('timeout', () => {
      socket.destroy();
      done(null);
    });
    socket.once('error', () => done(null));
  });
}

const DAY = 86_400_000;

/** Certificate validity and expiry. Pure. */
export function evaluateCertificate(c: Collector, host: string, cert: CertInfo | null, now = new Date()): void {
  const url = `https://${host}/`;
  if (!cert) {
    c.skip('security.ssl', 'security', 'Could not open a secure connection to read the certificate.');
    return;
  }
  const daysLeft = Math.floor((cert.validTo.getTime() - now.getTime()) / DAY);

  if (daysLeft < 0 || cert.authError === 'CERT_HAS_EXPIRED') {
    c.fail({
      checkId: 'security.ssl',
      category: 'security',
      severity: 'critical',
      title: 'SSL certificate has expired',
      evidence: { url, value: `Expired on ${cert.validTo.toISOString().slice(0, 10)}` },
      fixHint: 'Renew the SSL certificate immediately and enable auto-renewal.',
      impact: 'Browsers show a full-page security warning that scares customers away.',
    });
    return;
  }
  if (cert.hostnameError) {
    c.fail({
      checkId: 'security.ssl',
      category: 'security',
      severity: 'critical',
      title: 'SSL certificate does not match the domain',
      evidence: { url, value: cert.hostnameError },
      fixHint: 'Issue a certificate that covers this exact domain (including www).',
      impact: 'Browsers show a security warning when visitors open the site.',
    });
    return;
  }
  const untrusted =
    !!cert.authError &&
    (['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(cert.authError) ||
      (cert.authError === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' && cert.chainEndsInSelfSigned === true));
  if (untrusted) {
    c.fail({
      checkId: 'security.ssl',
      category: 'security',
      severity: 'critical',
      title: 'SSL certificate is not trusted (self-signed or unknown authority)',
      evidence: { url, value: cert.authError },
      fixHint: 'Replace it with a certificate from a trusted authority (Let\'s Encrypt is free).',
      impact: 'Browsers block or warn about the site.',
    });
    return;
  }
  if (cert.authError === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    // Browsers can usually repair a missing intermediate; other clients (apps, bots, email) cannot.
    c.fail({
      checkId: 'security.ssl',
      category: 'security',
      severity: 'warning',
      title: 'SSL certificate chain is incomplete',
      evidence: { url, value: 'The server does not send its intermediate certificate' },
      fixHint: 'Install the full certificate chain (fullchain.pem) on the server.',
      impact: 'Some browsers, apps and integrations reject the connection.',
    });
    return;
  }
  if (daysLeft < 30) {
    c.fail({
      checkId: 'security.ssl',
      category: 'security',
      severity: daysLeft < 14 ? 'critical' : 'warning',
      title: `SSL certificate expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
      evidence: { url, value: `Valid until ${cert.validTo.toISOString().slice(0, 10)}` },
      fixHint: 'Renew the certificate and enable automatic renewal.',
      impact: 'If it lapses, visitors will see a security warning instead of the site.',
    });
    return;
  }
  c.pass('security.ssl', 'security');
}

/** Security headers and server-version exposure. Pure. */
export function evaluateHeaders(c: Collector, url: string, headers: Headers): void {
  const isHttps = url.startsWith('https:');

  if (isHttps) {
    c.check(!!headers.get('strict-transport-security'), 'security.hsts', 'security', () => ({
      checkId: 'security.hsts',
      category: 'security',
      severity: 'warning',
      title: 'HSTS security header is missing',
      evidence: { url, value: 'No Strict-Transport-Security header' },
      fixHint: 'Add "Strict-Transport-Security: max-age=31536000; includeSubDomains".',
      impact: 'Visitors can be tricked into using an insecure connection.',
    }));
  } else c.skip('security.hsts', 'security', 'HSTS only applies to HTTPS sites.');

  const csp = headers.get('content-security-policy');
  c.check(!!csp, 'security.csp', 'security', () => ({
    checkId: 'security.csp',
    category: 'security',
    severity: 'info',
    title: 'Content-Security-Policy header is missing',
    evidence: { url, value: 'No Content-Security-Policy header' },
    fixHint: 'Add a Content-Security-Policy that limits where scripts can load from.',
    impact: 'The site has less protection against injected malicious scripts.',
  }));

  const xfo = headers.get('x-frame-options');
  const frameAncestors = /frame-ancestors/i.test(csp ?? '');
  c.check(!!xfo || frameAncestors, 'security.x_frame_options', 'security', () => ({
    checkId: 'security.x_frame_options',
    category: 'security',
    severity: 'info',
    title: 'Clickjacking protection header is missing',
    evidence: { url, value: 'No X-Frame-Options header and no CSP frame-ancestors' },
    fixHint: 'Add "X-Frame-Options: SAMEORIGIN" or a CSP frame-ancestors rule.',
    impact: 'Other sites can embed this site in a hidden frame to trick visitors.',
  }));

  const server = headers.get('server') ?? '';
  const powered = headers.get('x-powered-by') ?? '';
  const exposed = [server, powered].filter((v) => /\d+\.\d+/.test(v));
  c.check(exposed.length === 0, 'security.server_version', 'security', () => ({
    checkId: 'security.server_version',
    category: 'security',
    severity: 'info',
    title: 'Server software version is publicly visible',
    evidence: { url, value: exposed.join(' | ') },
    fixHint: 'Hide version numbers in the Server and X-Powered-By headers.',
    impact: 'Attackers can look up known weaknesses of the exact version.',
  }));
}

/** Mixed content: insecure resources loaded on HTTPS pages. Pure. */
export function evaluateMixedContent(c: Collector, pages: Pick<CrawlPage, 'url' | 'mixedActive' | 'mixedPassive'>[]): void {
  const httpsPages = pages.filter((p) => p.url.startsWith('https:'));
  if (httpsPages.length === 0) {
    c.skip('security.mixed_content', 'security', 'The website is not served over HTTPS.');
    return;
  }
  const active = httpsPages.flatMap((p) => p.mixedActive.map((r) => ({ page: p.url, resource: r })));
  const passive = httpsPages.flatMap((p) => p.mixedPassive.map((r) => ({ page: p.url, resource: r })));
  if (active.length > 0) {
    c.fail({
      checkId: 'security.mixed_content',
      category: 'security',
      severity: 'critical',
      title: `${active.length} script or stylesheet loads over insecure HTTP`,
      evidence: { url: active[0]!.page, value: active.slice(0, 5) },
      fixHint: 'Change these http:// addresses to https://.',
      impact: 'Browsers block them, which can break the design or features of the page.',
    });
  } else if (passive.length > 0) {
    c.fail({
      checkId: 'security.mixed_content',
      category: 'security',
      severity: 'warning',
      title: `${passive.length} image or media file loads over insecure HTTP`,
      evidence: { url: passive[0]!.page, value: passive.slice(0, 5) },
      fixHint: 'Change these http:// addresses to https://.',
      impact: 'Browsers show a "Not fully secure" warning on the page.',
    });
  } else c.pass('security.mixed_content', 'security');
}
