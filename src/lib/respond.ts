import type { Response } from 'express';

export interface PageMeta {
  page: number;
  pageSize: number;
  total: number;
}

export function ok<T>(res: Response, data: T, meta?: PageMeta | Record<string, unknown>, status = 200): void {
  res.status(status).json(meta ? { data, meta } : { data });
}

export function created<T>(res: Response, data: T): void {
  ok(res, data, undefined, 201);
}
