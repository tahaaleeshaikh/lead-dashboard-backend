import type { Types } from 'mongoose';
import { dto } from '../lib/dto.js';
import { AppError } from '../lib/errors.js';
import { publishAudit } from '../lib/events.js';
import { Audit, Issue, Screenshot, AUDIT_STATUSES, type AuditStatus } from '../models/audit.js';
import { Lead } from '../models/lead.js';
import { cancelAuditJobs, enqueueAnalysisJob, enqueueAuditJob } from '../jobs/queue.js';
import { logActivity } from './activity.service.js';

const ACTIVE: AuditStatus[] = ['queued', 'running'];

/** Queues an audit for one lead. Throws CONFLICT when one is already queued or running. */
export async function enqueueAudit(userId: Types.ObjectId, leadId: Types.ObjectId): Promise<string> {
  const lead = await Lead.findOne({ _id: leadId, userId }).lean();
  if (!lead) throw AppError.notFound('Lead not found.');
  const active = await Audit.exists({ userId, leadId, status: { $in: ACTIVE } });
  if (active) throw AppError.conflict('An audit for this lead is already queued or running.');

  const audit = await Audit.create({ userId, leadId, status: 'queued', step: 'Waiting in queue', progress: 0 });
  await logActivity(userId, leadId, 'audit_queued', { auditId: String(audit._id) });
  publishAudit({ userId: String(userId), auditId: String(audit._id), leadId: String(leadId), status: 'queued', step: 'Waiting in queue', progress: 0 });
  await enqueueAuditJob(String(audit._id));
  return String(audit._id);
}

export interface BulkAuditResult {
  queued: { leadId: string; auditId: string }[];
  skipped: { leadId: string; reason: string }[];
}

export async function enqueueAudits(userId: Types.ObjectId, leadIds: Types.ObjectId[]): Promise<BulkAuditResult> {
  const result: BulkAuditResult = { queued: [], skipped: [] };
  for (const leadId of leadIds) {
    try {
      result.queued.push({ leadId: String(leadId), auditId: await enqueueAudit(userId, leadId) });
    } catch (e) {
      result.skipped.push({ leadId: String(leadId), reason: e instanceof AppError ? e.message : 'Could not queue the audit.' });
    }
  }
  return result;
}

export async function retryAudit(userId: Types.ObjectId, auditId: Types.ObjectId): Promise<void> {
  const audit = await Audit.findOne({ _id: auditId, userId });
  if (!audit) throw AppError.notFound('Audit not found.');
  if (audit.status !== 'failed' && audit.status !== 'cancelled') throw AppError.conflict('Only failed or cancelled audits can be retried.');
  const active = await Audit.exists({ userId, leadId: audit.leadId, status: { $in: ACTIVE } });
  if (active) throw AppError.conflict('Another audit for this lead is already queued or running.');
  await Audit.updateOne(
    { _id: auditId },
    { $set: { status: 'queued', step: 'Waiting in queue', progress: 0, attempts: 0, error: null, finishedAt: null } },
  );
  publishAudit({ userId: String(userId), auditId: String(auditId), leadId: String(audit.leadId), status: 'queued', step: 'Waiting in queue', progress: 0 });
  await enqueueAuditJob(String(auditId));
}

export async function cancelAudit(userId: Types.ObjectId, auditId: Types.ObjectId): Promise<void> {
  const audit = await Audit.findOneAndUpdate(
    { _id: auditId, userId, status: 'queued' },
    { $set: { status: 'cancelled', step: 'Cancelled', progress: 0, finishedAt: new Date() } },
  );
  if (!audit) {
    const exists = await Audit.exists({ _id: auditId, userId });
    if (!exists) throw AppError.notFound('Audit not found.');
    throw AppError.conflict('Only queued audits can be cancelled.');
  }
  await cancelAuditJobs([String(auditId)]);
  publishAudit({ userId: String(userId), auditId: String(auditId), leadId: String(audit.leadId), status: 'cancelled', step: 'Cancelled', progress: 0 });
}

export async function listQueue(userId: Types.ObjectId, opts: { status?: AuditStatus[]; page: number; pageSize: number }) {
  const filter: Record<string, unknown> = { userId };
  if (opts.status?.length) filter.status = { $in: opts.status };
  const [rows, total] = await Promise.all([
    Audit.find(filter)
      .sort({ createdAt: -1 })
      .skip((opts.page - 1) * opts.pageSize)
      .limit(opts.pageSize)
      .select('-rawData -checks')
      .lean(),
    Audit.countDocuments(filter),
  ]);
  const leads = await Lead.find({ userId, _id: { $in: rows.map((r) => r.leadId) } })
    .select('businessName websiteUrl domain')
    .lean();
  const byId = new Map(leads.map((l) => [String(l._id), l]));
  const data = rows.map((r) => ({
    ...dto(r),
    lead: byId.get(String(r.leadId)) ? { id: String(r.leadId), businessName: byId.get(String(r.leadId))!.businessName, websiteUrl: byId.get(String(r.leadId))!.websiteUrl } : null,
  }));
  const counts = await Audit.aggregate<{ _id: AuditStatus; n: number }>([{ $match: { userId } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const summary = Object.fromEntries(AUDIT_STATUSES.map((s) => [s, counts.find((c) => c._id === s)?.n ?? 0]));
  return { data, total, summary };
}

export async function getAuditDetail(userId: Types.ObjectId, auditId: Types.ObjectId) {
  const audit = await Audit.findOne({ _id: auditId, userId }).lean();
  if (!audit) throw AppError.notFound('Audit not found.');
  const [issues, screenshots] = await Promise.all([
    Issue.find({ auditId, userId }).sort({ createdAt: 1 }).lean(),
    Screenshot.find({ auditId, userId }).select('type width height createdAt').lean(),
  ]);
  const order = { critical: 0, warning: 1, info: 2 } as const;
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  const checks = audit.checks ?? [];
  return {
    audit: { ...dto(audit), rawData: undefined, checks },
    issues: issues.map(dto),
    screenshots: screenshots.map((s) => ({ ...dto(s), url: `/api/screenshots/${String(s._id)}/file` })),
    stats: {
      checksRun: checks.filter((c) => c.status !== 'skipped').length,
      checksPassed: checks.filter((c) => c.status === 'passed').length,
      checksFailed: checks.filter((c) => c.status === 'failed').length,
      checksSkipped: checks.filter((c) => c.status === 'skipped').length,
    },
  };
}

export async function listLeadAudits(userId: Types.ObjectId, leadId: Types.ObjectId) {
  const rows = await Audit.find({ userId, leadId }).sort({ createdAt: -1 }).limit(20).select('status healthScore createdAt finishedAt step progress siteDown error').lean();
  return rows.map(dto);
}

/** Queues the AI explanation of a finished audit (also used to regenerate it). */
export async function queueAnalysis(userId: Types.ObjectId, auditId: Types.ObjectId): Promise<void> {
  const audit = await Audit.findOne({ _id: auditId, userId }).select('status ai.status').lean();
  if (!audit) throw AppError.notFound('Audit not found.');
  if (audit.status !== 'done') throw AppError.conflict('The audit has not finished yet.');
  if (audit.ai?.status === 'queued' || audit.ai?.status === 'running') throw AppError.conflict('The explanation is already being written.');
  await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'queued', 'ai.error': null, 'ai.attempts': 0 } });
  await enqueueAnalysisJob(String(auditId));
}
