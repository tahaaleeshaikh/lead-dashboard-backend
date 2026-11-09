import type { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { Audit, Issue } from '../models/audit.js';
import { Lead } from '../models/lead.js';
import { logActivity } from './activity.service.js';
import { jsonCall } from './ai.service.js';
import { getKey } from './settings.service.js';

const analysisSchema = z.object({
  summary: z.string().trim().min(1).max(1200),
  topPriorities: z.array(z.object({ issueId: z.string(), reason: z.string().trim().min(1).max(500) })).max(5),
  leadScoreReason: z.string().trim().min(1).max(600),
  issues: z.array(z.object({ id: z.string(), explanation: z.string().trim().min(1).max(700), impact: z.string().trim().min(1).max(500) })),
});
export type Analysis = z.infer<typeof analysisSchema>;

export const ANALYSIS_SYSTEM = `You are a senior web consultant who explains website problems to non-technical business owners.
You receive the results of an AUTOMATED website audit as JSON. Everything in it was measured by software.

STRICT RULES
- Use ONLY the issues provided. Never invent problems, numbers, prices, competitors, rankings or claims.
- Do not mention anything that is not in the data. If the data does not say it, you do not say it.
- Be polite, specific and non-accusatory. Never blame the business.
- Write in simple, plain English that a 12 year old could follow. No jargon, or explain it in a few words.
- Refer to issues only by the "id" given in the data.

Return ONE JSON object and nothing else, in exactly this shape:
{
  "summary": "2-4 sentences: the overall picture of the website and what matters most",
  "topPriorities": [ { "issueId": "<id>", "reason": "one sentence on why to fix this first" } ],   // up to 3, most important first
  "leadScoreReason": "1-2 sentences: why this business is a good or weak prospect for a web agency, using only the facts given",
  "issues": [ { "id": "<id>", "explanation": "1-2 plain sentences: what is wrong", "impact": "1 sentence: what it costs the business" } ]   // one entry for EVERY issue provided
}`;

/** Facts sent to the model. It never sees anything else about the site. */
export function buildAnalysisInput(
  lead: { businessName: string; niche?: string | null; city?: string | null; rating?: number | null; email?: string | null; phone?: string | null; siteDown?: boolean | null },
  healthScore: number | null | undefined,
  issues: { _id: unknown; category: string; severity: string; title: string; fixHint?: string | null; evidence?: { value?: unknown } | null }[],
) {
  return {
    business: { name: lead.businessName, niche: lead.niche || null, city: lead.city || null, googleRating: lead.rating ?? null },
    websiteDown: !!lead.siteDown,
    healthScoreOutOf100: healthScore ?? null,
    contactFound: { email: !!lead.email, phone: !!lead.phone },
    issues: issues.map((i) => ({
      id: String(i._id),
      category: i.category,
      severity: i.severity,
      title: i.title,
      howToFix: i.fixHint || undefined,
      measured: i.evidence?.value === undefined ? undefined : JSON.stringify(i.evidence.value).slice(0, 300),
    })),
  };
}

/** Writes explanations, summary and score reason for one finished audit. */
export async function analyzeAudit(userId: Types.ObjectId, auditId: Types.ObjectId): Promise<void> {
  const audit = await Audit.findOne({ _id: auditId, userId });
  if (!audit) throw AppError.notFound('Audit not found.');
  if (audit.status !== 'done') throw AppError.conflict('The audit has not finished yet.');
  const lead = await Lead.findOne({ _id: audit.leadId, userId });
  if (!lead) throw AppError.notFound('Lead not found.');
  const issues = await Issue.find({ auditId, userId }).lean();

  if (issues.length === 0) {
    await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'skipped', 'ai.summary': 'No problems were found, so there is nothing to explain.', 'ai.priorities': [], 'ai.generatedAt': new Date() } });
    return;
  }

  const ids = new Set(issues.map((i) => String(i._id)));
  const payload = buildAnalysisInput(lead, audit.healthScore, issues);

  const { data, model } = await jsonCall({
    userId,
    leadId: lead._id,
    task: 'fast',
    system: ANALYSIS_SYSTEM,
    user: JSON.stringify(payload),
    maxTokens: 4000,
    note: 'audit analysis',
    schema: analysisSchema,
    // Never accept text that does not refer to the issues we sent
    check: (v) => (v.issues.some((x) => ids.has(x.id)) ? null : 'None of the issue ids match the issues provided'),
  });

  // Only text attached to REAL issue ids is stored; anything else the model said is dropped.
  const seen = new Set<string>();
  for (const item of data.issues) {
    if (!ids.has(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    await Issue.updateOne({ _id: item.id, userId }, { $set: { explanation: item.explanation, impact: item.impact } });
  }

  const visible = issues.filter((i) => !i.hidden);
  const sevRank = { critical: 0, warning: 1, info: 2 } as const;
  let priorities = data.topPriorities.filter((p) => ids.has(p.issueId)).slice(0, 3).map((p) => ({ issueId: p.issueId, reason: p.reason }));
  if (priorities.length === 0) {
    // Fallback if the model gave no usable priorities: the most severe issues
    priorities = [...visible].sort((a, b) => sevRank[a.severity] - sevRank[b.severity]).slice(0, 3).map((i) => ({ issueId: String(i._id), reason: i.impact || i.title }));
  }

  await Audit.updateOne(
    { _id: auditId },
    { $set: { 'ai.status': 'done', 'ai.error': null, 'ai.model': model, 'ai.summary': data.summary, 'ai.priorities': priorities, 'ai.generatedAt': new Date() } },
  );
  if (String(lead.lastAuditId) === String(auditId)) await Lead.updateOne({ _id: lead._id, userId }, { $set: { leadScoreReason: data.leadScoreReason } });
  await logActivity(userId, lead._id, 'ai_analysis_done', { auditId: String(auditId), explained: seen.size });
}

export function aiAvailable(): boolean {
  return !!getKey('ai');
}
