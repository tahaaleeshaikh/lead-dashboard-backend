import { describe, expect, it } from 'vitest';
import { judgeWebsite } from '../src/services/websiteCheck.service.js';

const base = { domain: 'spicegarden.in', businessName: 'Spice Garden Restaurant', nicheStems: ['rest', 'eate', 'dine'] };
const words = (n: number, w = 'lorem') => Array.from({ length: n }, () => w).join(' ');

describe('website check (expired domains, games, unrelated sites)', () => {
  it('keeps the real restaurant website', () => {
    const html = `<title>Spice Garden | Fine dining in Mumbai</title><body><h1>Welcome to Spice Garden</h1><p>${words(60, 'menu')} Our restaurant serves North Indian food.</p></body>`;
    expect(judgeWebsite({ ...base, html, finalUrl: 'https://spicegarden.in/' })).toEqual({ ok: true });
  });

  it('rejects a domain that now shows online games or a casino', () => {
    const html = `<title>Slot Gacor Online - Daftar Judi Terpercaya</title><body>${words(80)}</body>`;
    const v = judgeWebsite({ ...base, html, finalUrl: 'https://spicegarden.in/' });
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/games, gambling/);
    const game = `<title>Play Free Online Games</title><body>${words(80)}</body>`;
    expect(judgeWebsite({ ...base, html: game, finalUrl: 'https://spicegarden.in/' }).ok).toBe(false);
  });

  it('does not reject a restaurant that mentions a game night once', () => {
    const html = `<title>Spice Garden Restaurant</title><body>${words(60, 'food')} Join our poker night every Friday.</body>`;
    expect(judgeWebsite({ ...base, html, finalUrl: 'https://spicegarden.in/' }).ok).toBe(true);
  });

  it('rejects a redirect to another website without the business name', () => {
    const html = `<title>Cheap flights</title><body>${words(80, 'travel')}</body>`;
    const v = judgeWebsite({ ...base, html, finalUrl: 'https://cheap-flights.example/' });
    expect(v).toMatchObject({ ok: false });
    expect(v.reason).toMatch(/redirects to cheap-flights\.example/);
  });

  it('rejects a site that is neither about the business nor about the niche', () => {
    const html = `<title>Welcome</title><body>${words(80, 'insurance')}</body>`;
    expect(judgeWebsite({ ...base, domain: 'sg123.in', html, finalUrl: 'https://sg123.in/' }).ok).toBe(false);
  });

  it('keeps a page with too little text to judge (built with JavaScript)', () => {
    expect(judgeWebsite({ ...base, html: '<div id="root"></div>', finalUrl: 'https://spicegarden.in/' }).ok).toBe(true);
  });
});
