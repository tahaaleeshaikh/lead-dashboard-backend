import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeHtml } from '../src/audit/html.js';
import { Collector } from '../src/audit/types.js';
import { AppError } from '../src/lib/errors.js';
import { auditEvents, type AuditEvent } from '../src/lib/events.js';
import { Activity } from '../src/models/activity.js';
import { Audit, Issue, Screenshot } from '../src/models/audit.js';
import { Lead } from '../src/models/lead.js';
import { startTestDb, type TestDb } from './helpers/db.js';

const mocks = vi.hoisted(() => ({
  checkAvailability: vi.fn(),
  checkPageSpeed: vi.fn(),
  crawlSite: vi.fn(),
  fetchSiteFiles: vi.fn(),
  fetchCertificate: vi.fn(),
  runBrowserChecks: vi.fn(),
  enqueueAuditJob: vi.fn(async () => undefined),
}));

vi.mock('../src/audit/checks/availability.js', () => ({ checkAvailability: mocks.checkAvailability }));
vi.mock('../src/audit/checks/pagespeed.js', () => ({ checkPageSpeed: mocks.checkPageSpeed }));
vi.mock('../src/audit/checks/browser.js', () => ({ runBrowserChecks: mocks.runBrowserChecks, closeBrowser: vi.fn() }));
vi.mock('../src/audit/checks/crawl.js', () => ({ crawlSite: mocks.crawlSite, fetchSiteFiles: mocks.fetchSiteFiles }));
vi.mock('../src/audit/checks/security.js', async (orig) => ({ ...(await orig<typeof import('../src/audit/checks/security.js')>()), fetchCertificate: mocks.fetchCertificate }));
vi.mock('../src/jobs/queue.js', () => ({ enqueueAuditJob: mocks.enqueueAuditJob, enqueueAnalysisJob: vi.fn(async () => undefined), cancelAuditJobs: vi.fn(), startQueue: vi.fn(), stopQueue: vi.fn() }));

import { runAudit } from '../src/audit/runner.js';
import { processAuditJob, MAX_ATTEMPTS } from '../src/jobs/auditJob.js';

let db: TestDb;
const userId = new Types.ObjectId();
const HOME_HTML = '<html><head></head><body><h1>x</h1></body></html>'; // no title, no meta description

const homePage = {
  url: 'https://shop.example/',
  status: 200,
  html: HOME_HTML,
  headers: new Headers({ server: 'nginx' }),
  timeMs: 400,
  bytes: 100,
  redirects: [],
};

function availabilityOk() {
  const c = new Collector();
  c.pass('availability.live', 'availability');
  return { collector: c, page: homePage, siteDown: false, blocked: false };
}

function installHappyMocks() {
  mocks.checkAvailability.mockResolvedValue(availabilityOk());
  // PageSpeed quota exceeded: everything skipped, no scores
  mocks.checkPageSpeed.mockImplementation(async () => {
    const c = new Collector();
    c.skip('performance.mobile.score', 'performance', 'PageSpeed quota exceeded.');
    c.skip('accessibility.score', 'accessibility', 'PageSpeed quota exceeded.');
    return { collector: c, scores: {}, runs: [] };
  });
  mocks.fetchSiteFiles.mockResolvedValue({
    robots: { found: true, status: 200, blocksAll: false, sitemaps: [], rules: null, url: 'https://shop.example/robots.txt' },
    sitemap: { found: false, url: 'https://shop.example/sitemap.xml', urlCount: 0 },
  });
  mocks.crawlSite.mockResolvedValue({
    pages: [{ ...analyzeHtml(HOME_HTML, 'https://shop.example/'), status: 200, bytes: 100, timeMs: 400, isHtml: true }],
    brokenInternal: [{ url: 'https://shop.example/old', status: 404, foundOn: 'https://shop.example/' }],
    brokenExternal: [],
    externalChecked: 2,
    skippedByRobots: 0,
    reachedPageLimit: false,
    deadlineHit: false,
  });
  mocks.fetchCertificate.mockResolvedValue({
    validFrom: new Date(Date.now() - 400 * 86_400_000),
    validTo: new Date(Date.now() - 2 * 86_400_000),
    issuer: 'X',
    authError: 'CERT_HAS_EXPIRED',
    hostnameError: null,
  });
  mocks.runBrowserChecks.mockImplementation(async () => {
    const c = new Collector();
    c.fail({
      checkId: 'mobile.horizontal_scroll',
      category: 'mobile',
      severity: 'warning',
      title: 'Page scrolls sideways on mobile',
      evidence: { url: 'https://shop.example/', value: 'Content is 640px wide on a 390px screen', screenshot: 'mobile' },
      fixHint: 'x',
    });
    c.pass('mobile.viewport', 'mobile');
    return {
      collector: c,
      screenshots: [
        { type: 'desktop' as const, file: 'screenshots/a/desktop.jpg', width: 1366, height: 768 },
        { type: 'mobile' as const, file: 'screenshots/a/mobile.jpg', width: 390, height: 844 },
      ],
      raw: {},
    };
  });
}

async function newAudit(over: Record<string, unknown> = {}) {
  const lead = await Lead.create({ userId, businessName: 'Shop', domain: `shop${Math.random().toString(36).slice(2)}.example`, websiteUrl: 'https://shop.example/', phone: '+1 555 0100', rating: 4.6, ...over });
  const audit = await Audit.create({ userId, leadId: lead._id, status: 'queued' });
  return { lead, audit };
}

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => db.stop());
beforeEach(() => {
  vi.clearAllMocks();
  installHappyMocks();
});

describe('audit runner', () => {
  it('stores evidenced issues, links screenshots, scores skipped categories as unscored and updates the lead', async () => {
    const events: AuditEvent[] = [];
    const listener = (e: AuditEvent) => events.push(e);
    auditEvents.on('audit', listener);
    const { lead, audit } = await newAudit();

    await runAudit(String(audit._id), new AbortController().signal);
    auditEvents.off('audit', listener);

    const done = (await Audit.findById(audit._id).lean())!;
    expect(done.status).toBe('done');
    expect(done.progress).toBe(100);
    expect(done.siteDown).toBe(false);

    const issues = await Issue.find({ auditId: audit._id }).lean();
    const ids = issues.map((i) => i.checkId);
    expect(ids).toEqual(expect.arrayContaining(['seo.title', 'seo.meta_description', 'functionality.broken_internal_links', 'security.ssl', 'seo.sitemap', 'mobile.horizontal_scroll']));
    // every issue carries evidence
    expect(issues.every((i) => i.evidence && (i.evidence.url || i.evidence.value))).toBe(true);
    // skipped PageSpeed checks never become issues
    expect(ids.some((id) => id.startsWith('performance') || id === 'accessibility.score')).toBe(false);

    // screenshot linked to the issue that references it
    const shots = await Screenshot.find({ auditId: audit._id }).lean();
    expect(shots).toHaveLength(2);
    const mobileShot = shots.find((s) => s.type === 'mobile')!;
    expect(String(issues.find((i) => i.checkId === 'mobile.horizontal_scroll')!.evidence!.screenshotId)).toBe(String(mobileShot._id));

    // checks recorded (>= 10 actually executed) and skipped ones carry a reason
    const executed = done.checks.filter((c) => c.status !== 'skipped');
    expect(executed.length).toBeGreaterThanOrEqual(10);
    const skipped = done.checks.filter((c) => c.status === 'skipped');
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped.every((c) => !!c.reason)).toBe(true);

    // scores: performance/accessibility have no score because nothing ran
    const scores = done.scores as Record<string, number>;
    expect(scores.performance).toBeUndefined();
    expect(scores.seo).toBeLessThan(100);
    expect(scores.security).toBeLessThanOrEqual(75);
    expect(done.healthScore).toBeGreaterThan(0);
    expect(done.healthScore).toBeLessThan(100);

    const updated = (await Lead.findById(lead._id).lean())!;
    expect(updated).toMatchObject({ status: 'audited', siteDown: false, issueCount: issues.length });
    expect(updated.healthScore).toBe(done.healthScore);
    expect(updated.leadScore).toBeGreaterThan(40); // issues + phone + rating
    expect(String(updated.lastAuditId)).toBe(String(audit._id));

    expect(await Activity.countDocuments({ leadId: lead._id, type: 'audit_done' })).toBe(1);
    expect(events.at(-1)).toMatchObject({ status: 'done', progress: 100 });
    expect(events.some((e) => e.status === 'running' && e.progress > 0 && e.progress < 100)).toBe(true);
    expect(events.every((e) => e.userId === String(userId))).toBe(true);
  });

  it('is idempotent: re-running replaces the previous results', async () => {
    const { audit } = await newAudit();
    await runAudit(String(audit._id), new AbortController().signal);
    const first = await Issue.countDocuments({ auditId: audit._id });
    await runAudit(String(audit._id), new AbortController().signal);
    expect(await Issue.countDocuments({ auditId: audit._id })).toBe(first);
    expect(await Screenshot.countDocuments({ auditId: audit._id })).toBe(2);
  });

  it('stops early for a dead website and marks the lead as site down', async () => {
    const c = new Collector();
    c.fail({ checkId: 'availability.live', category: 'availability', severity: 'critical', title: 'Website is not reachable', evidence: { url: 'https://shop.example/', value: 'DNS' }, fixHint: 'x' });
    mocks.checkAvailability.mockResolvedValue({ collector: c, page: null, siteDown: true, blocked: false });
    const { lead, audit } = await newAudit();

    await runAudit(String(audit._id), new AbortController().signal);

    expect(mocks.checkPageSpeed).not.toHaveBeenCalled();
    expect(mocks.crawlSite).not.toHaveBeenCalled();
    expect(mocks.runBrowserChecks).not.toHaveBeenCalled();
    const done = (await Audit.findById(audit._id).lean())!;
    expect(done).toMatchObject({ status: 'done', siteDown: true, healthScore: 0 });
    const updated = (await Lead.findById(lead._id).lean())!;
    expect(updated).toMatchObject({ siteDown: true, healthScore: 0, issueCount: 1 });
    expect(updated.leadScore).toBeGreaterThanOrEqual(60 + 10 + 15); // site down + phone + rating
  });

  it('survives a crashed task: its checks become skipped, never problems', async () => {
    mocks.crawlSite.mockRejectedValue(new Error('boom'));
    const { audit } = await newAudit();
    await runAudit(String(audit._id), new AbortController().signal);
    const done = (await Audit.findById(audit._id).lean())!;
    expect(done.status).toBe('done');
    const ids = (await Issue.find({ auditId: audit._id }).lean()).map((i) => i.checkId);
    expect(ids).not.toContain('functionality.broken_internal_links');
    expect(done.checks.find((c) => c.checkId === 'functionality.broken_internal_links')).toMatchObject({ status: 'skipped' });
  });

  it('handles a site that blocks automated requests by skipping page-based checks', async () => {
    const c = new Collector();
    c.skip('availability.live', 'availability', 'The website refused our automated request (HTTP 403).');
    mocks.checkAvailability.mockResolvedValue({ collector: c, page: null, siteDown: false, blocked: true });
    const { audit } = await newAudit();
    await runAudit(String(audit._id), new AbortController().signal);
    expect(mocks.crawlSite).not.toHaveBeenCalled();
    expect((await Audit.findById(audit._id).lean())!.status).toBe('done');
    expect((await Issue.find({ auditId: audit._id }).lean()).some((i) => i.checkId === 'seo.title')).toBe(false);
  });

  it('refuses to persist when the audit timed out', async () => {
    const { audit } = await newAudit();
    const controller = new AbortController();
    mocks.runBrowserChecks.mockImplementation(async () => {
      controller.abort();
      return { collector: new Collector(), screenshots: [], raw: {} };
    });
    await expect(runAudit(String(audit._id), controller.signal)).rejects.toThrow(/too long/);
    expect(await Issue.countDocuments({ auditId: audit._id })).toBe(0);
  });
});

describe('audit job retries', () => {
  it('re-queues with backoff after a failure, then gives up after 3 attempts with a readable error', async () => {
    mocks.checkAvailability.mockRejectedValue(new Error('network exploded'));
    const { audit } = await newAudit();

    await processAuditJob(String(audit._id));
    let a = (await Audit.findById(audit._id).lean())!;
    expect(a).toMatchObject({ status: 'queued', attempts: 1 });
    expect(mocks.enqueueAuditJob).toHaveBeenLastCalledWith(String(audit._id), 10_000);

    await processAuditJob(String(audit._id));
    a = (await Audit.findById(audit._id).lean())!;
    expect(a.attempts).toBe(2);
    expect(mocks.enqueueAuditJob).toHaveBeenLastCalledWith(String(audit._id), 20_000);

    await processAuditJob(String(audit._id));
    a = (await Audit.findById(audit._id).lean())!;
    expect(a).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS });
    expect(a.error).toMatch(/failed unexpectedly/);
    expect(a.error).not.toMatch(/exploded/); // internal messages are not leaked
    expect(await Activity.countDocuments({ leadId: a.leadId, type: 'audit_failed' })).toBe(1);
  });

  it('does not retry blocked (private) addresses', async () => {
    mocks.checkAvailability.mockRejectedValue(new AppError(400, 'URL_BLOCKED', 'Private network addresses are not allowed.'));
    const { audit } = await newAudit();
    await processAuditJob(String(audit._id));
    expect(await Audit.findById(audit._id).lean()).toMatchObject({ status: 'failed', attempts: 1, error: 'Private network addresses are not allowed.' });
    expect(mocks.enqueueAuditJob).not.toHaveBeenCalled();
  });

  it('ignores jobs for audits that are done or cancelled', async () => {
    const { audit } = await newAudit();
    await Audit.updateOne({ _id: audit._id }, { $set: { status: 'cancelled' } });
    await processAuditJob(String(audit._id));
    expect(mocks.checkAvailability).not.toHaveBeenCalled();
  });
});
