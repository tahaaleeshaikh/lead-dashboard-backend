import type { Request, Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { auditEvents, type AuditEvent } from '../lib/events.js';
import { created, ok } from '../lib/respond.js';
import { resolveStoragePath } from '../lib/storage.js';
import { uid } from '../middleware/auth.js';
import { body, idParam, objectId, pagination, query } from '../middleware/validate.js';
import { AUDIT_STATUSES, Issue, Screenshot } from '../models/audit.js';
import { Lead } from '../models/lead.js';
import { logActivity } from '../services/activity.service.js';
import * as audits from '../services/audit.service.js';

const bulkSchema = z.object({ leadIds: z.array(objectId).min(1, 'Select at least one lead').max(100) }).strict();

const queueSchema = pagination.extend({
  status: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',') : undefined))
    .pipe(z.array(z.enum(AUDIT_STATUSES)).optional()),
});

const issuePatchSchema = z
  .object({ hidden: z.boolean(), editedText: z.string().max(2000) })
  .partial()
  .strict();

export async function startForLead(req: Request, res: Response) {
  const auditId = await audits.enqueueAudit(uid(req), idParam(req));
  created(res, { auditId });
}

export async function bulk(req: Request, res: Response) {
  const { leadIds } = body(req, bulkSchema);
  ok(res, await audits.enqueueAudits(uid(req), leadIds.map((i) => new Types.ObjectId(i))));
}

export async function queue(req: Request, res: Response) {
  const q = query(req, queueSchema);
  const { data, total, summary } = await audits.listQueue(uid(req), q);
  ok(res, data, { page: q.page, pageSize: q.pageSize, total, summary });
}

export async function detail(req: Request, res: Response) {
  ok(res, await audits.getAuditDetail(uid(req), idParam(req)));
}

export async function forLead(req: Request, res: Response) {
  ok(res, await audits.listLeadAudits(uid(req), idParam(req)));
}

export async function retry(req: Request, res: Response) {
  await audits.retryAudit(uid(req), idParam(req));
  ok(res, { queued: true });
}

export async function cancel(req: Request, res: Response) {
  await audits.cancelAudit(uid(req), idParam(req));
  ok(res, { cancelled: true });
}

/** Server-Sent Events: live audit progress, only for the signed-in user's audits. */
export function stream(req: Request, res: Response) {
  const userId = String(uid(req));
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 3000\n: connected\n\n');

  const onEvent = (e: AuditEvent) => {
    if (e.userId !== userId) return;
    const { userId: _omit, ...payload } = e;
    res.write(`event: audit\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  auditEvents.on('audit', onEvent);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(heartbeat);
    auditEvents.off('audit', onEvent);
  });
}

export async function patchIssue(req: Request, res: Response) {
  const userId = uid(req);
  const patch = body(req, issuePatchSchema);
  const issue = await Issue.findOneAndUpdate({ _id: idParam(req), userId }, { $set: patch }, { returnDocument: 'after' }).lean();
  if (!issue) throw AppError.notFound('Issue not found.');
  if (patch.hidden !== undefined) {
    await logActivity(userId, issue.leadId, 'issue_hidden', { issueId: String(issue._id), hidden: patch.hidden, title: issue.title });
    const lead = await Lead.findOne({ _id: issue.leadId, userId }).select('lastAuditId').lean();
    if (lead?.lastAuditId && String(lead.lastAuditId) === String(issue.auditId)) {
      const visible = await Issue.countDocuments({ auditId: issue.auditId, userId, hidden: false });
      await Lead.updateOne({ _id: issue.leadId, userId }, { $set: { issueCount: visible } });
    }
  }
  if (patch.editedText !== undefined) await logActivity(userId, issue.leadId, 'issue_edited', { issueId: String(issue._id), title: issue.title });
  const { _id, userId: _u, __v, ...rest } = issue as Record<string, unknown>;
  ok(res, { id: String(_id), ...rest });
}

export async function screenshotFile(req: Request, res: Response) {
  const shot = await Screenshot.findOne({ _id: idParam(req), userId: uid(req) }).lean();
  if (!shot) throw AppError.notFound('Screenshot not found.');
  res.set({ 'Cache-Control': 'private, max-age=3600', 'Content-Type': 'image/jpeg' });
  res.sendFile(resolveStoragePath(shot.file), (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: { code: 'NOT_FOUND', message: 'The screenshot file is missing.' } });
  });
}
