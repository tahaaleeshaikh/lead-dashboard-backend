import type { Request, Response } from 'express';
import { z } from 'zod';
import { created, ok } from '../lib/respond.js';
import { uid } from '../middleware/auth.js';
import { body, idParam, pagination, query } from '../middleware/validate.js';
import * as searches from '../services/search.service.js';

const rating = z.coerce.number().min(0).max(5);

const searchSchema = z
  .object({
    country: z.string().trim().min(1, 'Choose a country').max(100),
    city: z.string().trim().min(1, 'Enter a city').max(100),
    niche: z.string().trim().min(2, 'Enter a niche, for example dentist').max(100),
    count: z.number().int().refine((n) => n >= 5 && n <= 40 && n % 5 === 0, 'Choose 5 to 40 leads, in steps of 5'),
    filters: z
      .object({
        mustHaveWebsite: z.boolean().default(true),
        minRating: rating.optional(),
        maxRating: rating.optional(),
        excludeContacted: z.boolean().default(false),
        excludeDuplicates: z.boolean().default(true),
      })
      .strict()
      .refine((f) => f.minRating === undefined || f.maxRating === undefined || f.minRating <= f.maxRating, {
        message: 'Minimum rating cannot be higher than maximum rating',
        path: ['minRating'],
      })
      .default({ mustHaveWebsite: true, excludeContacted: false, excludeDuplicates: true }),
  })
  .strict();

const saveSchema = z
  .object({
    placeIds: z.array(z.string().min(1).max(200)).min(1, 'Select at least one business').max(100),
    listName: z.string().trim().max(60).optional(),
    audit: z.boolean().default(false),
  })
  .strict();

export async function estimate(req: Request, res: Response) {
  ok(res, await searches.estimateSearch(uid(req), body(req, searchSchema)));
}

export async function run(req: Request, res: Response) {
  created(res, await searches.runSearch(uid(req), body(req, searchSchema)));
}

export async function list(req: Request, res: Response) {
  const { page, pageSize } = query(req, pagination);
  const { data, total } = await searches.listSearches(uid(req), page, pageSize);
  ok(res, data, { page, pageSize, total });
}

export async function get(req: Request, res: Response) {
  ok(res, await searches.getSearch(uid(req), idParam(req)));
}

export async function saveResults(req: Request, res: Response) {
  const input = body(req, saveSchema);
  ok(res, await searches.saveResults(uid(req), idParam(req), input.placeIds, { listName: input.listName || undefined, audit: input.audit }));
}
