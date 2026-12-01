import { Types } from 'mongoose';
import { dto } from '../lib/dto.js';
import { logger } from '../lib/logger.js';
import { AppError } from '../lib/errors.js';
import { removeStoragePath } from '../lib/storage.js';
import { escapeRegex, extractDomain, normalizeWebsiteUrl } from '../lib/url.js';
import { Activity } from '../models/activity.js';
import { Audit, Issue, Screenshot } from '../models/audit.js';
import { Lead, LEAD_STATUSES, type LeadStatus } from '../models/lead.js';
import { cancelAuditJobs, enqueueContactsJob } from '../jobs/queue.js';
import { logActivity } from './activity.service.js';
import { enqueueAudits } from './audit.service.js';

export function whatsappUrl(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? `https://wa.me/${digits}` : '';
}

export interface NewLeadInput {
  businessName: string;
  websiteUrl: string;
  placeId?: string;
  searchId?: Types.ObjectId;
  email?: string;
  phone?: string;
  address?: string;
  country?: string;
  city?: string;
  niche?: string;
  rating?: number;
  ratingCount?: number;
  tags?: string[];
  notes?: string;
}

/** Creates a lead or returns the existing one (de-duplicated by domain and placeId). */
export async function createLead(userId: Types.ObjectId, input: NewLeadInput): Promise<{ lead: InstanceType<typeof Lead>; created: boolean }> {
  let websiteUrl: string;
  try {
    websiteUrl = normalizeWebsiteUrl(input.websiteUrl);
  } catch {
    throw AppError.validation('Enter a valid website address.', { fields: { websiteUrl: 'Enter a valid website address.' } });
  }
  const domain = extractDomain(websiteUrl);
  const existing = await Lead.findOne({ userId, $or: [{ domain }, ...(input.placeId ? [{ placeId: input.placeId }] : [])] });
  if (existing) return { lead: existing, created: false };

  try {
    const phone = input.phone ?? '';
    const lead = await Lead.create({
      userId,
      searchId: input.searchId,
      placeId: input.placeId,
      businessName: input.businessName,
      domain,
      websiteUrl,
      email: input.email ?? '',
      emailSource: input.email ? 'manual' : '',
      phone,
      whatsappUrl: whatsappUrl(phone),
      address: input.address ?? '',
      country: input.country ?? '',
      city: input.city ?? '',
      niche: input.niche ?? '',
      rating: input.rating,
      ratingCount: input.ratingCount,
      tags: input.tags ?? [],
      notes: input.notes ?? '',
    });
    await logActivity(userId, lead._id, 'lead_created', { source: input.placeId ? 'search' : 'manual' });
    // Emails, phones, social profiles, owner and apps are found in the background.
    await enqueueContactsJob(String(lead._id)).catch((err) => logger.warn({ err }, 'Could not queue contact discovery'));
    return { lead, created: true };
  } catch (e) {
    // Lost a race with a parallel request: return the winner
    if ((e as { code?: number }).code === 11000) {
      const winner = await Lead.findOne({ userId, domain });
      if (winner) return { lead: winner, created: false };
    }
    throw e;
  }
}

export interface LeadFilters {
  q?: string;
  status?: LeadStatus[];
  niche?: string;
  country?: string;
  tag?: string;
  healthMin?: number;
  healthMax?: number;
  hasEmail?: boolean;
  siteType?: 'landing' | 'app_landing' | 'website' | 'webapp';
  sort: 'createdAt' | 'businessName' | 'healthScore' | 'leadScore' | 'issueCount' | 'status' | 'lastActivityAt';
  order: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export async function listLeads(userId: Types.ObjectId, f: LeadFilters) {
  const filter: Record<string, unknown> = { userId };
  if (f.q) {
    const re = new RegExp(escapeRegex(f.q), 'i');
    filter.$or = [{ businessName: re }, { domain: re }, { email: re }, { phone: re }];
  }
  if (f.status?.length) filter.status = { $in: f.status };
  if (f.niche) filter.niche = new RegExp(`^${escapeRegex(f.niche)}$`, 'i');
  if (f.country) filter.country = new RegExp(`^${escapeRegex(f.country)}$`, 'i');
  if (f.tag) filter.tags = f.tag;
  if (f.healthMin !== undefined || f.healthMax !== undefined) {
    filter.healthScore = { ...(f.healthMin !== undefined ? { $gte: f.healthMin } : {}), ...(f.healthMax !== undefined ? { $lte: f.healthMax } : {}) };
  }
  if (f.hasEmail !== undefined) filter.email = f.hasEmail ? { $ne: '' } : '';
  if (f.siteType) filter.siteType = f.siteType;

  const sort: Record<string, 1 | -1> = { [f.sort]: f.order === 'asc' ? 1 : -1, _id: -1 };
  const [rows, total] = await Promise.all([
    Lead.find(filter)
      .sort(sort)
      .skip((f.page - 1) * f.pageSize)
      .limit(f.pageSize)
      .lean(),
    Lead.countDocuments(filter),
  ]);
  return { data: rows.map(dto), total };
}

export async function getLead(userId: Types.ObjectId, leadId: Types.ObjectId) {
  const lead = await Lead.findOne({ _id: leadId, userId }).lean();
  if (!lead) throw AppError.notFound('Lead not found.');
  return dto(lead);
}

export interface LeadPatch {
  businessName?: string;
  status?: LeadStatus;
  tags?: string[];
  notes?: string;
  dealValue?: number;
  email?: string;
  phone?: string;
  address?: string;
}

export async function updateLead(userId: Types.ObjectId, leadId: Types.ObjectId, patch: LeadPatch) {
  const lead = await Lead.findOne({ _id: leadId, userId });
  if (!lead) throw AppError.notFound('Lead not found.');
  const previousStatus = lead.status;
  const previousNotes = lead.notes;

  const set: Record<string, unknown> = { ...patch };
  if (patch.phone !== undefined) set.whatsappUrl = whatsappUrl(patch.phone);
  if (patch.email !== undefined) set.emailSource = patch.email ? 'manual' : '';
  const updated = await Lead.findOneAndUpdate({ _id: leadId, userId }, { $set: set }, { returnDocument: 'after' }).lean();

  if (patch.status && patch.status !== previousStatus) {
    await logActivity(userId, leadId, 'status_changed', { from: previousStatus, to: patch.status });
  }
  if (patch.notes !== undefined && patch.notes !== previousNotes) {
    await logActivity(userId, leadId, 'note_updated', { length: patch.notes.length });
  }
  return dto(updated!);
}

/** Deletes leads and everything attached to them (audits, issues, screenshots, activity). */
export async function deleteLeads(userId: Types.ObjectId, ids: Types.ObjectId[]): Promise<number> {
  const owned = await Lead.find({ userId, _id: { $in: ids } }).select('_id').lean();
  const leadIds = owned.map((l) => l._id);
  if (leadIds.length === 0) return 0;
  const audits = await Audit.find({ userId, leadId: { $in: leadIds } }).select('_id').lean();
  const auditIds = audits.map((a) => String(a._id));
  await cancelAuditJobs(auditIds).catch(() => undefined);
  await Promise.all([
    Issue.deleteMany({ userId, leadId: { $in: leadIds } }),
    Screenshot.deleteMany({ userId, leadId: { $in: leadIds } }),
    Activity.deleteMany({ userId, leadId: { $in: leadIds } }),
    Audit.deleteMany({ userId, leadId: { $in: leadIds } }),
    ...auditIds.map((id) => removeStoragePath(`screenshots/${id}`)),
  ]);
  await Lead.deleteMany({ userId, _id: { $in: leadIds } });
  return leadIds.length;
}

export type BulkAction =
  | { action: 'audit' }
  | { action: 'addTag'; value: string }
  | { action: 'removeTag'; value: string }
  | { action: 'status'; value: LeadStatus }
  | { action: 'delete' };

export async function bulkLeads(userId: Types.ObjectId, ids: Types.ObjectId[], op: BulkAction) {
  const owned = await Lead.find({ userId, _id: { $in: ids } }).select('_id status').lean();
  const ownedIds = owned.map((l) => l._id);
  if (ownedIds.length === 0) throw AppError.notFound('No matching leads found.');

  switch (op.action) {
    case 'audit': {
      const r = await enqueueAudits(userId, ownedIds);
      return { affected: r.queued.length, skipped: r.skipped };
    }
    case 'addTag':
      await Lead.updateMany({ userId, _id: { $in: ownedIds } }, { $addToSet: { tags: op.value } });
      return { affected: ownedIds.length };
    case 'removeTag':
      await Lead.updateMany({ userId, _id: { $in: ownedIds } }, { $pull: { tags: op.value } });
      return { affected: ownedIds.length };
    case 'status': {
      if (!LEAD_STATUSES.includes(op.value)) throw AppError.validation('Unknown status.');
      for (const l of owned) {
        if (l.status !== op.value) await logActivity(userId, l._id, 'status_changed', { from: l.status, to: op.value });
      }
      await Lead.updateMany({ userId, _id: { $in: ownedIds } }, { $set: { status: op.value } });
      return { affected: ownedIds.length };
    }
    case 'delete':
      return { affected: await deleteLeads(userId, ownedIds) };
  }
}

export async function listActivities(userId: Types.ObjectId, leadId: Types.ObjectId, page: number, pageSize: number) {
  if (!(await Lead.exists({ _id: leadId, userId }))) throw AppError.notFound('Lead not found.');
  const [rows, total] = await Promise.all([
    Activity.find({ userId, leadId })
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    Activity.countDocuments({ userId, leadId }),
  ]);
  return { data: rows.map(dto), total };
}

export async function filterOptions(userId: Types.ObjectId) {
  const [niches, countries, tags] = await Promise.all([
    Lead.distinct('niche', { userId, niche: { $ne: '' } }),
    Lead.distinct('country', { userId, country: { $ne: '' } }),
    Lead.distinct('tags', { userId }),
  ]);
  return { niches: niches.sort(), countries: countries.sort(), tags: tags.sort() };
}
