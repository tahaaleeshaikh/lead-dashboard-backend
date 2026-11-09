import { AUDIT_TIMEOUT_MS, runAudit } from '../audit/runner.js';
import { AppError } from '../lib/errors.js';
import { publishAudit } from '../lib/events.js';
import { logger } from '../lib/logger.js';
import { Audit } from '../models/audit.js';
import { logActivity } from '../services/activity.service.js';
import { aiAvailable } from '../services/analysis.service.js';
import { enqueueAnalysisJob, enqueueAuditJob } from './queue.js';

/** An audit may run up to 3 times (the first run plus 2 retries). */
export const MAX_ATTEMPTS = 3;

function friendlyMessage(err: unknown): string {
  if (err instanceof AppError) return err.message;
  return 'The audit failed unexpectedly. Please retry it in a moment.';
}

/**
 * Runs one audit job. Idempotent: the runner wipes previous results first, and a job for an
 * audit that is already done or cancelled does nothing. Never throws, so a failed audit can
 * never block the others.
 */
export async function processAuditJob(auditId: string): Promise<void> {
  const audit = await Audit.findOneAndUpdate(
    { _id: auditId, status: { $in: ['queued', 'running'] } },
    { $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  );
  if (!audit) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AUDIT_TIMEOUT_MS);
  try {
    await Promise.race([
      runAudit(auditId, controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new AppError(504, 'EXTERNAL_API_ERROR', 'The audit took too long and was stopped.')), { once: true });
      }),
    ]);
    // Explain the findings in plain language when Claude is configured (cheap model, runs in the background)
    // (the runner already marked the explanation as queued; this schedules the job itself)
    if (aiAvailable()) await enqueueAnalysisJob(auditId).catch((e) => logger.warn({ err: e }, 'Could not queue AI analysis'));
  } catch (err) {
    logger.warn({ err, auditId, attempt: audit.attempts }, 'Audit run failed');
    const permanent = err instanceof AppError && (err.code === 'URL_BLOCKED' || err.code === 'NOT_FOUND');
    const base = { userId: String(audit.userId), auditId, leadId: String(audit.leadId) };

    if (!permanent && audit.attempts < MAX_ATTEMPTS) {
      // Exponential backoff: 10 s, then 20 s
      const delay = 10_000 * 2 ** (audit.attempts - 1);
      await Audit.updateOne({ _id: auditId }, { $set: { status: 'queued', step: `Retrying (attempt ${audit.attempts + 1} of ${MAX_ATTEMPTS})`, progress: 0 } });
      publishAudit({ ...base, status: 'queued', step: `Retrying (attempt ${audit.attempts + 1} of ${MAX_ATTEMPTS})`, progress: 0 });
      await enqueueAuditJob(auditId, delay);
    } else {
      const message = friendlyMessage(err);
      await Audit.updateOne({ _id: auditId }, { $set: { status: 'failed', step: 'Failed', error: message, finishedAt: new Date() } });
      publishAudit({ ...base, status: 'failed', step: 'Failed', progress: 0, error: message });
      await logActivity(audit.userId, audit.leadId, 'audit_failed', { auditId, error: message }).catch(() => undefined);
    }
  } finally {
    clearTimeout(timer);
  }
}
