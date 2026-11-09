import type { Types } from 'mongoose';
import { AppError } from '../lib/errors.js';
import { ApiUsage } from '../models/activity.js';
import { Settings } from '../models/settings.js';

export async function recordUsage(input: {
  userId: Types.ObjectId;
  service: 'places' | 'pagespeed' | 'anthropic' | 'openai' | 'email';
  units?: number;
  cost?: number;
  leadId?: Types.ObjectId;
  note?: string;
}): Promise<void> {
  await ApiUsage.create({ units: 1, cost: 0, ...input });
}

export async function monthSpend(userId: Types.ObjectId): Promise<number> {
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  const [row] = await ApiUsage.aggregate<{ total: number }>([
    { $match: { userId, createdAt: { $gte: start } } },
    { $group: { _id: null, total: { $sum: '$cost' } } },
  ]);
  return row?.total ?? 0;
}

/** Throws BUDGET_EXCEEDED when the monthly budget from Settings would be exceeded. 0 = unlimited. */
export async function assertBudget(userId: Types.ObjectId, extraCost: number): Promise<void> {
  const settings = await Settings.findOne({ userId }).lean();
  const budget = settings?.monthlyBudget ?? 0;
  if (budget <= 0) return;
  const spent = await monthSpend(userId);
  if (spent + extraCost > budget) {
    throw new AppError(
      403,
      'BUDGET_EXCEEDED',
      `Your monthly budget of $${budget.toFixed(2)} would be exceeded (spent $${spent.toFixed(2)} so far). Raise it in Settings to continue.`,
    );
  }
}
