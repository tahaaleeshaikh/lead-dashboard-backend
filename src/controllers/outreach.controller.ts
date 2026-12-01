import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { dto } from '../lib/dto.js';
import { created, ok } from '../lib/respond.js';
import { env } from '../config/env.js';
import { resolveStoragePath } from '../lib/storage.js';
import { uid } from '../middleware/auth.js';
import { body, idParam, objectId } from '../middleware/validate.js';
import { Audit } from '../models/audit.js';
import { LANGUAGES, TONES } from '../models/email.js';
import { Lead } from '../models/lead.js';
import { Report } from '../models/report.js';
import { aiAvailable } from '../services/analysis.service.js';
import { queueAnalysis } from '../services/audit.service.js';
import { decideLeadApp, findLeadContacts } from '../services/contacts.service.js';
import * as emails from '../services/email.service.js';
import { generateReport, removeReportFile } from '../services/report.service.js';

// ---- AI analysis ----
export async function explainAudit(req: Request, res: Response) {
  if (!aiAvailable()) throw new AppError(400, 'API_KEY_MISSING', 'The AI connection is not set up on the server. Please contact your administrator.');
  await queueAnalysis(uid(req), idParam(req));
  ok(res, { queued: true });
}

export async function aiStatus(req: Request, res: Response) {
  const a = await Audit.findOne({ _id: idParam(req), userId: uid(req) }).select('ai').lean();
  if (!a) throw AppError.notFound('Audit not found.');
  ok(res, { status: a.ai?.status ?? 'none', error: a.ai?.error ?? null, summary: a.ai?.summary ?? '', generatedAt: a.ai?.generatedAt ?? null });
}

// ---- contacts ----
export async function findContacts(req: Request, res: Response) {
  ok(res, await findLeadContacts(uid(req), idParam(req)));
}

const appDecisionSchema = z
  .object({ store: z.enum(['apple', 'google']), appId: z.string().trim().min(1).max(200), decision: z.enum(['confirm', 'reject']) })
  .strict();

/** The owner confirms an app found by name ("it is theirs") or removes it ("not theirs"). */
export async function decideApp(req: Request, res: Response) {
  ok(res, dto(await decideLeadApp(uid(req), idParam(req), body(req, appDecisionSchema))));
}

// ---- reports ----
const reportSchema = z.object({ issueIds: z.array(objectId).max(200).optional(), note: z.string().max(1000).optional() }).strict();

export async function createReport(req: Request, res: Response) {
  const r = await generateReport(uid(req), idParam(req), body(req, reportSchema));
  created(res, { ...dto(r.toObject()), file: undefined });
}
export async function listLeadReports(req: Request, res: Response) {
  const leadId = idParam(req);
  if (!(await Lead.exists({ _id: leadId, userId: uid(req) }))) throw AppError.notFound('Lead not found.');
  const rows = await Report.find({ userId: uid(req), leadId }).sort({ createdAt: -1 }).limit(20).lean();
  ok(res, rows.map((r) => ({ ...dto(r), file: undefined })));
}
export async function listReports(req: Request, res: Response) {
  const rows = await Report.find({ userId: uid(req) }).sort({ createdAt: -1 }).limit(100).lean();
  const leads = await Lead.find({ userId: uid(req), _id: { $in: rows.map((r) => r.leadId) } }).select('businessName').lean();
  const names = new Map(leads.map((l) => [String(l._id), l.businessName]));
  ok(res, rows.map((r) => ({ ...dto(r), file: undefined, businessName: names.get(String(r.leadId)) ?? 'Deleted lead' })));
}
export async function downloadReport(req: Request, res: Response) {
  const r = await Report.findOne({ _id: idParam(req), userId: uid(req) }).lean();
  if (!r) throw AppError.notFound('Report not found.');
  const inline = req.query.inline === '1';
  // Helmet forbids framing by default. The report preview is shown in an iframe by the dashboard, which may be on another domain.
  res.removeHeader('X-Frame-Options');
  res.set('Content-Security-Policy', `frame-ancestors 'self' ${env().CLIENT_ORIGIN}`);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${r.fileName}"`, 'Cache-Control': 'private, max-age=60' });
  res.sendFile(resolveStoragePath(r.file), (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: { code: 'NOT_FOUND', message: 'The report file is missing. Generate it again.' } });
  });
}
export async function deleteReport(req: Request, res: Response) {
  const r = await Report.findOneAndDelete({ _id: idParam(req), userId: uid(req) }).lean();
  if (!r) throw AppError.notFound('Report not found.');
  await removeReportFile(r.file).catch(() => undefined);
  ok(res, { deleted: true });
}

// ---- emails ----
const draftSchema = z.object({ tone: z.enum(TONES).default('friendly'), language: z.enum(LANGUAGES).default('english') }).strict();
const patchSchema = z
  .object({
    to: z.union([z.email('Enter a valid email address'), z.literal('')]),
    subject: z.string().trim().min(1, 'Enter a subject').max(150),
    body: z.string().max(5000),
    reportId: objectId.nullable(),
  })
  .partial()
  .strict();
const testSchema = z.object({ to: z.email('Enter a valid email address') }).strict();

export async function createDraft(req: Request, res: Response) {
  const d = await emails.createDraft(uid(req), idParam(req), body(req, draftSchema));
  created(res, dto(d.toObject()));
}
export async function listLeadEmails(req: Request, res: Response) {
  ok(res, await emails.listEmails(uid(req), idParam(req)));
}
export async function patchEmail(req: Request, res: Response) {
  ok(res, await emails.updateEmail(uid(req), idParam(req), body(req, patchSchema)));
}
export async function deleteEmail(req: Request, res: Response) {
  await emails.deleteEmail(uid(req), idParam(req));
  ok(res, { deleted: true });
}
export async function preflight(req: Request, res: Response) {
  ok(res, await emails.preflight(uid(req), idParam(req)));
}
export async function approve(req: Request, res: Response) {
  ok(res, await emails.approveEmail(uid(req), idParam(req)));
}
export async function sendTest(req: Request, res: Response) {
  await emails.sendTest(uid(req), idParam(req), body(req, testSchema).to);
  ok(res, { sent: true });
}
export async function send(req: Request, res: Response) {
  ok(res, await emails.sendEmail(uid(req), idParam(req)));
}
