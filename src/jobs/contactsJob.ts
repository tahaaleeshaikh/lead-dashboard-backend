import { logger } from '../lib/logger.js';
import { Lead } from '../models/lead.js';
import { findLeadContacts } from '../services/contacts.service.js';

/** Finds emails, phones, social profiles, the owner and apps for a new lead. Never throws. */
export async function processContactsJob(leadId: string): Promise<void> {
  const lead = await Lead.findById(leadId).select('userId').lean();
  if (!lead) return;
  try {
    await findLeadContacts(lead.userId, lead._id);
  } catch (err) {
    logger.warn({ err, leadId }, 'Automatic contact discovery failed');
  }
}
