import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import type { RawPlace } from '../src/services/places.service.js';
import { buildQuery, normalizePlace, selectCandidates, type SearchFilters } from '../src/services/search.service.js';

const place = (id: string, name: string, website: string | undefined, rating?: number): RawPlace => ({
  id,
  displayName: { text: name },
  websiteUri: website,
  formattedAddress: 'Somewhere',
  internationalPhoneNumber: '+92 300 1234567',
  rating,
});
const filters = (over: Partial<SearchFilters> = {}): SearchFilters => ({ mustHaveWebsite: true, excludeContacted: false, excludeDuplicates: true, ...over });

describe('normalizePlace', () => {
  it('keeps the homepage only and extracts the domain', () => {
    const c = normalizePlace(place('1', 'A', 'https://www.dentist.pk/services?utm_source=google#x'))!;
    expect(c.websiteUrl).toBe('https://www.dentist.pk/');
    expect(c.domain).toBe('dentist.pk');
    expect(c.phone).toBe('+92 300 1234567');
  });

  it.each(['https://facebook.com/mybiz', 'https://www.instagram.com/mybiz', 'https://linktr.ee/mybiz'])('does not treat %s as a website', (url) => {
    expect(normalizePlace(place('1', 'A', url))!.websiteUrl).toBe('');
  });

  it('skips places without an id or name', () => {
    expect(normalizePlace({ id: '', displayName: { text: 'x' } })).toBeNull();
    expect(normalizePlace({ id: '1' })).toBeNull();
  });
});

describe('selectCandidates', () => {
  const places = [
    place('1', 'One', 'https://one.pk'),
    place('2', 'No site', undefined),
    place('3', 'Two', 'https://two.pk', 3.2),
    place('4', 'Chain A', 'https://chain.pk/a'),
    place('5', 'Chain B', 'https://chain.pk/b'),
    place('6', 'Three', 'https://three.pk', 4.8),
  ];

  it('requires a website by default and de-duplicates by domain', () => {
    const r = selectCandidates(places, filters(), [], 10);
    expect(r.map((c) => c.placeId)).toEqual(['1', '3', '4', '6']);
  });

  it('keeps places without a website when the filter is off', () => {
    expect(selectCandidates(places, filters({ mustHaveWebsite: false }), [], 10).map((c) => c.placeId)).toContain('2');
  });

  it('applies the minimum and maximum rating', () => {
    expect(selectCandidates(places, filters({ minRating: 4 }), [], 10).map((c) => c.placeId)).toEqual(['6']);
    expect(selectCandidates(places, filters({ maxRating: 4 }), [], 10).map((c) => c.placeId)).toEqual(['1', '3', '4']);
  });

  it('stops at the requested count', () => {
    expect(selectCandidates(places, filters(), [], 2)).toHaveLength(2);
  });

  it('excludes businesses already saved as leads (by placeId or domain)', () => {
    const existing = [
      { placeId: '1', domain: 'one.pk', status: 'new', _id: new Types.ObjectId() },
      { placeId: undefined, domain: 'three.pk', status: 'new', _id: new Types.ObjectId() },
    ];
    expect(selectCandidates(places, filters(), existing, 10).map((c) => c.placeId)).toEqual(['3', '4']);
  });

  it('shows existing leads (flagged) when duplicates are allowed, and can still exclude contacted ones', () => {
    const id = new Types.ObjectId();
    const existing = [
      { placeId: '1', domain: 'one.pk', status: 'emailed', _id: id },
      { placeId: '6', domain: 'three.pk', status: 'audited', _id: new Types.ObjectId() },
    ];
    const allowed = selectCandidates(places, filters({ excludeDuplicates: false }), existing, 10);
    expect(allowed.find((c) => c.placeId === '1')).toMatchObject({ leadId: id, leadStatus: 'emailed' });

    const noContacted = selectCandidates(places, filters({ excludeDuplicates: false, excludeContacted: true }), existing, 10).map((c) => c.placeId);
    expect(noContacted).not.toContain('1');
    expect(noContacted).toContain('6'); // audited but not contacted
  });
});

describe('buildQuery', () => {
  it('builds the Places text query', () => {
    expect(buildQuery({ niche: ' dentist ', city: 'Lahore', country: 'Pakistan' })).toBe('dentist in Lahore, Pakistan');
  });
});
