import type { IssueCategory, Severity } from '../models/audit.js';
import type { CheckRecord, IssueDraft } from './types.js';

/**
 * ALL scoring formulas live in this file (and are unit-tested in tests/scoring.test.ts).
 */

const SEVERITY_PENALTY: Record<Severity, number> = { critical: 25, warning: 10, info: 3 };

/** Weights of each category in the overall health score. Only categories that actually ran are used. */
export const CATEGORY_WEIGHTS: Record<IssueCategory, number> = {
  availability: 10,
  performance: 20,
  mobile: 15,
  functionality: 10,
  seo: 20,
  accessibility: 5,
  security: 15,
  branding: 5,
  email_dns: 5,
  technology: 3,
};

export interface PageSpeedScores {
  mobilePerformance?: number;
  desktopPerformance?: number;
  accessibility?: number;
}

export interface ScoreResult {
  scores: Partial<Record<IssueCategory, number>>;
  healthScore: number | null;
}

const clamp = (n: number, min = 0, max = 100) => Math.min(max, Math.max(min, n));

/**
 * Category score = 100 minus severity penalties. Performance and accessibility use the real
 * PageSpeed score when available. A category with no executed check (all skipped) gets NO score,
 * so skipped checks can never lower or raise the result.
 */
export function computeScores(
  issues: Pick<IssueDraft, 'category' | 'severity'>[],
  checks: Pick<CheckRecord, 'category' | 'status'>[],
  pagespeed: PageSpeedScores = {},
): ScoreResult {
  const ran = new Set<IssueCategory>();
  for (const c of checks) if (c.status !== 'skipped') ran.add(c.category);

  const scores: Partial<Record<IssueCategory, number>> = {};
  for (const category of ran) {
    const penalty = issues.filter((i) => i.category === category).reduce((sum, i) => sum + SEVERITY_PENALTY[i.severity], 0);
    scores[category] = clamp(100 - penalty);
  }

  const { mobilePerformance: mp, desktopPerformance: dp, accessibility: a11y } = pagespeed;
  if (mp !== undefined || dp !== undefined) {
    const perf = mp !== undefined && dp !== undefined ? 0.6 * mp + 0.4 * dp : (mp ?? dp)!;
    scores.performance = clamp(Math.round(perf));
  }
  if (a11y !== undefined) scores.accessibility = clamp(Math.round(a11y));

  let weighted = 0;
  let weightSum = 0;
  for (const [category, score] of Object.entries(scores) as [IssueCategory, number][]) {
    const w = CATEGORY_WEIGHTS[category];
    weighted += w * score;
    weightSum += w;
  }
  const healthScore = weightSum > 0 ? Math.round(weighted / weightSum) : null;
  return { scores, healthScore };
}

export interface LeadScoreInput {
  issues: Pick<IssueDraft, 'severity'>[];
  siteDown: boolean;
  hasEmail: boolean;
  hasPhone: boolean;
  rating?: number | null;
}

/**
 * Lead score 0-100: the more (and the more severe) the problems, the better the lead.
 * A reachable email and phone and a good rating (an established business) also help.
 *   issues  0-60   (critical 15, warning 8, info 3; a down website counts as the maximum)
 *   contact 0-25   (email 15, phone 10)
 *   rating  0-15
 */
export function computeLeadScore(input: LeadScoreInput): number {
  const counts = { critical: 0, warning: 0, info: 0 };
  for (const i of input.issues) counts[i.severity]++;
  const issuePoints = input.siteDown ? 60 : Math.min(60, counts.critical * 15 + counts.warning * 8 + counts.info * 3);
  const contactPoints = (input.hasEmail ? 15 : 0) + (input.hasPhone ? 10 : 0);
  const r = input.rating ?? 0;
  const ratingPoints = r >= 4.5 ? 15 : r >= 4 ? 12 : r >= 3.5 ? 8 : r >= 3 ? 4 : 0;
  return clamp(Math.round(issuePoints + contactPoints + ratingPoints));
}
