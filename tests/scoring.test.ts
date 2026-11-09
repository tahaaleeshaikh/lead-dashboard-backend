import { describe, expect, it } from 'vitest';
import { computeLeadScore, computeScores } from '../src/audit/scoring.js';

const check = (category: string, status: 'passed' | 'failed' | 'skipped') => ({ category: category as never, status });
const issue = (category: string, severity: 'critical' | 'warning' | 'info') => ({ category: category as never, severity });

describe('computeScores', () => {
  it('gives 100 when every check passed', () => {
    const r = computeScores([], [check('seo', 'passed'), check('security', 'passed')]);
    expect(r.scores).toEqual({ seo: 100, security: 100 });
    expect(r.healthScore).toBe(100);
  });

  it('subtracts severity penalties (critical 25, warning 10, info 3)', () => {
    const r = computeScores([issue('seo', 'critical'), issue('seo', 'warning'), issue('seo', 'info')], [check('seo', 'failed')]);
    expect(r.scores.seo).toBe(100 - 25 - 10 - 3);
  });

  it('never goes below 0', () => {
    const issues = Array.from({ length: 10 }, () => issue('security', 'critical'));
    expect(computeScores(issues, [check('security', 'failed')]).scores.security).toBe(0);
  });

  it('gives no score to a category where every check was skipped', () => {
    const r = computeScores([], [check('security', 'skipped'), check('seo', 'passed')]);
    expect(r.scores).toEqual({ seo: 100 });
    expect(r.scores.security).toBeUndefined();
  });

  it('returns a null health score when nothing ran', () => {
    expect(computeScores([], [check('seo', 'skipped')]).healthScore).toBeNull();
  });

  it('uses real PageSpeed scores for performance (60% mobile, 40% desktop) and accessibility', () => {
    const r = computeScores([], [check('seo', 'passed')], { mobilePerformance: 50, desktopPerformance: 100, accessibility: 80 });
    expect(r.scores.performance).toBe(70);
    expect(r.scores.accessibility).toBe(80);
  });

  it('uses the single available PageSpeed strategy when the other failed', () => {
    expect(computeScores([], [check('seo', 'passed')], { desktopPerformance: 90 }).scores.performance).toBe(90);
  });

  it('weights categories (performance 20 vs availability 10)', () => {
    const r = computeScores([issue('availability', 'critical')], [check('availability', 'failed'), check('performance', 'passed')], { mobilePerformance: 100, desktopPerformance: 100 });
    // availability 75 (w10), performance 100 (w20) => (750 + 2000) / 30 = 91.67
    expect(r.healthScore).toBe(92);
  });
});

describe('computeLeadScore', () => {
  it('rewards many severe issues, contact info and a good rating', () => {
    const issues = [{ severity: 'critical' as const }, { severity: 'critical' as const }, { severity: 'warning' as const }, { severity: 'info' as const }];
    // issues: 15+15+8+3 = 41, contact 25, rating 4.6 -> 15
    expect(computeLeadScore({ issues, siteDown: false, hasEmail: true, hasPhone: true, rating: 4.6 })).toBe(81);
  });

  it('caps issue points at 60 and the total at 100', () => {
    const issues = Array.from({ length: 20 }, () => ({ severity: 'critical' as const }));
    expect(computeLeadScore({ issues, siteDown: false, hasEmail: true, hasPhone: true, rating: 5 })).toBe(100);
  });

  it('treats a down website as the maximum issue score', () => {
    expect(computeLeadScore({ issues: [], siteDown: true, hasEmail: false, hasPhone: false })).toBe(60);
  });

  it('scores 0 for a perfect site with no contact details and no rating', () => {
    expect(computeLeadScore({ issues: [], siteDown: false, hasEmail: false, hasPhone: false })).toBe(0);
  });

  it('maps rating bands', () => {
    const base = { issues: [], siteDown: false, hasEmail: false, hasPhone: false };
    expect(computeLeadScore({ ...base, rating: 4.5 })).toBe(15);
    expect(computeLeadScore({ ...base, rating: 4 })).toBe(12);
    expect(computeLeadScore({ ...base, rating: 3.5 })).toBe(8);
    expect(computeLeadScore({ ...base, rating: 3 })).toBe(4);
    expect(computeLeadScore({ ...base, rating: 2.9 })).toBe(0);
  });
});
