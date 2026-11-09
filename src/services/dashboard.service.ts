import type { Types } from 'mongoose';
import { dto } from '../lib/dto.js';
import { Audit } from '../models/audit.js';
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

  const failedLeads = await Lead.find({ userId, _id: { $in: failed.map((f) => f.leadId) } }).select('businessName').lean();
  const names = new Map(failedLeads.map((l) => [String(l._id), l.businessName]));

  // Fill missing days so the chart has a continuous axis
  const counts = new Map(perDay.map((d) => [d._id, d.count]));
  const leadsPerDay: { date: string; count: number }[] = [];
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  while (cursor.getTime() <= end && leadsPerDay.length < 400) {
    const key = cursor.toISOString().slice(0, 10);
    leadsPerDay.push({ date: key, count: counts.get(key) ?? 0 });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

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
    topIssues: topIssues.map((t) => ({ checkId: t._id, title: t.title, category: t.category, severity: t.severity, leads: t.count })),
    needsAttention: {
      failedAudits: failed.map((f) => ({ ...dto(f), businessName: names.get(String(f.leadId)) ?? 'Deleted lead' })),
    },
  };
}
