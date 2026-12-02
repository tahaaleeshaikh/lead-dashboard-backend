import type { Types } from 'mongoose';
import { dto } from '../lib/dto.js';
import { Audit } from '../models/audit.js';
import { Email } from '../models/email.js';
import { Lead } from '../models/lead.js';

export async function overview(userId: Types.ObjectId, from: Date, to: Date) {
  const range = { $gte: from, $lte: to };
  const [leadsFound, auditsCompleted, auditsFailed, auditsActive, siteDown, healthAgg, perDay, topIssues, failed] = await Promise.all([
    Lead.countDocuments({ userId, createdAt: range }),
    Audit.countDocuments({ userId, status: 'done', finishedAt: range }),
    Audit.countDocuments({ userId, status: 'failed', finishedAt: range }),
    Audit.countDocuments({ userId, status: { $in: ['queued', 'running'] } }),
    Lead.countDocuments({ userId, siteDown: true }),
    Lead.aggregate<{ avg: number }>([
      { $match: { userId, healthScore: { $type: 'number' } } },
      { $group: { _id: null, avg: { $avg: '$healthScore' } } },
    ]),
    Lead.aggregate<{ _id: string; count: number }>([
      { $match: { userId, createdAt: range } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
    // Most common problems across each lead's latest audit (hidden issues excluded)
    Lead.aggregate<{ _id: string; count: number; title: string; category: string; severity: string }>([
      { $match: { userId, lastAuditId: { $exists: true } } },
      { $lookup: { from: 'issues', localField: 'lastAuditId', foreignField: 'auditId', as: 'issue' } },
      { $unwind: '$issue' },
      { $match: { 'issue.hidden': false } },
      { $group: { _id: '$issue.checkId', count: { $sum: 1 }, title: { $first: '$issue.title' }, category: { $first: '$issue.category' }, severity: { $first: '$issue.severity' } } },
      { $sort: { count: -1 } },
      { $limit: 8 },
    ]),
    Audit.find({ userId, status: 'failed' }).sort({ finishedAt: -1 }).limit(5).select('leadId error finishedAt').lean(),
  ]);

  const analytics = await leadAnalytics(userId, range);

  const failedLeads = await Lead.find({ userId, _id: { $in: failed.map((f) => f.leadId) } }).select('businessName').lean();
  const names = new Map(failedLeads.map((l) => [String(l._id), l.businessName]));

  const leadsPerDay = fillDays(perDay, from, to);

  return {
    kpis: {
      leadsFound,
      auditsCompleted,
      auditsFailed,
      auditsActive,
      siteDownLeads: siteDown,
      avgHealthScore: healthAgg[0] ? Math.round(healthAgg[0].avg) : null,
    },
    leadsPerDay,
    auditsPerDay: fillDays(analytics.auditsPerDay, from, to),
    emailsPerDay: fillDays(analytics.emailsPerDay, from, to),
    pipeline: analytics.pipeline,
    health: analytics.health,
    categoryScores: analytics.categoryScores,
    siteTypes: analytics.siteTypes,
    reach: analytics.reach,
    topNiches: analytics.topNiches,
    topCities: analytics.topCities,
    outreach: analytics.outreach,
    topIssues: topIssues.map((t) => ({ checkId: t._id, title: t.title, category: t.category, severity: t.severity, leads: t.count })),
    needsAttention: {
      failedAudits: failed.map((f) => ({ ...dto(f), businessName: names.get(String(f.leadId)) ?? 'Deleted lead' })),
    },
  };
}

type DayCount = { _id: string; count: number };

/** Fills missing days so a chart has a continuous axis. */
function fillDays(rows: DayCount[], from: Date, to: Date) {
  const counts = new Map(rows.map((d) => [d._id, d.count]));
  const days: { date: string; count: number }[] = [];
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  while (cursor.getTime() <= end && days.length < 400) {
    const key = cursor.toISOString().slice(0, 10);
    days.push({ date: key, count: counts.get(key) ?? 0 });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

const perDay = (field: string) => ({ _id: { $dateToString: { format: '%Y-%m-%d', date: `$${field}` } }, count: { $sum: 1 } });
const has = (expr: unknown) => ({ $sum: { $cond: [expr, 1, 0] } });
const nonEmpty = (field: string) => ({ $gt: [{ $strLenCP: { $ifNull: [`$${field}`, ''] } }, 0] });
const notEmptyList = (field: string) => ({ $gt: [{ $size: { $ifNull: [`$${field}`, []] } }, 0] });

/** Breakdowns of all the user's leads (their current state), plus audit and email activity in the period. */
async function leadAnalytics(userId: Types.ObjectId, range: { $gte: Date; $lte: Date }) {
  const [auditsPerDay, emailsPerDay, emailsSent, facets, scoreAgg] = await Promise.all([
    Audit.aggregate<DayCount>([{ $match: { userId, status: 'done', finishedAt: range } }, { $group: perDay('finishedAt') }]),
    Email.aggregate<DayCount>([{ $match: { userId, status: 'sent', sentAt: range } }, { $group: perDay('sentAt') }]),
    Email.countDocuments({ userId, status: 'sent', sentAt: range }),
    Lead.aggregate<{
      status: { _id: string; count: number }[];
      health: { _id: string; count: number }[];
      siteTypes: { _id: string; count: number }[];
      reach: { total: number; email: number; phone: number; whatsapp: number; socials: number; owner: number; apps: number }[];
      niches: { _id: string; count: number; avgHealth: number | null }[];
      cities: { _id: string; count: number; avgHealth: number | null }[];
      deals: { _id: null; won: number }[];
    }>([
      { $match: { userId } },
      {
        $facet: {
          status: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
          health: [
            { $match: { healthScore: { $type: 'number' } } },
            {
              $group: {
                _id: { $switch: { branches: [{ case: { $lt: ['$healthScore', 50] }, then: 'poor' }, { case: { $lt: ['$healthScore', 80] }, then: 'fair' }], default: 'good' } },
                count: { $sum: 1 },
              },
            },
          ],
          siteTypes: [{ $group: { _id: { $ifNull: ['$siteType', ''] }, count: { $sum: 1 } } }],
          reach: [
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                email: has({ $or: [nonEmpty('email'), notEmptyList('emailCandidates')] }),
                phone: has({ $or: [nonEmpty('phone'), notEmptyList('phones')] }),
                whatsapp: has(nonEmpty('whatsappUrl')),
                socials: has({
                  $gt: [{ $size: { $filter: { input: { $objectToArray: { $ifNull: ['$socials', {}] } }, cond: { $gt: [{ $strLenCP: { $ifNull: ['$$this.v', ''] } }, 0] } } } }, 0],
                }),
                owner: has(nonEmpty('ownerName')),
                apps: has(notEmptyList('apps')),
              },
            },
          ],
          niches: [
            { $match: { niche: { $nin: ['', null] } } },
            { $group: { _id: { $toLower: '$niche' }, count: { $sum: 1 }, avgHealth: { $avg: '$healthScore' } } },
            { $sort: { count: -1, _id: 1 } },
            { $limit: 6 },
          ],
          cities: [
            { $match: { city: { $nin: ['', null] } } },
            { $group: { _id: '$city', count: { $sum: 1 }, avgHealth: { $avg: '$healthScore' } } },
            { $sort: { count: -1, _id: 1 } },
            { $limit: 6 },
          ],
          deals: [{ $match: { status: 'won' } }, { $group: { _id: null, won: { $sum: '$dealValue' } } }],
        },
      },
    ]),
    // Average category scores over each lead's latest finished audit
    Lead.aggregate<{ _id: string; avg: number; leads: number }>([
      { $match: { userId, lastAuditId: { $exists: true } } },
      { $lookup: { from: 'audits', localField: 'lastAuditId', foreignField: '_id', as: 'audit' } },
      { $unwind: '$audit' },
      { $match: { 'audit.status': 'done' } },
      { $project: { scores: { $objectToArray: { $ifNull: ['$audit.scores', {}] } } } },
      { $unwind: '$scores' },
      { $match: { 'scores.v': { $type: 'number' } } },
      { $group: { _id: '$scores.k', avg: { $avg: '$scores.v' }, leads: { $sum: 1 } } },
      { $sort: { avg: 1 } },
    ]),
  ]);

  const f = facets[0] ?? { status: [], health: [], siteTypes: [], reach: [], niches: [], cities: [], deals: [] };
  const statusCount = new Map(f.status.map((s) => [s._id, s.count]));
  const count = (s: string) => statusCount.get(s) ?? 0;
  const healthCount = new Map(f.health.map((h) => [h._id, h.count]));
  const reach = f.reach[0] ?? { total: 0, email: 0, phone: 0, whatsapp: 0, socials: 0, owner: 0, apps: 0 };
  // A lead that replied (or went further) was also emailed.
  const contacted = ['emailed', 'opened', 'replied', 'meeting', 'won', 'lost'].reduce((n, s) => n + count(s), 0);
  const replied = ['replied', 'meeting', 'won'].reduce((n, s) => n + count(s), 0);
  const round = (n: number | null) => (n === null ? null : Math.round(n));

  return {
    auditsPerDay,
    emailsPerDay,
    pipeline: (['new', 'audited', 'emailed', 'opened', 'replied', 'meeting', 'won', 'lost'] as const).map((status) => ({ status, count: count(status) })),
    health: { poor: healthCount.get('poor') ?? 0, fair: healthCount.get('fair') ?? 0, good: healthCount.get('good') ?? 0 },
    categoryScores: scoreAgg.map((c) => ({ category: c._id, avg: Math.round(c.avg), leads: c.leads })),
    siteTypes: (['landing', 'app_landing', 'website', 'webapp', ''] as const).map((type) => ({ type, count: f.siteTypes.find((t) => t._id === type)?.count ?? 0 })),
    reach: { total: reach.total, email: reach.email, phone: reach.phone, whatsapp: reach.whatsapp, socials: reach.socials, owner: reach.owner, apps: reach.apps },
    topNiches: f.niches.map((n) => ({ name: n._id, leads: n.count, avgHealth: round(n.avgHealth) })),
    topCities: f.cities.map((c) => ({ name: c._id, leads: c.count, avgHealth: round(c.avgHealth) })),
    outreach: { emailsSent, contacted, replied, won: count('won'), wonValue: f.deals[0]?.won ?? 0 },
  };
}
