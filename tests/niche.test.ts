import { describe, expect, it } from 'vitest';
import { countryCode } from '../src/lib/country.js';
import type { RawPlace } from '../src/services/places.service.js';
import { cityFilter, geoFilter, isSharedWebsite, matchesNiche, nicheFilter, nicheStems, normalizePlace, selectCandidates, type SearchFilters } from '../src/services/search.service.js';

const place = (id: string, name: string, types?: string[]): RawPlace => ({
  id,
  displayName: { text: name },
  websiteUri: `https://${id}.example/`,
  types,
});
const filters: SearchFilters = { mustHaveWebsite: true, excludeContacted: false, excludeDuplicates: true };

describe('countryCode', () => {
  it.each([
    ['India', 'in'],
    ['india ', 'in'],
    ['Pakistan', 'pk'],
    ['United States', 'us'],
    ['USA', 'us'],
    ['UK', 'gb'],
    ['United Kingdom', 'gb'],
    ['United Arab Emirates', 'ae'],
    ['Türkiye', 'tr'],
    ['Turkey', 'tr'],
    ['IN', 'in'],
  ])('%s -> %s', (name, code) => {
    expect(countryCode(name)).toBe(code);
  });

  it('is undefined for unknown names', () => {
    expect(countryCode('Atlantis')).toBeUndefined();
    expect(countryCode('')).toBeUndefined();
  });
});

describe('niche matching', () => {
  it('builds stems that survive plurals and typos', () => {
    expect(nicheStems('Restaurant')).toEqual(['rest', 'eate', 'bist', 'dine', 'dhab']);
    expect(nicheStems('Restraunt')).toEqual(['rest']);
    expect(nicheStems('dental clinics')).toEqual(['dent', 'orth']);
    expect(nicheStems('Real estate agency')).toEqual(['real', 'esta']);
  });

  it('matches categories and names', () => {
    const stems = nicheStems('restaurant');
    expect(matchesNiche(place('1', 'Bukhara', ['North Indian restaurant']), stems)).toBe(true);
    expect(matchesNiche(place('2', 'The Leela', ['Hotel', '5-star hotel']), stems)).toBe(false);
    expect(matchesNiche(place('3', 'Spice Restaurant & Banquets', ['Banquet hall']), stems)).toBe(true);
    expect(matchesNiche(place('4', 'Dr Smile', ['Dental clinic']), nicheStems('dentist'))).toBe(true);
  });

  it('keeps only places of the niche; one without a category needs the niche in its name', () => {
    const places = [
      place('a', 'Karim', ['Restaurant']),
      place('b', 'Haldiram', ['Sweet shop']),
      place('c', 'Taj Palace', ['Hotel']),
      place('d', 'Indian Accent', ['Fine dining restaurant', 'Restaurant']),
      place('e', 'No Category Place'),
      place('f', 'Spice Restaurant'),
      place('g', 'Game Zone Arcade', ['Video arcade']),
    ];
    const keep = nicheFilter(places, 'Restaurant');
    expect(places.filter(keep).map((p) => p.id)).toEqual(['a', 'd', 'f']);
    const out = selectCandidates(places, filters, [], 10, 'Restaurant');
    expect(out.map((c) => c.placeId)).toEqual(['a', 'd', 'f']);
  });

  it('understands other words for the same niche, and nothing else', () => {
    const places = [place('a', 'Alpha', ['Lawyer']), place('b', 'Beta', ['Law firm']), place('c', 'Gamma', ['Notary public'])];
    expect(selectCandidates(places, filters, [], 10, 'legal consultants').map((c) => c.placeId)).toEqual(['a', 'b']);
    expect(selectCandidates(places, filters, [], 10, 'lawyer').map((c) => c.placeId)).toEqual(['a', 'b']);
    // Google gives snake_case categories
    expect(matchesNiche(place('g', 'Smile', ['dental_clinic', 'health']), nicheStems('dentist'))).toBe(true);
  });

  it('never fills results with places that have no category when a niche is given', () => {
    const places = [place('a', 'Alpha'), place('b', 'Beta')];
    expect(selectCandidates(places, filters, [], 10, 'restaurant')).toHaveLength(0);
    expect(selectCandidates([place('x', 'X', ['Hotel'])], filters, [], 10)).toHaveLength(1); // no niche: no filter
  });
});

describe('shared websites (hotel groups and booking platforms)', () => {
  // Real results of "restaurant in Delhi, India"
  it.each([
    ['Bukhara', 'itchotels.com', true],
    ['Tamra Restaurant', 'shangri-la.com', true],
    ['24/7 Restaurant - New Delhi', 'thelalit.com', true],
    ['The Indian Grill Restaurant Delhi', 'godwinhotels.com', true],
    ['Spice Art', 'ihg.com', true],
    ['Varq', 'tajhotels.com', true],
    ['Food Exchange', 'pullmandelhiaerocity.com', true],
    ['Le Cirque', 'theleela.com', true],
    ['The Spice Route', 'theimperialindia.com', true],
    ['AnnaMaya FoodHall - Andaz Delhi', 'tablecheck.com', true],
    ['Indian Accent', 'indianaccent.com', false],
    ['The Imperial Spice', 'theimperialspice.com', false],
    ['Daryaganj Restaurant', 'daryaganj.com', false],
    ['Kake Di Hatti', 'kakedihatti.com', false],
    ['United Coffee House', 'unitedcoffeehouse.in', false],
    ['Indy by Qla', 'indybyqla.com', false],
    ['Pearl Continental Hotel', 'pchotels.com', false],
    ['Roseate House', 'roseatehotels.com', false],
    ['Dr Smile Dental', 'drsmile.pk', false],
  ])('%s on %s -> shared %s', (name, domain, shared) => {
    expect(isSharedWebsite(domain, name)).toBe(shared);
  });

  it('keeps a hotel group site for the hotel itself (by category)', () => {
    expect(isSharedWebsite('marriott.com', 'JW Marriott Marquis', ['Hotel'])).toBe(false);
    expect(isSharedWebsite('marriott.com', 'Bombay Brasserie', ['Indian restaurant'])).toBe(true);
    expect(isSharedWebsite('tablecheck.com', 'Grand Hotel Spa', ['Hotel'])).toBe(true);
  });

  it('treats a shared website as no website', () => {
    const c = normalizePlace({ id: 'x', displayName: { text: 'Bukhara' }, websiteUri: 'https://www.itchotels.com/in/en/itcmaurya/dining/bukhara' })!;
    expect(c.websiteUrl).toBe('');
    expect(selectCandidates([{ id: 'x', displayName: { text: 'Bukhara' }, websiteUri: 'https://www.itchotels.com/' }], filters, [], 10)).toHaveLength(0);
  });
});

describe('city filter', () => {
  const at = (id: string, address?: string): RawPlace => ({ id, displayName: { text: id }, websiteUri: `https://${id}.example/`, formattedAddress: address });

  it('drops places in other cities and keeps places without an address', () => {
    const places = [
      at('a', 'Shop 4, Clifton Block 5, Karachi, Pakistan'),
      at('b', 'DHA Phase 6, Karachi'),
      at('c', 'Main Boulevard, Gulberg III, Lahore, Pakistan'),
      at('d'),
    ];
    const keep = cityFilter(places, 'karachi');
    expect(places.filter(keep).map((p) => p.id)).toEqual(['a', 'b', 'd']);
    expect(selectCandidates(places, filters, [], 10, undefined, 'Karachi').map((c) => c.placeId)).toEqual(['a', 'b', 'd']);
  });

  it('matches whole words, ignoring accents and case', () => {
    const places = [at('a', 'Rua X, São Paulo - SP, Brazil'), at('b', 'Av. Y, Paulínia - SP, Brazil')];
    expect(places.filter(cityFilter(places, 'Sao Paulo')).map((p) => p.id)).toEqual(['a']);
  });

  it('does not filter when the city is spelled unlike the addresses', () => {
    const places = [at('a', 'MG Road, Bengaluru, Karnataka'), at('b', 'Indiranagar, Bengaluru')];
    expect(places.filter(cityFilter(places, 'Bangalore'))).toHaveLength(2);
    expect(places.filter(cityFilter(places, undefined))).toHaveLength(2);
  });
});

describe('geo filter', () => {
  const near = (id: string, latitude: number, longitude: number, address = 'Karachi'): RawPlace => ({
    id, displayName: { text: id }, websiteUri: `https://${id}.example/`, formattedAddress: address, location: { latitude, longitude },
  });

  it('drops businesses far from the city even when the address does not say so', () => {
    const places = [
      near('a', 24.86, 67.0),
      near('b', 24.81, 67.03),
      near('c', 24.93, 67.09),
      near('far', 31.52, 74.35, 'Main Boulevard, Gulberg'), // Lahore, ~1000 km away
      { id: 'nopos', displayName: { text: 'nopos' }, websiteUri: 'https://nopos.example/' },
    ];
    expect(places.filter(geoFilter(places, 'Karachi')).map((p) => p.id)).toEqual(['a', 'b', 'c', 'nopos']);
  });

  it('does not filter with fewer than 3 positions', () => {
    const places = [near('a', 24.86, 67.0), near('far', 31.52, 74.35)];
    expect(places.filter(geoFilter(places, 'Karachi'))).toHaveLength(2);
  });
});
