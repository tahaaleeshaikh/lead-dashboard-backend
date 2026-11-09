import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { ok } from '../lib/respond.js';
import { uid } from '../middleware/auth.js';
import { query } from '../middleware/validate.js';
import * as dashboard from '../services/dashboard.service.js';

const schema = z.object({
  days: z.coerce.number().int().min(1).max(365).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

export async function overview(req: Request, res: Response) {
  const q = query(req, schema);
  let to = new Date();
  let from: Date;
  if (q.from && q.to) {
    from = new Date(`${q.from}T00:00:00.000Z`);
    to = new Date(`${q.to}T23:59:59.999Z`);
    if (from > to) throw AppError.validation('The start date must be before the end date.');
    if (to.getTime() - from.getTime() > 366 * 86_400_000) throw AppError.validation('Choose a range of at most one year.');
  } else {
    const days = q.days ?? 30;
    from = new Date(Date.now() - (days - 1) * 86_400_000);
    from.setUTCHours(0, 0, 0, 0);
  }
  ok(res, await dashboard.overview(uid(req), from, to));
}
