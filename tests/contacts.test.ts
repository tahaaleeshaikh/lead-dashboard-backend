import { describe, expect, it } from 'vitest';
import { appProblems, parseAppLink, parsePlayPage } from '../src/services/apps.service.js';
import { cleanPhone, emailRole, extractOwners, extractPageContacts, parseSocialLink, rankCandidates } from '../src/services/contacts.service.js';

describe('social profile links', () => {
  it('keeps business profiles and cleans them', () => {
    expect(parseSocialLink('https://m.facebook.com/SmileDental/?ref=page')).toEqual({ platform: 'facebook', url: 'https://www.facebook.com/SmileDental' });
    expect(parseSocialLink('https://www.instagram.com/smile.dental/reels/')).toEqual({ platform: 'instagram', url: 'https://www.instagram.com/smile.dental' });
    expect(parseSocialLink('https://pk.linkedin.com/company/smile-dental/about')).toEqual({ platform: 'linkedin', url: 'https://www.linkedin.com/company/smile-dental' });
    expect(parseSocialLink('https://twitter.com/smiledental')).toEqual({ platform: 'x', url: 'https://x.com/smiledental' });
    expect(parseSocialLink('https://www.tiktok.com/@smiledental/video/1')).toEqual({ platform: 'tiktok', url: 'https://www.tiktok.com/@smiledental' });
    expect(parseSocialLink('https://www.youtube.com/@SmileDental/videos')).toEqual({ platform: 'youtube', url: 'https://www.youtube.com/@SmileDental' });
    expect(parseSocialLink('https://www.facebook.com/profile.php?id=1000123')).toEqual({ platform: 'facebook', url: 'https://www.facebook.com/profile.php?id=1000123' });
  });

  it('ignores share buttons, posts, videos and bare domains', () => {
    for (const href of [
      'https://www.facebook.com/sharer/sharer.php?u=x',
      'https://twitter.com/intent/tweet?text=x',
      'https://www.instagram.com/p/Cxyz/',
      'https://www.youtube.com/watch?v=abc',
      'https://youtu.be/abc',
      'https://www.facebook.com/',
      'https://www.linkedin.com/shareArticle?url=x',
      'https://www.facebook.com/tr?id=1',
    ]) {
      expect(parseSocialLink(href)).toBeNull();
    }
  });
});

describe('app links', () => {
  it('recognises Google Play and App Store links', () => {
    expect(parseAppLink('https://play.google.com/store/apps/details?id=com.smile.app&hl=en')).toEqual({
      store: 'google',
      appId: 'com.smile.app',
      url: 'https://play.google.com/store/apps/details?id=com.smile.app',
    });
    expect(parseAppLink('https://apps.apple.com/pk/app/smile-dental/id1234567890?l=en')).toEqual({ store: 'apple', appId: '1234567890', url: 'https://apps.apple.com/app/id1234567890' });
    expect(parseAppLink('https://play.google.com/store/apps/developer?id=Smile')).toBeNull();
    expect(parseAppLink('https://apps.apple.com/pk/developer/smile/id99')).toBeNull();
  });

  it('reads name, rating, count and last update from a Play page', () => {
    const html = `<h1><span class="x" itemprop="name">Smile &amp; Co</span></h1>
      <script type="application/ld+json">{"aggregateRating":{"ratingValue":"3.973","ratingCount":"1234"}}</script>
      <div>Updated on</div><div class="xg1aie">Mar 5, 2023</div>`;
    const p = parsePlayPage(html);
    expect(p).toMatchObject({ name: 'Smile & Co', rating: 4, ratingCount: 1234 });
    expect(p.lastUpdated?.getFullYear()).toBe(2023);
  });

  it('turns store data into problems', () => {
    const now = new Date('2026-12-01');
    expect(appProblems({ available: false }, now)[0]).toMatchObject({ severity: 'critical' });
    const old = appProblems({ available: true, rating: 3.2, ratingCount: 50, lastUpdated: new Date('2022-06-01') }, now);
    expect(old.map((p) => p.severity)).toEqual(['critical', 'critical']);
    expect(old[0]!.text).toMatch(/4 years/);
    const fine = appProblems({ available: true, rating: 4.6, ratingCount: 500, lastUpdated: new Date('2026-10-01') }, now);
    expect(fine).toEqual([]);
    // no rating data: no rating problems invented
    expect(appProblems({ available: true }, now)).toEqual([]);
    expect(appProblems({ available: true, rating: 4.5, ratingCount: 3 }, now)).toEqual([expect.objectContaining({ severity: 'info' })]);
  });
});

describe('page contacts', () => {
  const html = `<html><body>
    <a href="tel:+92 300 1234567">Call</a><a href="tel:123">bad</a>
    <a href="https://wa.me/923001234567">WhatsApp</a>
    <a href="https://www.facebook.com/SmileDental">fb</a><a href="https://www.facebook.com/sharer.php?u=x">share</a>
    <a href="https://www.instagram.com/smiledental/">ig</a>
    <a href="https://play.google.com/store/apps/details?id=com.smile.app">Android app</a>
    <a href="/contact-us">Contact</a><a href="/our-team#top">Meet the team</a><a href="/blog">Blog</a>
    <a href="https://other.example/contact">Other site</a>
    <script type="application/ld+json">{"@type":"Dentist","telephone":"+92-42-1234567"}</script>
  </body></html>`;

  it('finds phones, WhatsApp, social profiles, apps and contact pages', () => {
    const c = extractPageContacts(html, 'https://smile.example/');
    expect(c.phones).toEqual(['+92 300 1234567', '+92-42-1234567']);
    expect(c.whatsappUrls).toEqual(['https://wa.me/923001234567']);
    expect(c.socials).toEqual({ facebook: 'https://www.facebook.com/SmileDental', instagram: 'https://www.instagram.com/smiledental' });
    expect(c.apps.map((a) => a.appId)).toEqual(['com.smile.app']);
    expect(c.contactPages).toEqual(['https://smile.example/contact-us', 'https://smile.example/our-team']);
  });

  it('cleans phone numbers', () => {
    expect(cleanPhone('tel:%2B92%20300%201234567')).toBe('+92 300 1234567');
    expect(cleanPhone('tel:12')).toBeNull();
  });
});

describe('owner and email roles', () => {
  it('reads the founder from structured data and phrases on the page', () => {
    const html = `<script type="application/ld+json">{"@type":"Organization","founder":{"@type":"Person","name":"Ayesha Khan"}}</script>
      <body><p>Dr. Bilal Ahmed, Owner of the clinic since 2010.</p><p>Managing Director: Sara Malik</p><p>Meet Our Team, Founder of nothing</p></body>`;
    const owners = extractOwners(html);
    expect(owners[0]).toEqual({ name: 'Ayesha Khan', title: 'Founder', source: 'structured data' });
    expect(owners.map((o) => o.name)).toEqual(expect.arrayContaining(['Dr. Bilal Ahmed', 'Sara Malik']));
    expect(owners.some((o) => /Team/.test(o.name))).toBe(false);
  });

  it('labels owner, generic and other addresses and ranks the owner first', () => {
    const owners = [{ name: 'Ayesha Khan', title: 'Founder', source: 'page text' as const }];
    expect(emailRole('ayesha@smile.example', owners)).toBe('owner');
    expect(emailRole('a.khan@smile.example', owners)).toBe('owner');
    expect(emailRole('info@smile.example', owners)).toBe('generic');
    expect(emailRole('bookings2@smile.example', owners)).toBe('generic');
    expect(emailRole('smiledental@gmail.com', owners)).toBe('other');
    const ranked = rankCandidates(
      [
        { email: 'info@smile.example', source: '', kind: 'verified', role: 'generic' },
        { email: 'ayesha@smile.example', source: '', kind: 'verified', role: 'owner' },
      ],
      'smile.example',
    );
    expect(ranked[0]!.email).toBe('ayesha@smile.example');
  });
});

describe('email text boundaries', () => {
  it('does not glue an address to the next element', async () => {
    const { extractEmails } = await import('../src/services/contacts.service.js');
    const found = extractEmails('<body><div><span>Email</span><span>alvigha.food@gmail.com</span><span>SMCHS</span></div><p>021 111 926 337</p><p>marketing@xanders.pk</p><p>Tipu</p></body>').map((e) => e.email);
    expect(found).toEqual(['alvigha.food@gmail.com', 'marketing@xanders.pk']);
  });
});
