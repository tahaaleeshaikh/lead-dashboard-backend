import type { Types } from 'mongoose';
import { AppError } from '../lib/errors.js';
import { publishAudit } from '../lib/events.js';
import { logger } from '../lib/logger.js';
import { removeStoragePath } from '../lib/storage.js';
import { Audit, Issue, Screenshot } from '../models/audit.js';
import { Lead } from '../models/lead.js';
import { logActivity } from '../services/activity.service.js';
import { getKey } from '../services/settings.service.js';
import { recordUsage } from '../services/usage.service.js';
import { checkAvailability } from './checks/availability.js';
import { runBrowserChecks, type BrowserResult } from './checks/browser.js';
import { crawlSite, fetchSiteFiles, type CrawlResult, type SiteFiles } from './checks/crawl.js';
import { checkPageSpeed, type PageSpeedResult } from './checks/pagespeed.js';
import { evaluateLinks, evaluateSeo } from './checks/seo.js';
import { evaluateCertificate, evaluateHeaders, evaluateMixedContent, fetchCertificate } from './checks/security.js';
import { computeLeadScore, computeScores, type PageSpeedScores } from './scoring.js';
import { Collector } from './types.js';

const BOT_NAME = 'leadscopeauditbot';

interface RunContext {
  auditId: Types.ObjectId;
  leadId: Types.ObjectId;
  userId: Types.ObjectId;
}

async function setProgress(ctx: RunContext, patch: { status?: 'running' | 'done' | 'failed'; step: string; progress: number; healthScore?: number | null; error?: string }) {
  await Audit.updateOne({ _id: ctx.auditId }, { $set: { ...patch } });
  publishAudit({
    userId: String(ctx.userId),
    auditId: String(ctx.auditId),
    leadId: String(ctx.leadId),
    status: patch.status ?? 'running',
    step: patch.step,
    progress: patch.progress,
    healthScore: patch.healthScore,
    error: patch.error,
  });
}

/** Records every check in a failed task as skipped (a crash of our own code must never look like a website problem). */
function skipTask(c: Collector, ids: [string, Parameters<Collector['skip']>[1]][], reason: string) {
  for (const [id, cat] of ids) c.skip(id, cat, reason);
}

export async function runAudit(auditId: string, signal: AbortSignal): Promise<void> {
  const audit = await Audit.findById(auditId);
  if (!audit) return;
  const lead = await Lead.findOne({ _id: audit.leadId, userId: audit.userId });
  if (!lead) throw AppError.notFound('The lead for this audit no longer exists.');
  const ctx: RunContext = { auditId: audit._id, leadId: lead._id, userId: audit.userId };
  const startedAt = new Date();
  await Audit.updateOne({ _id: audit._id }, { $set: { startedAt, error: null } });
  await logActivity(ctx.userId, ctx.leadId, 'audit_started', { auditId });
  await setProgress(ctx, { status: 'running', step: 'Checking that the website is online', progress: 5 });

  // Idempotent: a retried audit starts from a clean slate.
  await Promise.all([Issue.deleteMany({ auditId: audit._id }), Screenshot.deleteMany({ auditId: audit._id }), removeStoragePath(`screenshots/${auditId}`)]);

  const collector = new Collector();
  const raw: Record<string, unknown> = {};

  // ---- 1. availability ----
  const avail = await checkAvailability(lead.websiteUrl);
  collector.merge(avail.collector);
  raw.availability = avail.page
    ? { finalUrl: avail.page.url, status: avail.page.status, timeMs: avail.page.timeMs, redirects: avail.page.redirects }
    : { blocked: avail.blocked, siteDown: avail.siteDown };

  if (avail.siteDown) {
    // Dead website: stop here and mark the lead as "site down" (this is itself a lead).
    await persist(ctx, lead, collector, raw, [], {}, true, signal);
    return;
  }

  const pageUrl = avail.page?.url ?? lead.websiteUrl;
  const page = avail.page;
  const pagespeedKey = getKey('pagespeed');
  let finished = 0;
  const bump = async (step: string) => {
    finished++;
    await setProgress(ctx, { step, progress: Math.min(85, 15 + finished * 17) });
  };
  await setProgress(ctx, { step: 'Running speed, SEO, security and browser checks', progress: 15 });

  // ---- 2-6. independent tasks run in parallel (keeps one audit well under 90 s) ----
  const tPsi = checkPageSpeed(pageUrl, pagespeedKey).then(async (r) => {
    await bump('PageSpeed finished');
    return r;
  });

  const tSite = (async () => {
    const cc = new Collector();
    if (!page) {
      skipTask(cc, [['seo.title', 'seo'], ['functionality.broken_internal_links', 'functionality']], 'The website refused automated requests, so pages could not be crawled.');
      return { cc, crawl: null as CrawlResult | null, files: null as SiteFiles | null };
    }
    const files = await fetchSiteFiles(pageUrl, BOT_NAME, page.tlsInvalid);
    const crawl = await crawlSite(page, { robots: files.robots.rules, ignoreTlsErrors: page.tlsInvalid });
    evaluateSeo(cc, crawl.pages[0]!, crawl, files, page.headers);
    evaluateLinks(cc, crawl, pageUrl);
    evaluateMixedContent(cc, crawl.pages);
    await bump('Crawl finished');
    return { cc, crawl, files };
  })();

  const tSecurity = (async () => {
    const cc = new Collector();
    if (!page) {
      skipTask(cc, [['security.ssl', 'security'], ['security.hsts', 'security']], 'The website refused automated requests.');
      return cc;
    }
    evaluateHeaders(cc, page.url, page.headers);
    if (page.url.startsWith('https:')) evaluateCertificate(cc, new URL(page.url).hostname, await fetchCertificate(new URL(page.url).hostname));
    else cc.skip('security.ssl', 'security', 'The website does not use HTTPS, so there is no certificate to check.');
    await bump('Security checks finished');
    return cc;
  })();

  const tBrowser = runBrowserChecks(pageUrl, String(ctx.auditId)).then(async (r) => {
    await bump('Browser checks finished');
    return r;
  });

  const [psi, site, security, browser] = await Promise.allSettled([tPsi, tSite, tSecurity, tBrowser]);
  if (signal.aborted) throw new AppError(504, 'EXTERNAL_API_ERROR', 'The audit took too long and was stopped.');

  let pagespeedScores: PageSpeedScores = {};
  if (psi.status === 'fulfilled') {
    const r: PageSpeedResult = psi.value;
    collector.merge(r.collector);
    pagespeedScores = r.scores;
    raw.pagespeed = r.runs.map((x) => ({ strategy: x.strategy, scores: x.scores, metrics: x.metrics }));
    await recordUsage({ userId: ctx.userId, service: 'pagespeed', units: r.runs.length, cost: 0, leadId: ctx.leadId });
  } else {
    logger.warn({ err: psi.reason }, 'PageSpeed task crashed');
    skipTask(collector, [['performance.mobile.score', 'performance'], ['performance.desktop.score', 'performance']], 'PageSpeed could not run.');
  }

  if (site.status === 'fulfilled') {
    collector.merge(site.value.cc);
    const { crawl, files } = site.value;
    if (crawl) {
      raw.crawl = {
        pagesCrawled: crawl.pages.length,
        pages: crawl.pages.map((p) => ({ url: p.url, status: p.status, title: p.title, timeMs: p.timeMs })),
        brokenInternal: crawl.brokenInternal.length,
        brokenExternal: crawl.brokenExternal.length,
        externalChecked: crawl.externalChecked,
        skippedByRobots: crawl.skippedByRobots,
        reachedPageLimit: crawl.reachedPageLimit,
        deadlineHit: crawl.deadlineHit,
      };
    }
    if (files) raw.siteFiles = { robotsFound: files.robots.found, sitemap: files.sitemap };
  } else {
    logger.warn({ err: site.reason }, 'Crawl task crashed');
    skipTask(collector, [['seo.title', 'seo'], ['functionality.broken_internal_links', 'functionality'], ['security.mixed_content', 'security']], 'The site crawl could not complete.');
  }

  if (security.status === 'fulfilled') collector.merge(security.value);
  else {
    logger.warn({ err: security.reason }, 'Security task crashed');
    skipTask(collector, [['security.ssl', 'security'], ['security.hsts', 'security']], 'The security checks could not complete.');
  }

  let browserResult: BrowserResult | null = null;
  if (browser.status === 'fulfilled') {
    browserResult = browser.value;
    collector.merge(browserResult.collector);
    raw.browser = browserResult.raw;
  } else {
    logger.warn({ err: browser.reason }, 'Browser task crashed');
    skipTask(collector, [['mobile.viewport', 'mobile'], ['functionality.js_errors', 'functionality']], 'The browser checks could not complete.');
  }

  await persist(ctx, lead, collector, raw, browserResult?.screenshots ?? [], pagespeedScores, false, signal);
}

async function persist(
  ctx: RunContext,
  lead: InstanceType<typeof Lead>,
  collector: Collector,
  raw: Record<string, unknown>,
  screenshots: BrowserResult['screenshots'],
  pagespeed: PageSpeedScores,
  siteDown: boolean,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new AppError(504, 'EXTERNAL_API_ERROR', 'The audit took too long and was stopped.');
  await setProgress(ctx, { step: 'Calculating scores', progress: 90 });

  const { scores, healthScore: computed } = computeScores(collector.issues, collector.checks, pagespeed);
  // A website that cannot be opened has nothing healthy about it.
  const healthScore = siteDown ? 0 : computed;
  if (siteDown) scores.availability = 0;

  const shotDocs = screenshots.length
    ? await Screenshot.insertMany(screenshots.map((s) => ({ userId: ctx.userId, auditId: ctx.auditId, leadId: ctx.leadId, ...s })))
    : [];
  const shotId = (type: 'desktop' | 'mobile') => shotDocs.find((d) => d.type === type)?._id;

  if (collector.issues.length) {
    await Issue.insertMany(
      collector.issues.map((i) => ({
        userId: ctx.userId,
        auditId: ctx.auditId,
        leadId: ctx.leadId,
        checkId: i.checkId,
        category: i.category,
        severity: i.severity,
        title: i.title,
        impact: i.impact ?? '',
        fixHint: i.fixHint,
        evidence: { url: i.evidence.url, value: i.evidence.value, screenshotId: i.evidence.screenshot ? shotId(i.evidence.screenshot) : undefined },
      })),
    );
  }

  const leadScore = computeLeadScore({
    issues: collector.issues,
    siteDown,
    hasEmail: !!lead.email,
    hasPhone: !!lead.phone,
    rating: lead.rating ?? null,
  });

  const finishedAt = new Date();
  await Audit.updateOne(
    { _id: ctx.auditId },
    {
      $set: {
        siteDown,
        healthScore,
        scores,
        checks: collector.checks,
        rawData: raw,
        finishedAt,
        // Reset the AI text of a previous run. When Claude is configured the explanation is queued right away,
        // so the "done" event the browser receives already says the explanation is on its way.
        'ai.status': getKey('ai') ? 'queued' : 'none',
        'ai.attempts': 0,
        'ai.error': null,
        'ai.summary': '',
        'ai.priorities': [],
      },
    },
  );
  await Lead.updateOne(
    { _id: ctx.leadId, userId: ctx.userId },
    {
      $set: {
        healthScore,
        leadScore,
        issueCount: collector.issues.length,
        siteDown,
        lastAuditId: ctx.auditId,
        lastAuditAt: finishedAt,
        ...(lead.status === 'new' ? { status: 'audited' } : {}),
      },
    },
  );
  await logActivity(ctx.userId, ctx.leadId, 'audit_done', {
    auditId: String(ctx.auditId),
    healthScore,
    issues: collector.issues.length,
    checksRun: collector.checks.filter((c) => c.status !== 'skipped').length,
    siteDown,
  });
  await setProgress(ctx, { status: 'done', step: siteDown ? 'Done (website is down)' : 'Done', progress: 100, healthScore });
  logger.info({ auditId: String(ctx.auditId), healthScore, issues: collector.issues.length }, 'Audit finished');
}

export const AUDIT_TIMEOUT_MS = 150_000;
