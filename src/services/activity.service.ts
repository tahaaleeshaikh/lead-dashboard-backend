import type { Types } from 'mongoose';
import { Activity } from '../models/activity.js';
import { Lead } from '../models/lead.js';

export type ActivityType =
  | 'lead_created'
  | 'audit_queued'
  | 'audit_started'
  | 'audit_done'
  | 'audit_failed'
  | 'status_changed'
  | 'note_updated'
  | 'issue_hidden'
  | 'issue_edited'
  | 'ai_analysis_done'
  | 'ai_analysis_failed'
  | 'contact_found'
  | 'report_generated'
  | 'email_drafted'
  | 'email_sent'
  | 'email_test_sent'
  | 'email_failed';

export async function logActivity(
  userId: Types.ObjectId,
  leadId: Types.ObjectId,
  type: ActivityType,
  data: Record<string, unknown> = {},
): Promise<void> {
  await Activity.create({ userId, leadId, type, data });
  await Lead.updateOne({ _id: leadId, userId }, { $set: { lastActivityAt: new Date() } });
}
