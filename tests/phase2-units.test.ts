import { describe, expect, it } from 'vitest';
import { buildAnalysisInput, ANALYSIS_SYSTEM } from '../src/services/analysis.service.js';
import { extractEmails, rankCandidates } from '../src/services/contacts.service.js';
import { buildFooter, draftProblem, isEuUk, readUnsubscribeToken, unsubscribeToken, wordCount } from '../src/services/emailCompose.service.js';
import { extractJson } from '../src/services/ai.service.js';
import { renderReportHtml, type ReportData } from '../src/services/report.service.js';

describe('email extraction', () => {
  const html = `<html><body>
    <a href="mailto:Info@Smile.example?subject=Hi">Mail us</a>
    <a href="mailto:a@x.example, b@x.example">two</a>
    <p>Sales: sales@smile.example. Also reach hr [at] smile [dot] example</p>
    <img src="logo@2x.png"><p>noreply@smile.example you@example.com test@sentry.io 123abc@wixpress.com</p>
    <footer>Footer: contact@smile.example</footer></body></html>`;

  it('finds mailto links, footer and text addresses, cleaned and lower-cased', () => {
    const found = extractEmails(html).map((e) => e.email);
    expect(found).toEqual(expect.arrayContaining(['info@smile.example', 'a@x.example', 'b@x.example', 'sales@smile.example', 'contact@smile.example', 'hr@smile.example']));
  });

  it('removes images, placeholders, no-reply and tracking addresses', () => {
    const found = extractEmails(html).map((e) => e.email);
    expect(found).not.toContain('logo@2x.png');
    expect(found).not.toContain('noreply@smile.example');
    expect(found).not.toContain('you@example.com');
    expect(found).not.toContain('test@sentry.io');
    expect(found.some((e) => e.includes('wixpress'))).toBe(false);
  });

  it('labels where each address was found', () => {
    const byEmail = Object.fromEntries(extractEmails(html).map((e) => [e.email, e.where]));
    expect(byEmail['info@smile.example']).toBe('mailto');
    expect(byEmail['contact@smile.example']).toBe('footer');
  });

  it('ranks verified addresses on the business domain first', () => {
    const ranked = rankCandidates(
      [
        { email: 'x@other.example', source: '', kind: 'found' },
        { email: 'info@smile.example', source: '', kind: 'verified' },
        { email: 'hello@smile.example', source: '', kind: 'guessed' },
      ],
      'smile.example',
    );
    expect(ranked.map((c) => c.email)).toEqual(['info@smile.example', 'x@other.example', 'hello@smile.example']);
  });
});

describe('AI input and prompt safety', () => {
  it('sends only audit facts to the model', () => {
    const input = buildAnalysisInput(
      { businessName: 'Smile', niche: 'dentist', city: 'Lahore', rating: 4.5, email: 'a@b.co', phone: '', siteDown: false },
      72,
      [{ _id: 'abc', category: 'seo', severity: 'warning', title: 'No sitemap', fixHint: 'Add one', evidence: { value: 'missing' } }],
    );
    expect(input.issues).toEqual([{ id: 'abc', category: 'seo', severity: 'warning', title: 'No sitemap', howToFix: 'Add one', measured: '"missing"' }]);
    expect(input.contactFound).toEqual({ email: true, phone: false });
    expect(JSON.stringify(input)).not.toContain('a@b.co'); // contact addresses are never sent, only whether they exist
  });

  it('forbids inventing problems in the system prompt', () => {
    expect(ANALYSIS_SYSTEM).toMatch(/ONLY the issues provided/);
    expect(ANALYSIS_SYSTEM).toMatch(/Never invent/);
  });

  it('extracts JSON from fenced or chatty answers and rejects non-JSON', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Sure! Here it is: {"a":{"b":2}} hope that helps')).toEqual({ a: { b: 2 } });
    expect(() => extractJson('no json here')).toThrow();
  });
});

describe('email rules', () => {
  it('counts words and flags drafts that break the rules', () => {
    expect(wordCount('one two  three\nfour')).toBe(4);
    expect(draftProblem({ subject: 'Re: your website', body: 'x '.repeat(30) })).toMatch(/Re:/);
    expect(draftProblem({ subject: 'Your website is broken!!!', body: 'x '.repeat(30) })).toMatch(/exclamation/);
    expect(draftProblem({ subject: 'Quick note about your site', body: 'word '.repeat(200) })).toMatch(/under 150/);
    expect(draftProblem({ subject: 'Quick note about your site', body: 'See https://x.example now ' + 'word '.repeat(20) })).toMatch(/links/);
    expect(draftProblem({ subject: 'A quick note about your website', body: 'Hello Smile Dental, ' + 'word '.repeat(40) })).toBeNull();
  });

  it('adds the address and a working unsubscribe link to every footer', () => {
    const f = buildFooter({ agencyName: 'Pixel <Agency>', address: '1 Main St, Lahore', unsubscribeUrl: 'https://api.example/u/abc' });
    expect(f.text).toContain('1 Main St, Lahore');
    expect(f.text).toContain('https://api.example/u/abc');
    expect(f.html).toContain('href="https://api.example/u/abc"');
    expect(f.html).toContain('Pixel &lt;Agency&gt;'); // escaped
  });

  it('signs unsubscribe tokens and rejects forged ones', () => {
    const t = unsubscribeToken('Owner@Smile.example', 'u1');
    expect(readUnsubscribeToken(t)).toEqual({ email: 'owner@smile.example', userId: 'u1' });
    expect(readUnsubscribeToken(t + 'x')).toBeNull();
    expect(readUnsubscribeToken('garbage')).toBeNull();
  });

  it('detects EU and UK recipients', () => {
    expect(isEuUk('Germany')).toBe(true);
    expect(isEuUk(' united kingdom ')).toBe(true);
    expect(isEuUk('Pakistan')).toBe(false);
    expect(isEuUk('')).toBe(false);
  });
});

describe('PDF report html', () => {
  const base: ReportData = {
    agency: { name: 'Pixel <b>Agency</b>', logoUrl: '', brandColor: '#0ea5e9', website: 'https://pixel.example', address: '1 Main St', email: 'hi@pixel.example', phone: '+1 555', services: ['Website redesign', 'SEO'] },
    business: { name: 'Smile Dental', website: 'https://smile.example' },
    healthScore: 72,
    scores: { seo: 60, security: 90 },
    summary: 'The site is mostly fine but is missing basics.',
    priorities: [{ title: 'No XML sitemap', reason: 'Google finds pages slower' }],
    issues: [
      { id: '1', category: 'seo', severity: 'warning', title: 'No XML sitemap', text: 'Plain text', impact: 'Slower discovery', fixHint: 'Add sitemap.xml', evidence: 'No valid sitemap' },
      { id: '2', category: 'security', severity: 'critical', title: 'SSL expired', text: '', impact: '', fixHint: '', evidence: '' },
    ],
    note: 'Custom note <script>alert(1)</script>',
    auditedAt: new Date('2026-11-09T00:00:00Z'),
    siteDown: false,
    screenshots: { desktop: 'data:image/jpeg;base64,AAAA' },
  };

  it('contains the branding, score, real issues and the agency contact', () => {
    const html = renderReportHtml(base);
    expect(html).toContain('#0ea5e9');
    expect(html).toContain('Smile Dental');
    expect(html).toContain('>72<');
    expect(html).toContain('No XML sitemap');
    expect(html).toContain('SSL expired');
    expect(html).toContain('Website redesign');
    expect(html).toContain('hi@pixel.example');
    expect(html).toContain('data:image/jpeg;base64,AAAA');
  });

  it('lists critical issues before warnings and shows the real measurements', () => {
    const html = renderReportHtml(base);
    expect(html.indexOf('SSL expired')).toBeLessThan(html.indexOf('No XML sitemap', html.indexOf('Issues found')));
    expect(html).toContain('No valid sitemap');
  });

  it('escapes all text so nothing in the data can inject markup', () => {
    const html = renderReportHtml(base);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('Pixel &lt;b&gt;Agency&lt;/b&gt;');
  });

  it('never shows an invalid brand colour and handles a down website', () => {
    const html = renderReportHtml({ ...base, agency: { ...base.agency, brandColor: 'red;}</style><script>' }, siteDown: true, issues: [], healthScore: 0 });
    expect(html).not.toContain('</style><script>');
    expect(html).toContain('could not be opened');
  });
});
