import type { Request } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';

/** Parses with a Zod schema and converts failures to a 422 with per-field details. */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = issue.path.join('.') || '_';
      fields[key] ??= issue.message;
    }
    throw AppError.validation('Please check the highlighted fields.', { fields });
  }
  return result.data;
}

export const body = <S extends z.ZodType>(req: Request, schema: S) => parse(schema, req.body ?? {});
export const query = <S extends z.ZodType>(req: Request, schema: S) => parse(schema, req.query);

export const objectId = z
  .string()
  .refine((v) => Types.ObjectId.isValid(v) && String(new Types.ObjectId(v)) === v.toLowerCase(), 'Invalid id');

/** Reads and validates a :param as an ObjectId. */
export function idParam(req: Request, name = 'id'): Types.ObjectId {
  const raw = req.params[name];
  const parsed = objectId.safeParse(raw);
  if (!parsed.success) throw AppError.notFound();
  return new Types.ObjectId(parsed.data);
}

export const pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
