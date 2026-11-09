import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { Audit } from '../models/audit.js';
import { logActivity } from '../services/activity.service.js';
import { analyzeAudit } from '../services/analysis.service.js';
import { enqueueAnalysisJob } from './queue.js';

const MAX_ATTEMPTS = 3;
const PERMANENT = new Set(['API_KEY_MISSING', 'INVALID_API_KEY', 'BUDGET_EXCEEDED', 'NOT_FOUND']);

/** AI explanations for one audit. Retries with backoff; never throws. */
export async function processAnalysisJob(auditId: string): Promise<void> {
  const audit = await Audit.findOneAndUpdate(
    { _id: auditId, 'ai.status': { $in: ['queued', 'running'] } },
    { $set: { 'ai.status': 'running' }, $inc: { 'ai.attempts': 1 } },
    { returnDocument: 'after' },
  );
  if (!audit) return;
  try {
    await analyzeAudit(audit.userId, audit._id);
  } catch (err) {
    logger.warn({ err, auditId, attempt: audit.ai?.attempts }, 'AI analysis failed');
    const attempts = audit.ai?.attempts ?? 1;
    const permanent = err instanceof AppError && PERMANENT.has(err.code);
    if (!permanent && attempts < MAX_ATTEMPTS) {
      await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'queued' } });
      await enqueueAnalysisJob(auditId, 15_000 * 2 ** (attempts - 1));
      return;
    }
    const message = err instanceof AppError ? err.message : 'The AI explanation failed unexpectedly. Please try again.';
    await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'failed', 'ai.error': message } });
    await logActivity(audit.userId, audit.leadId, 'ai_analysis_failed', { auditId, error: message }).catch(() => undefined);
  }
}
