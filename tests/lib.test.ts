import { describe, expect, it } from 'vitest';
import { maskSecret } from '../src/lib/crypto.js';
import { parseRobots } from '../src/lib/robots.js';
import { isPrivateIp, parsePublicUrl } from '../src/lib/ssrf.js';
import { extractDomain, normalizeWebsiteUrl } from '../src/lib/url.js';
import { parseEnv } from '../src/config/env.js';

describe('SSRF protection', () => {
  it.each([
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1',
  ])('blocks private address %s', (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111'])('allows public address %s', (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });

  it.each([
    'http://localhost/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'http://10.1.2.3:8080/',
    'ftp://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'http://user:pass@example.com/', 'http://printer.local/', 'http://metadata.google.internal/',
    'not a url',
  ])('rejects %s', (url) => {
    expect(() => parsePublicUrl(url)).toThrow();
  });

  it('accepts normal public URLs', () => {
    expect(parsePublicUrl('https://example.com/path?q=1').hostname).toBe('example.com');
    expect(parsePublicUrl('http://93.184.216.34/').hostname).toBe('93.184.216.34');
  });
});

describe('url helpers', () => {
  it('normalizes website input', () => {
    expect(normalizeWebsiteUrl('example.com')).toBe('https://example.com/');
    expect(normalizeWebsiteUrl(' http://example.com/a#frag ')).toBe('http://example.com/a');
    expect(() => normalizeWebsiteUrl('')).toThrow();
    expect(() => normalizeWebsiteUrl('ftp://example.com')).toThrow();
    expect(() => normalizeWebsiteUrl('localhost')).toThrow();
  });

  it('extracts the domain without www', () => {
    expect(extractDomain('https://www.Example.com/x')).toBe('example.com');
    expect(extractDomain('example.com')).toBe('example.com');
  });
});

describe('robots.txt parser', () => {
  const robots = parseRobots(`
    # comment
    User-agent: *
    Disallow: /admin
    Disallow: /private/
    Allow: /private/public
    Disallow: /*.pdf$
    Sitemap: https://example.com/sitemap.xml

    User-agent: BadBot
    Disallow: /
  `);

  it('applies the wildcard group', () => {
    expect(robots.isAllowed('/')).toBe(true);
    expect(robots.isAllowed('/about')).toBe(true);
    expect(robots.isAllowed('/admin/users')).toBe(false);
    expect(robots.isAllowed('/private/secret')).toBe(false);
  });

  it('lets the longest matching rule win', () => {
    expect(robots.isAllowed('/private/public/page')).toBe(true);
  });

  it('supports wildcards and end anchors', () => {
    expect(robots.isAllowed('/files/doc.pdf')).toBe(false);
    expect(robots.isAllowed('/files/doc.pdf.html')).toBe(true);
  });

  it('reads sitemap directives', () => {
    expect(robots.sitemaps).toEqual(['https://example.com/sitemap.xml']);
  });

  it('detects a site-wide block', () => {
    expect(parseRobots('User-agent: *\nDisallow: /').isAllowed('/')).toBe(false);
  });

  it('prefers a group naming our bot', () => {
    const r = parseRobots('User-agent: *\nDisallow:\n\nUser-agent: LeadScopeAuditBot\nDisallow: /', 'leadscopeauditbot');
    expect(r.isAllowed('/')).toBe(false);
  });

  it('allows everything when there are no rules', () => {
    expect(parseRobots('').isAllowed('/anything')).toBe(true);
  });
});

describe('secret helpers', () => {
  it('masks all but the last 4 characters', () => {
    expect(maskSecret('AIzaSyA1234567890abcd')).toBe('••••••••abcd');
    expect(maskSecret('abc')).toBe('••••');
  });
});

describe('environment validation', () => {
  const valid = {
    MONGODB_URI: 'mongodb://localhost/x',
    JWT_SECRET: 'x'.repeat(32),
  };

  it('accepts a valid config and applies defaults', () => {
    const env = parseEnv(valid as never);
    expect(env.PORT).toBe(4000);
    expect(env.AUDIT_CONCURRENCY).toBe(5);
    expect(env.ALLOW_REGISTRATION).toBe(false);
  });

  it('reads API keys from the environment and treats empty values as not set', () => {
    const env = parseEnv({ ...valid, GOOGLE_PLACES_API_KEY: '  AIza123  ', PAGESPEED_API_KEY: '', ANTHROPIC_API_KEY: '   ' } as never);
    expect(env.GOOGLE_PLACES_API_KEY).toBe('AIza123');
    expect(env.PAGESPEED_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('rejects weak secrets with a readable message', () => {
    expect(() => parseEnv({ ...valid, JWT_SECRET: 'short' } as never)).toThrow(/JWT_SECRET/);
    expect(() => parseEnv({} as never)).toThrow(/MONGODB_URI/);
  });
});
