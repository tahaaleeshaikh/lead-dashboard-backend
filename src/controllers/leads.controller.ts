import type { Request, Response } from 'express';
import { z } from 'zod';
import { created, ok } from '../lib/respond.js';
import { uid } from '../middleware/auth.js';
import { body, idParam, objectId, pagination, query } from '../middleware/validate.js';
import { LEAD_STATUSES } from '../models/lead.js';
import { Types } from 'mongoose';
import * as leads from '../services/leads.service.js';

const status = z.enum(LEAD_STATUSES);
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const listSchema = pagination.extend({
  q: z.string().trim().max(100).optional(),
  status: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',') : undefined))
    .pipe(z.array(status).optional()),
  niche: z.string().trim().max(100).optional(),
  country: z.string().trim().max(100).optional(),
  tag: z.string().trim().max(60).optional(),
  healthMin: z.coerce.number().min(0).max(100).optional(),
  healthMax: z.coerce.number().min(0).max(100).optional(),
  hasEmail: bool.optional(),
  siteType: z.enum(['landing', 'app_landing', 'website', 'webapp']).optional(),
  sort: z.enum(['createdAt', 'businessName', 'healthScore', 'leadScore', 'issueCount', 'status', 'lastActivityAt']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
});

const createSchema = z
  .object({
    businessName: z.string().trim().min(1, 'Enter the business name').max(200),
    websiteUrl: z.string().trim().min(3, 'Enter the website address').max(500),
    email: z.union([z.email('Enter a valid email address'), z.literal('')]).optional(),
    phone: z.string().trim().max(40).optional(),
    address: z.string().trim().max(300).optional(),
    country: z.string().trim().max(100).optional(),
    city: z.string().trim().max(100).optional(),
    niche: z.string().trim().max(100).optional(),
    tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    notes: z.string().max(5000).optional(),
  })
  .strict();

const patchSchema = z
  .object({
    businessName: z.string().trim().min(1).max(200),
    status,
    tags: z.array(z.string().trim().min(1).max(60)).max(20),
    notes: z.string().max(5000),
    dealValue: z.coerce.number().min(0).max(1_000_000_000),
    email: z.union([z.email('Enter a valid email address'), z.literal('')]),
    phone: z.string().trim().max(40),
    address: z.string().trim().max(300),
  })
  .partial()
  .strict();

const bulkSchema = z.object({
  ids: z.array(objectId).min(1).max(200),
  operation: z.discriminatedUnion('action', [
    z.object({ action: z.literal('audit') }).strict(),
    z.object({ action: z.literal('addTag'), value: z.string().trim().min(1).max(60) }).strict(),
    z.object({ action: z.literal('removeTag'), value: z.string().trim().min(1).max(60) }).strict(),
    z.object({ action: z.literal('status'), value: status }).strict(),
    z.object({ action: z.literal('delete') }).strict(),
  ]),
}).strict();

export async function list(req: Request, res: Response) {
  const q = query(req, listSchema);
  const { data, total } = await leads.listLeads(uid(req), q);
  ok(res, data, { page: q.page, pageSize: q.pageSize, total });
}

export async function options(req: Request, res: Response) {
  ok(res, await leads.filterOptions(uid(req)));
}

export async function create(req: Request, res: Response) {
  const { lead, created: isNew } = await leads.createLead(uid(req), body(req, createSchema));
  if (!isNew) {
    res.status(409).json({ error: { code: 'CONFLICT', message: 'A lead with this website already exists.', details: { leadId: String(lead._id) } } });
    return;
  }
  created(res, await leads.getLead(uid(req), lead._id));
}

export async function get(req: Request, res: Response) {
  ok(res, await leads.getLead(uid(req), idParam(req)));
}

export async function update(req: Request, res: Response) {
  ok(res, await leads.updateLead(uid(req), idParam(req), body(req, patchSchema)));
}

export async function remove(req: Request, res: Response) {
  const n = await leads.deleteLeads(uid(req), [idParam(req)]);
  if (n === 0) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Lead not found.' } });
    return;
  }
  ok(res, { deleted: n });
}

export async function bulk(req: Request, res: Response) {
  const { ids, operation } = body(req, bulkSchema);
  ok(res, await leads.bulkLeads(uid(req), ids.map((i) => new Types.ObjectId(i)), operation));
}

export async function activities(req: Request, res: Response) {
  const { page, pageSize } = query(req, pagination);
  const { data, total } = await leads.listActivities(uid(req), idParam(req), page, pageSize);
  ok(res, data, { page, pageSize, total });
}
