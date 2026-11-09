import type { IssueCategory, Severity } from '../models/audit.js';

/** Issue format required by the audit rules: { category, severity, title, evidence, fixHint, checkId } */
export interface IssueDraft {
  checkId: string;
  category: IssueCategory;
  severity: Severity;
  title: string;
  evidence: {
    url?: string;
    value?: unknown;
    /** Which captured screenshot supports this issue */
    screenshot?: 'desktop' | 'mobile';
  };
  fixHint: string;
  impact?: string;
}

export interface CheckRecord {
  checkId: string;
  category: IssueCategory;
  status: 'passed' | 'failed' | 'skipped';
  reason?: string;
}

/**
 * Collects results of checks. Every check is recorded exactly once as passed, failed (with an issue)
 * or skipped (with a reason). A skipped check is never reported as a problem.
 */
export class Collector {
  readonly issues: IssueDraft[] = [];
  readonly checks: CheckRecord[] = [];

  pass(checkId: string, category: IssueCategory): void {
    this.checks.push({ checkId, category, status: 'passed' });
  }

  fail(issue: IssueDraft): void {
    this.issues.push(issue);
    // one check can raise several issues but is recorded as failed once
    if (!this.checks.some((c) => c.checkId === issue.checkId && c.status === 'failed')) {
      this.checks.push({ checkId: issue.checkId, category: issue.category, status: 'failed' });
    }
  }

  skip(checkId: string, category: IssueCategory, reason: string): void {
    this.checks.push({ checkId, category, status: 'skipped', reason });
  }

  /** Records pass or fail depending on the condition. */
  check(ok: boolean, checkId: string, category: IssueCategory, onFail: () => IssueDraft): void {
    if (ok) this.pass(checkId, category);
    else this.fail(onFail());
  }

  merge(other: Collector): void {
    this.issues.push(...other.issues);
    this.checks.push(...other.checks);
  }
}

export interface PageAnalysis {
  url: string;
  title: string;
  metaDescription: string;
  h1Count: number;
  canonical: string;
  metaRobots: string;
  hasViewportMeta: boolean;
  imgCount: number;
  imgMissingAlt: number;
  jsonLdCount: number;
  hasMicrodata: boolean;
  internalLinks: string[];
  externalLinks: string[];
  /** http:// resources loaded by an https page */
  mixedActive: string[];
  mixedPassive: string[];
  hasOgImage: boolean;
}
