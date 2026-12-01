import fs from 'node:fs/promises';
import nodemailer from 'nodemailer';
import type { Types } from 'mongoose';
import { env } from '../config/env.js';
import { dto } from '../lib/dto.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { resolveStoragePath } from '../lib/storage.js';
import { Audit, Issue } from '../models/audit.js';
import { Email, Unsubscribe, LANGUAGES, TONES } from '../models/email.js';
import { Lead } from '../models/lead.js';
import { Report } from '../models/report.js';
import { Settings } from '../models/settings.js';
import { logActivity } from './activity.service.js';
import { jsonCall } from './ai.service.js';
import { buildAnalysisInput } from './analysis.service.js';
import { EMAIL_SYSTEM, LANGUAGE_NAME, TONE_RULE, bodyToHtml, buildFooter, draftProblem, draftSchema, isEuUk, publicApiUrl, unsubscribeToken } from './emailCompose.service.js';
import { recordUsage } from './usage.service.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MIN_GAP_MS = 60_000; // minimum gap between two sends

export function emailConfigured(): boolean {
  const e = env();
  return !!(e.SMTP_HOST && e.EMAIL_FROM_ADDRESS);
}

function transporter() {
  const e = env();
  if (!emailConfigured()) throw new AppError(400, 'API_KEY_MISSING', 'Email sending is not set up on the server. Please contact your administrator.');
  return nodemailer.createTransport({
    host: e.SMTP_HOST,
    port: e.SMTP_PORT,
    secure: e.SMTP_SECURE,
    auth: e.SMTP_USER ? { user: e.SMTP_USER, pass: e.SMTP_PASS ?? '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

function mapSmtpError(err: unknown): AppError {
  const e = err as { code?: string; responseCode?: number; message?: string };
  logger.warn({ code: e.code, responseCode: e.responseCode }, 'SMTP error');
  if (e.code === 'EAUTH' || e.responseCode === 535) return new AppError(502, 'EXTERNAL_API_ERROR', 'The email account rejected the login. Please contact your administrator.');
  if (e.code === 'ECONNECTION' || e.code === 'ETIMEDOUT' || e.code === 'ESOCKET' || e.code === 'EDNS') return new AppError(502, 'EXTERNAL_API_ERROR', 'Could not connect to the email server. Please try again later.');
  if (e.responseCode && e.responseCode >= 550 && e.responseCode < 560) return new AppError(422, 'VALIDATION_ERROR', 'The recipient address was refused by the mail server.');
  return new AppError(502, 'EXTERNAL_API_ERROR', 'The email could not be sent. Please try again.');
}

export async function isUnsubscribed(email: string): Promise<boolean> {
  return !!(await Unsubscribe.exists({ email: email.trim().toLowerCase() }));
}

// ---------------------------------------------------------------- drafts

export interface DraftOptions {
  tone: (typeof TONES)[number];
  language: (typeof LANGUAGES)[number];
}

/** Only the business's own apps (never a "possible" name match), and only what the store and reviews showed. */
function appFacts(apps: { match?: string | null; name: string; store: string; rating?: number | null; problems: { text: string }[]; complaints?: { topic: string; count: number }[] | null; reviewsRead?: number | null; features?: { name: string }[] | null }[]) {
  const app = apps.find((a) => a.match !== 'possible' && (a.problems.length || a.complaints?.length));
  if (!app) return undefined;
  return {
    name: app.name,
    store: app.store === 'apple' ? 'App Store' : 'Google Play',
    rating: app.rating ?? null,
    problems: app.problems.map((p) => p.text),
    userComplaints: (app.complaints ?? []).map((c) => `${c.topic} (${c.count} of ${app.reviewsRead ?? 0} recent reviews)`),
    features: (app.features ?? []).map((f) => f.name),
  };
}

export async function createDraft(userId: Types.ObjectId, leadId: Types.ObjectId, opts: DraftOptions) {
  const lead = await Lead.findOne({ _id: leadId, userId });
  if (!lead) throw AppError.notFound('Lead not found.');
  const audit = await Audit.findOne({ userId, leadId, status: 'done' }).sort({ finishedAt: -1 });
  if (!audit) throw AppError.conflict('Run an audit first. Emails are written from audit results.');
  const settings = await Settings.findOne({ userId }).lean();
  const issues = await Issue.find({ userId, auditId: audit._id, hidden: false }).lean();
  if (issues.length === 0 && !audit.siteDown) throw AppError.conflict('No problems were found for this website, so there is nothing to write about.');

  const sevRank = { critical: 0, warning: 1, info: 2 } as const;
  const top = [...issues].sort((a, b) => sevRank[a.severity] - sevRank[b.severity]).slice(0, 5);
  const facts = {
    ...buildAnalysisInput({ businessName: lead.businessName, niche: lead.niche, city: lead.city, rating: lead.rating, email: lead.email, phone: lead.phone, siteDown: audit.siteDown }, audit.healthScore, top),
    totalIssuesFound: issues.length,
    summary: audit.ai?.summary || undefined,
    agencyName: settings?.agencyName || 'our agency',
    reportAttached: true,
    mobileApp: appFacts(lead.apps ?? []),
  };
  const user = `Write the email.\nLanguage: ${LANGUAGE_NAME[opts.language]}\nTone: ${TONE_RULE[opts.tone]}\n\nAudit facts (JSON):\n${JSON.stringify(facts)}`;

  const { data, model } = await jsonCall({
    userId,
    leadId,
    task: 'strong',
    system: EMAIL_SYSTEM,
    user,
    maxTokens: 900,
    note: 'email draft',
    schema: draftSchema,
    check: (d) => draftProblem(d),
  });

  const report = await Report.findOne({ userId, leadId }).sort({ createdAt: -1 }).select('_id').lean();
  const doc = await Email.create({
    userId,
    leadId,
    auditId: audit._id,
    reportId: report?._id,
    to: lead.email || '',
    subject: data.subject,
    body: data.body,
    tone: opts.tone,
    language: opts.language,
    status: 'draft',
    model,
  });
  await logActivity(userId, leadId, 'email_drafted', { emailId: String(doc._id), tone: opts.tone, language: opts.language });
  return doc;
}

export async function listEmails(userId: Types.ObjectId, leadId: Types.ObjectId) {
  if (!(await Lead.exists({ _id: leadId, userId }))) throw AppError.notFound('Lead not found.');
  const rows = await Email.find({ userId, leadId }).sort({ createdAt: -1 }).limit(30).lean();
  return rows.map(dto);
}

export interface EmailPatch {
  to?: string;
  subject?: string;
  body?: string;
  reportId?: string | null;
}

export async function updateEmail(userId: Types.ObjectId, emailId: Types.ObjectId, patch: EmailPatch) {
  const email = await Email.findOne({ _id: emailId, userId });
  if (!email) throw AppError.notFound('Email not found.');
  if (email.status === 'sent' || email.status === 'sending') throw AppError.conflict('A sent email cannot be edited.');
  if (patch.to !== undefined) email.to = patch.to.trim().toLowerCase();
  if (patch.subject !== undefined) email.subject = patch.subject;
  if (patch.body !== undefined) email.body = patch.body;
  if (patch.reportId !== undefined) {
    if (patch.reportId === null) email.reportId = undefined;
    else {
      const r = await Report.exists({ _id: patch.reportId, userId, leadId: email.leadId });
      if (!r) throw AppError.validation('That report does not belong to this lead.', { fields: { reportId: 'Choose a report of this lead' } });
      email.reportId = patch.reportId as never;
    }
  }
  // Any edit after approval needs a new approval
  if (email.status === 'approved' || email.status === 'failed') email.status = 'draft';
  await email.save();
  return dto(email.toObject());
}

export async function deleteEmail(userId: Types.ObjectId, emailId: Types.ObjectId) {
  const r = await Email.deleteOne({ _id: emailId, userId, status: { $in: ['draft', 'approved', 'failed'] } });
  if (r.deletedCount === 0) throw AppError.conflict('Only drafts can be deleted.');
}

// ---------------------------------------------------------------- sending

export interface SendCheck {
  ok: boolean;
  problems: string[];
  warnings: string[];
}

/** Everything that must be true before an email may leave: used by the UI (preflight) and enforced again on send. */
export async function preflight(userId: Types.ObjectId, emailId: Types.ObjectId): Promise<SendCheck> {
  const email = await Email.findOne({ _id: emailId, userId });
  if (!email) throw AppError.notFound('Email not found.');
  const lead = await Lead.findOne({ _id: email.leadId, userId }).lean();
  const settings = await Settings.findOne({ userId }).lean();
  const problems: string[] = [];
  const warnings: string[] = [];

  if (!emailConfigured()) problems.push('Email sending is not set up on the server.');
  if (!email.to || !EMAIL_RE.test(email.to)) problems.push('Enter a valid recipient email address.');
  else if (await isUnsubscribed(email.to)) problems.push('This address has unsubscribed and can never be emailed again.');
  if (!email.subject.trim()) problems.push('The subject is empty.');
  if (email.body.trim().length < 20) problems.push('The message is too short.');
  if (!settings?.address?.trim()) problems.push('Add your business address in Settings. It is required in every outreach email.');
  if (!settings?.agencyName?.trim()) problems.push('Add your agency name in Settings.');
  if (!email.reportId) warnings.push('No PDF report is attached.');
  if (lead && isEuUk(lead.country)) warnings.push('This business is in the EU or UK. GDPR and PECR rules apply: cold emails are only allowed to company addresses with a clear opt-out, and you must be able to show a legitimate interest.');
  if (/^(info|contact|hello|sales)@/i.test(email.to) === false && /@(gmail|yahoo|hotmail|outlook)\./i.test(email.to)) warnings.push('This looks like a personal mailbox, not a company address.');
  return { ok: problems.length === 0, problems, warnings };
}

export async function approveEmail(userId: Types.ObjectId, emailId: Types.ObjectId) {
  const check = await preflight(userId, emailId);
  if (!check.ok) throw AppError.validation(check.problems[0]!, { problems: check.problems });
  const email = await Email.findOneAndUpdate({ _id: emailId, userId, status: { $in: ['draft', 'failed', 'approved'] } }, { $set: { status: 'approved', approvedAt: new Date() } }, { returnDocument: 'after' });
  if (!email) throw AppError.conflict('This email can no longer be approved.');
  return dto(email.toObject());
}

async function build(userId: Types.ObjectId, email: InstanceType<typeof Email>, to: string, markTest: boolean) {
  const settings = await Settings.findOne({ userId }).lean();
  const unsubscribeUrl = `${publicApiUrl()}/api/public/unsubscribe/${unsubscribeToken(to, String(userId))}`;
  const footer = buildFooter({ agencyName: settings?.agencyName ?? '', address: settings?.address ?? '', unsubscribeUrl });
  const attachments: { filename: string; content: Buffer; contentType: string }[] = [];
  if (email.reportId) {
    const report = await Report.findOne({ _id: email.reportId, userId }).lean();
    if (report) {
      try {
        attachments.push({ filename: report.fileName, content: await fs.readFile(resolveStoragePath(report.file)), contentType: 'application/pdf' });
      } catch {
        throw new AppError(409, 'CONFLICT', 'The PDF report file is missing. Generate the report again.');
      }
    }
  }
  const from = settings?.agencyName ? `"${settings.agencyName.replace(/"/g, '')}" <${env().EMAIL_FROM_ADDRESS}>` : env().EMAIL_FROM_ADDRESS!;
  return {
    from,
    to,
    replyTo: settings?.contactEmail || undefined,
    subject: markTest ? `[TEST] ${email.subject}` : email.subject,
    text: email.body + footer.text,
    html: bodyToHtml(email.body) + footer.html,
    attachments,
    headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}

/** Sends the email to the signed-in user's own address to check how it looks. Not counted as outreach. */
export async function sendTest(userId: Types.ObjectId, emailId: Types.ObjectId, toAddress: string) {
  const email = await Email.findOne({ _id: emailId, userId });
  if (!email) throw AppError.notFound('Email not found.');
  if (!EMAIL_RE.test(toAddress)) throw AppError.validation('Enter a valid email address.', { fields: { to: 'Enter a valid email address' } });
  const settings = await Settings.findOne({ userId }).lean();
  if (!settings?.address?.trim()) throw AppError.validation('Add your business address in Settings first. It appears in every email.');
  const message = await build(userId, email, toAddress.toLowerCase(), true);
  try {
    await transporter().sendMail(message);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw mapSmtpError(err);
  }
  await logActivity(userId, email.leadId, 'email_test_sent', { emailId: String(email._id), to: toAddress });
}

/** Messages sent in the last 24 hours (outreach only), for the daily limit. */
export async function sentToday(userId: Types.ObjectId): Promise<number> {
  return Email.countDocuments({ userId, status: 'sent', sentAt: { $gte: new Date(Date.now() - 86_400_000) } });
}

export async function sendEmail(userId: Types.ObjectId, emailId: Types.ObjectId) {
  const settings = await Settings.findOne({ userId }).lean();
  const preview = await Email.findOne({ _id: emailId, userId }).lean();
  if (!preview) throw AppError.notFound('Email not found.');
  if (preview.status === 'sent') throw AppError.conflict('This email was already sent.');
  // Human approval first, unless the owner switched on auto-approve in Settings
  if (preview.status !== 'approved' && !settings?.autoApprove) throw AppError.conflict('Approve this email before sending.');

  const check = await preflight(userId, emailId);
  if (!check.ok) throw AppError.validation(check.problems[0]!, { problems: check.problems });

  const limit = settings?.dailyLimit ?? 20;
  if (limit > 0 && (await sentToday(userId)) >= limit) {
    throw new AppError(429, 'RATE_LIMITED', `You reached your daily limit of ${limit} emails. This protects your sender reputation. Try again tomorrow or raise the limit in Settings.`);
  }
  const last = await Email.findOne({ userId, status: 'sent' }).sort({ sentAt: -1 }).select('sentAt').lean();
  if (last?.sentAt && Date.now() - last.sentAt.getTime() < MIN_GAP_MS) {
    const wait = Math.ceil((MIN_GAP_MS - (Date.now() - last.sentAt.getTime())) / 1000);
    throw new AppError(429, 'RATE_LIMITED', `Please wait ${wait} seconds between emails.`);
  }

  // Claim the email atomically so a double click can never send twice
  const email = await Email.findOneAndUpdate({ _id: emailId, userId, status: { $in: ['approved', 'draft', 'failed'] } }, { $set: { status: 'sending', error: null } }, { returnDocument: 'after' });
  if (!email) throw AppError.conflict('This email is already being sent.');

  try {
    const message = await build(userId, email, email.to, false);
    const info = await transporter().sendMail(message);
    email.status = 'sent';
    email.sentAt = new Date();
    email.messageId = info.messageId;
    await email.save();
    await Lead.updateOne({ _id: email.leadId, userId, status: { $in: ['new', 'audited'] } }, { $set: { status: 'emailed' } });
    await recordUsage({ userId, leadId: email.leadId, service: 'email', units: 1, cost: 0, note: 'outreach email' });
    await logActivity(userId, email.leadId, 'email_sent', { emailId: String(email._id), to: email.to, subject: email.subject, withReport: !!message.attachments.length });
    return dto(email.toObject());
  } catch (err) {
    const app = err instanceof AppError ? err : mapSmtpError(err);
    email.status = 'failed';
    email.error = app.message;
    await email.save();
    await logActivity(userId, email.leadId, 'email_failed', { emailId: String(email._id), error: app.message }).catch(() => undefined);
    throw app;
  }
}

/** Public unsubscribe: remembers the address forever. Idempotent. */
export async function unsubscribe(token: string): Promise<{ email: string } | null> {
  const t = await import('./emailCompose.service.js').then((m) => m.readUnsubscribeToken(token));
  if (!t) return null;
  await Unsubscribe.updateOne({ email: t.email }, { $setOnInsert: { email: t.email, userId: t.userId } }, { upsert: true });
  return { email: t.email };
}
