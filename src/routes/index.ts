import { Router } from 'express';
import * as audits from '../controllers/audits.controller.js';
import * as auth from '../controllers/auth.controller.js';
import * as dashboard from '../controllers/dashboard.controller.js';
import * as leads from '../controllers/leads.controller.js';
import * as searches from '../controllers/searches.controller.js';
import * as settings from '../controllers/settings.controller.js';
import { requireAuth } from '../middleware/auth.js';
import * as outreach from '../controllers/outreach.controller.js';
import * as pub from '../controllers/public.controller.js';
import { auditLimiter, authLimiter, keyTestLimiter, searchLimiter, sendLimiter } from '../middleware/rateLimit.js';

export const api = Router();

// ---- public ----
api.get('/health', (_req, res) => {
  res.json({ data: { status: 'ok' } });
});
api.get('/auth/registration', auth.registrationOpen);
api.post('/auth/register', authLimiter, auth.register);
api.post('/auth/login', authLimiter, auth.login);

// Unsubscribe works without login (the link is signed). GET for the email link, POST for one-click mail clients.
api.get('/public/unsubscribe/:token', pub.unsubscribePage);
api.post('/public/unsubscribe/:token', pub.unsubscribePage);

// ---- everything below requires a signed-in user ----
api.use(requireAuth);

api.post('/auth/logout', auth.logout);
api.get('/auth/me', auth.me);

api.get('/dashboard/overview', dashboard.overview);

api.get('/settings', settings.get);
api.put('/settings', settings.update);
api.post('/settings/keys/test', keyTestLimiter, settings.testKey);

api.post('/searches/estimate', searches.estimate);
api.post('/searches', searchLimiter, searches.run);
api.get('/searches', searches.list);
api.get('/searches/:id', searches.get);
api.post('/searches/:id/leads', searches.saveResults);

api.get('/leads', leads.list);
api.get('/leads/options', leads.options);
api.post('/leads', leads.create);
api.post('/leads/bulk', leads.bulk);
api.get('/leads/:id', leads.get);
api.patch('/leads/:id', leads.update);
api.delete('/leads/:id', leads.remove);
api.get('/leads/:id/activities', leads.activities);
api.get('/leads/:id/audits', audits.forLead);
api.post('/leads/:id/audit', auditLimiter, audits.startForLead);

api.post('/audits/bulk', auditLimiter, audits.bulk);
api.get('/audits/queue', audits.queue);
api.get('/audits/stream', audits.stream);
api.get('/audits/:id', audits.detail);
api.post('/audits/:id/retry', audits.retry);
api.post('/audits/:id/cancel', audits.cancel);

api.patch('/issues/:id', audits.patchIssue);
api.get('/screenshots/:id/file', audits.screenshotFile);

// ---- Phase 2: AI explanations, contacts, PDF reports, emails ----
api.post('/audits/:id/explain', auditLimiter, outreach.explainAudit);
api.get('/audits/:id/ai', outreach.aiStatus);
api.post('/leads/:id/contacts', auditLimiter, outreach.findContacts);
api.post('/leads/:id/apps/decision', outreach.decideApp);
api.post('/leads/:id/report', auditLimiter, outreach.createReport);
api.get('/leads/:id/reports', outreach.listLeadReports);
api.get('/reports', outreach.listReports);
api.get('/reports/:id/download', outreach.downloadReport);
api.delete('/reports/:id', outreach.deleteReport);
api.post('/leads/:id/email/draft', auditLimiter, outreach.createDraft);
api.get('/leads/:id/emails', outreach.listLeadEmails);
api.patch('/emails/:id', outreach.patchEmail);
api.delete('/emails/:id', outreach.deleteEmail);
api.get('/emails/:id/preflight', outreach.preflight);
api.post('/emails/:id/approve', outreach.approve);
api.post('/emails/:id/test', keyTestLimiter, outreach.sendTest);
api.post('/emails/:id/send', sendLimiter, outreach.send);
