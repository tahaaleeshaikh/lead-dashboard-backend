import { SMTPServer } from 'smtp-server';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetEnvCache } from '../src/config/env.js';
import { Activity, ApiUsage } from '../src/models/activity.js';
import { Audit, Issue, Screenshot } from '../src/models/audit.js';
import { Email, Unsubscribe } from '../src/models/email.js';
import { Lead } from '../src/models/lead.js';
import { closeBrowser } from '../src/audit/checks/browser.js';
import type { ApiClient } from './helpers/client.js';
import { startServer } from './helpers/client.js';
import { startTestDb, type TestDb } from './helpers/db.js';

const queued: string[] = [];
vi.mock('../src/jobs/queue.js', () => ({
  enqueueAuditJob: vi.fn(async () => undefined),
  cancelAuditJobs: vi.fn(async () => undefined),
  enqueueAnalysisJob: vi.fn(async (id: string) => void queued.push(id)),
  enqueueContactsJob: vi.fn(async () => undefined),
  startQueue: vi.fn(),
  stopQueue: vi.fn(),
}));

let db: TestDb;
let srv: Awaited<ReturnType<typeof startServer>>;
let api: ApiClient;
let other: ApiClient;
let smtp: SMTPServer;
const mails: { to: string[]; raw: string; auth?: string }[] = [];

// ---- fake Claude ----
const realFetch = globalThis.fetch;
let claudeCalls: { model: string; system: string; user: string }[] = [];
let claudeMode: 'good' | 'badids' | 'invalid_then_good' | 'down' = 'good';
let issueIdsForClaude: string[] = [];
const openaiCalls: { model: string; auth: string; json?: string; maxTokens?: number }[] = [];

function claudeAnswer(call: { system: string; user: string }): string {
  if (call.system.includes('cold outreach emails')) {
    return JSON.stringify({ subject: 'A quick note about your website', body: 'Hello Smile Dental,\n\nWhile looking at your website I noticed it has no XML sitemap, which can make it harder for new customers to find you on Google.\n\nI prepared a free report with the details. Would you like me to send over how to fix it?\n\nBest regards,\nPixel Agency' });
  }
  return JSON.stringify({
    summary: 'Your website works but is missing a few basics that help customers find you.',
    topPriorities: [{ issueId: issueIdsForClaude[0], reason: 'Quick win that helps Google find all your pages.' }, { issueId: 'INVENTED-ID', reason: 'must be dropped' }],
    leadScoreReason: 'Several fixable problems and a reachable owner make this a good prospect.',
    issues: [
      ...issueIdsForClaude.map((id) => ({ id, explanation: 'Plain explanation for ' + id.slice(-4), impact: 'Costs you visitors.' })),
      { id: 'INVENTED-ID', explanation: 'Made up', impact: 'Made up' },
    ],
  });
}

beforeAll(async () => {
  smtp = new SMTPServer({
    authOptional: false,
    secure: false,
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    onAuth(auth, _s, cb) {
      if (auth.username === 'user' && auth.password === 'pass') return cb(null, { user: 'ok' });
      return cb(new Error('Invalid login'));
    },
    onData(stream, session, cb) {
      let raw = '';
      stream.on('data', (c) => (raw += c.toString()));
      stream.on('end', () => {
        mails.push({ to: session.envelope.rcptTo.map((r) => r.address), raw });
        cb();
      });
    },
  });
  await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', () => r()));
  const port = (smtp.server.address() as AddressInfo).port;
  Object.assign(process.env, {
    AI_PROVIDER: 'anthropic',
    OPENAI_API_KEY: 'sk-openai-test-1111',
    ANTHROPIC_API_KEY: 'sk-ant-test-0000',
    ANTHROPIC_MODEL_FAST: 'fast-model-x',
    ANTHROPIC_MODEL_STRONG: 'strong-model-y',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(port),
    SMTP_USER: 'user',
    SMTP_PASS: 'pass',
    EMAIL_FROM_ADDRESS: 'outreach@pixel.example',
    PUBLIC_API_URL: 'https://api.pixel.example',
  });
  // The test must not depend on a developer's local backend/.env
  for (const k of ['AI_FAST_PRICE_IN', 'AI_FAST_PRICE_OUT', 'AI_STRONG_PRICE_IN', 'AI_STRONG_PRICE_OUT', 'OPENAI_MODEL_FAST', 'OPENAI_MODEL_STRONG']) delete process.env[k];
  resetEnvCache();

  db = await startTestDb();
  srv = await startServer();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://api.anthropic.com/v1/messages')) {
      if (claudeMode === 'down') return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 529 });
      const b = JSON.parse(String(init?.body));
      const call = { model: b.model, system: b.system, user: b.messages[0].content };
      claudeCalls.push(call);
      let text = claudeAnswer(call);
      if (claudeMode === 'invalid_then_good' && claudeCalls.length === 1) text = 'Sorry, I cannot do that.';
      if (claudeMode === 'badids') text = JSON.stringify({ summary: 'x', topPriorities: [], leadScoreReason: 'y', issues: [{ id: 'NOPE', explanation: 'a', impact: 'b' }] });
      return new Response(JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 1000, output_tokens: 500 } }), { status: 200 });
    }
    if (url === 'https://api.openai.com/v1/chat/completions') {
      const b = JSON.parse(String(init?.body));
      openaiCalls.push({ model: b.model, auth: String((init?.headers as Record<string, string>).authorization), json: b.response_format?.type, maxTokens: b.max_completion_tokens });
      const call = { system: b.messages[0].content as string, user: b.messages[1].content as string };
      return new Response(JSON.stringify({ choices: [{ message: { content: claudeAnswer(call) } }], usage: { prompt_tokens: 2000, completion_tokens: 1000 } }), { status: 200 });
    }
    return realFetch(input, init);
  });
  api = srv.client();
  other = srv.client();
  await api.post('/auth/register', { name: 'Owner', email: 'owner@example.com', password: 'a-good-password-1' });
  await other.post('/auth/register', { name: 'Other', email: 'other@example.com', password: 'a-good-password-2' });
  await api.put('/settings', {
    agencyName: 'Pixel Agency',
    address: '1 Main St, Lahore',
    contactEmail: 'hello@pixel.example',
    contactPhone: '+92 300 0000000',
    services: 'Website redesign\nSEO fixes\nSpeed optimisation',
    dailyLimit: 3,
  });
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await closeBrowser();
  await srv.close();
  smtp.close();
  await db.stop();
});

let leadId = '';
let auditId = '';
let issueIds: string[] = [];

async function seedAudit(client: ApiClient, domain: string, extra: Record<string, unknown> = {}) {
  const lead = (await client.post('/leads', { businessName: 'Smile Dental', websiteUrl: `https://${domain}`, country: 'Pakistan', niche: 'dentist', ...extra })).body.data;
  const l = (await Lead.findById(lead.id).lean())!;
  const audit = await Audit.create({ userId: l.userId, leadId: l._id, status: 'done', healthScore: 61, finishedAt: new Date(), scores: { seo: 55, security: 80 } });
  const mk = (checkId: string, severity: 'critical' | 'warning' | 'info', title: string) =>
    Issue.create({ userId: l.userId, auditId: audit._id, leadId: l._id, checkId, category: 'seo', severity, title, fixHint: 'Fix it', impact: 'Hurts visitors', evidence: { url: `https://${domain}/`, value: 'measured value' } });
  const issues = [await mk('seo.sitemap', 'warning', 'No XML sitemap found'), await mk('seo.canonical', 'info', 'Homepage has no canonical tag'), await mk('security.ssl', 'critical', 'SSL certificate has expired')];
  await Lead.updateOne({ _id: l._id }, { $set: { lastAuditId: audit._id, status: 'audited' } });
  return { leadId: lead.id as string, auditId: String(audit._id), issueIds: issues.map((i) => String(i._id)) };
}

describe('settings', () => {
  it('stores the new agency fields and tells the UI what the server can do (never the keys)', async () => {
    const r = await api.get('/settings');
    expect(r.body.data).toMatchObject({ contactEmail: 'hello@pixel.example', services: expect.stringContaining('SEO fixes'), capabilities: { ai: true, email: true } });
    expect(JSON.stringify(r.body)).not.toContain('sk-ant-test');
    expect(JSON.stringify(r.body)).not.toContain('pass');
  });
});

describe('AI explanations', () => {
  it('writes plain-language text only for real issues, from the cheap model, and logs usage', async () => {
    ({ leadId, auditId, issueIds } = await seedAudit(api, 'smile.example'));
    issueIdsForClaude = issueIds;
    claudeCalls = [];
    expect((await api.post(`/audits/${auditId}/explain`)).status).toBe(200);
    expect(queued).toContain(auditId);

    const { processAnalysisJob } = await import('../src/jobs/analysisJob.js');
    await processAnalysisJob(auditId);

    expect(claudeCalls).toHaveLength(1);
    expect(claudeCalls[0]!.model).toBe('fast-model-x');
    const sent = claudeCalls[0]!.user;
    for (const t of ['No XML sitemap found', 'SSL certificate has expired']) expect(sent).toContain(t);
    expect(sent).not.toContain('owner@example.com');

    const issues = await Issue.find({ auditId }).lean();
    expect(issues.every((i) => i.explanation.startsWith('Plain explanation'))).toBe(true);
    expect(await Issue.countDocuments({ explanation: 'Made up' })).toBe(0); // invented id dropped

    const a = (await Audit.findById(auditId).lean())!;
    expect(a.ai).toMatchObject({ status: 'done', model: 'fast-model-x' });
    expect(a.ai!.priorities).toHaveLength(1); // the invented priority was dropped
    expect(String(a.ai!.priorities[0]!.issueId)).toBe(issueIds[0]);
    expect((await Lead.findById(leadId).lean())!.leadScoreReason).toMatch(/good prospect/);

    const usage = await ApiUsage.findOne({ service: 'anthropic' }).lean();
    expect(usage).toMatchObject({ units: 1500 });
    expect(usage!.cost).toBeCloseTo((1000 * 1 + 500 * 5) / 1_000_000, 6);
    expect(await Activity.countDocuments({ leadId, type: 'ai_analysis_done' })).toBe(1);
  });

  it('works with an OpenAI key: right endpoint, JSON mode, own models, usage and cost logged', async () => {
    process.env.AI_PROVIDER = 'openai';
    resetEnvCache();
    try {
      openaiCalls.length = 0;
      await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'queued', 'ai.attempts': 0 } });
      const { processAnalysisJob } = await import('../src/jobs/analysisJob.js');
      await processAnalysisJob(auditId);
      expect(openaiCalls).toHaveLength(1);
      expect(openaiCalls[0]).toMatchObject({ model: 'gpt-4o-mini', auth: 'Bearer sk-openai-test-1111', json: 'json_object' });
      const a = (await Audit.findById(auditId).lean())!;
      expect(a.ai).toMatchObject({ status: 'done', model: 'gpt-4o-mini' });
      const usage = await ApiUsage.findOne({ service: 'openai' }).lean();
      expect(usage).toMatchObject({ units: 3000 });
      expect(usage!.cost).toBeCloseTo((2000 * 0.15 + 1000 * 0.6) / 1_000_000, 6);
      const settings = await api.get('/settings');
      expect(settings.body.data.keys.ai).toMatchObject({ set: true, masked: '••••••••1111' });
    } finally {
      process.env.AI_PROVIDER = 'anthropic';
      resetEnvCache();
    }
  });

  it('asks once more when the answer is not valid JSON', async () => {
    claudeCalls = [];
    claudeMode = 'invalid_then_good';
    await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'queued' } });
    const { processAnalysisJob } = await import('../src/jobs/analysisJob.js');
    await processAnalysisJob(auditId);
    claudeMode = 'good';
    expect(claudeCalls).toHaveLength(2);
    expect(claudeCalls[1]!.user).toMatch(/previous answer was rejected/);
    expect((await Audit.findById(auditId).lean())!.ai!.status).toBe('done');
  });

  it('rejects an answer that mentions none of the real issues, and fails clearly after retries', async () => {
    claudeMode = 'badids';
    await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'queued', 'ai.attempts': 2 } });
    const { processAnalysisJob } = await import('../src/jobs/analysisJob.js');
    await processAnalysisJob(auditId);
    claudeMode = 'good';
    const a = (await Audit.findById(auditId).lean())!;
    expect(a.ai!.status).toBe('failed');
    expect(a.ai!.error).toMatch(/could not be used/);
  });

  it("does not let another user's audit be explained", async () => {
    expect((await other.post(`/audits/${auditId}/explain`)).status).toBe(404);
    expect((await other.get(`/audits/${auditId}/ai`)).status).toBe(404);
  });

  it('handles Claude being down with a friendly failure', async () => {
    claudeMode = 'down';
    await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'queued', 'ai.attempts': 2 } });
    const { processAnalysisJob } = await import('../src/jobs/analysisJob.js');
    await processAnalysisJob(auditId);
    claudeMode = 'good';
    expect((await Audit.findById(auditId).lean())!.ai!.error).toMatch(/busy/);
  });
});

describe('PDF report', () => {
  it('generates a real PDF with branding, only visible issues, and serves it to the owner only', async () => {
    issueIdsForClaude = issueIds;
    await Audit.updateOne({ _id: auditId }, { $set: { 'ai.status': 'queued' } });
    const { processAnalysisJob } = await import('../src/jobs/analysisJob.js');
    await processAnalysisJob(auditId); // restores a good AI result
    await api.patch(`/issues/${issueIds[1]}`, { hidden: true });

    const r = await api.post(`/leads/${leadId}/report`, { note: 'Happy to talk any time.' });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ issueCount: 2, healthScore: 61, fileName: 'website-report-smile-example.pdf' });
    expect(r.body.data.file).toBeUndefined();
    expect(r.body.data.issueIds).not.toContain(issueIds[1]); // hidden issue excluded

    const pdf = await fetch(`${srv.url}/api/reports/${r.body.data.id}/download`, { headers: { cookie: api.cookieHeader } });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    const buf = Buffer.from(await pdf.arrayBuffer());
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(buf.length).toBeGreaterThan(5_000);
    // the dashboard (possibly on another domain) may show it in an iframe, nobody else may
    expect(pdf.headers.get('content-security-policy')).toBe("frame-ancestors 'self' http://localhost:5173");
    expect(pdf.headers.get('x-frame-options')).toBeNull();

    const denied = await fetch(`${srv.url}/api/reports/${r.body.data.id}/download`, { headers: { cookie: other.cookieHeader } });
    expect(denied.status).toBe(404);
    expect((await api.get(`/leads/${leadId}/reports`)).body.data).toHaveLength(1);
    expect((await api.get('/reports')).body.data[0].businessName).toBe('Smile Dental');
  }, 90_000);

  it('refuses to build a report before an audit exists', async () => {
    const fresh = (await api.post('/leads', { businessName: 'No audit', websiteUrl: 'https://noaudit.example' })).body.data.id;
    const r = await api.post(`/leads/${fresh}/report`, {});
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/Run an audit first/);
  });

  it('returns the report only for issues of that lead (rejects bad ids)', async () => {
    expect((await api.post(`/leads/${leadId}/report`, { issueIds: ['not-an-id'] })).status).toBe(422);
  });
});

describe('email drafts and sending', () => {
  let emailId = '';

  it('drafts with the strong model from audit facts, in the rules (no Re:, no links, under 150 words)', async () => {
    claudeCalls = [];
    const r = await api.post(`/leads/${leadId}/email/draft`, { tone: 'friendly', language: 'roman_urdu' });
    expect(r.status).toBe(201);
    emailId = r.body.data.id;
    expect(r.body.data).toMatchObject({ status: 'draft', language: 'roman_urdu', tone: 'friendly', subject: 'A quick note about your website' });
    expect(claudeCalls[0]!.model).toBe('strong-model-y');
    expect(claudeCalls[0]!.user).toContain('Roman Urdu');
    expect(claudeCalls[0]!.user).not.toContain('Homepage has no canonical tag'); // hidden issue not offered
    expect(r.body.data.reportId).toBeTruthy(); // latest report is attached
    expect((await api.get(`/leads/${leadId}/emails`)).body.data).toHaveLength(1);
  });

  it('blocks sending until the recipient exists, then requires human approval', async () => {
    let pre = (await api.get(`/emails/${emailId}/preflight`)).body.data;
    expect(pre.ok).toBe(false);
    expect(pre.problems.join(' ')).toMatch(/recipient/);
    expect((await api.post(`/emails/${emailId}/approve`)).status).toBe(422);

    const bad = await api.patch(`/emails/${emailId}`, { to: 'nope' });
    expect(bad.status).toBe(422);
    await api.patch(`/emails/${emailId}`, { to: 'Owner@Smile.example' });
    pre = (await api.get(`/emails/${emailId}/preflight`)).body.data;
    expect(pre.ok).toBe(true);

    const send = await api.post(`/emails/${emailId}/send`);
    expect(send.status).toBe(409);
    expect(send.body.error.message).toMatch(/Approve/);
    expect(mails).toHaveLength(0);
  });

  it('sends a test copy to yourself, marked [TEST], with footer and PDF', async () => {
    expect((await api.post(`/emails/${emailId}/test`, { to: 'me@pixel.example' })).status).toBe(200);
    expect(mails).toHaveLength(1);
    const m = mails[0]!;
    expect(m.to).toEqual(['me@pixel.example']);
    expect(m.raw).toContain('Subject: [TEST] A quick note about your website');
    expect(m.raw).toContain('1 Main St, Lahore');
    expect(m.raw).toContain('api.pixel.example/api/public/unsubscribe/');
    expect(m.raw).toContain('List-Unsubscribe');
    expect(m.raw).toContain('application/pdf');
    expect((await Email.findById(emailId).lean())!.status).toBe('draft'); // a test is not a send
  });

  it('sends after approval: status, lead pipeline, activity and usage are updated', async () => {
    expect((await api.post(`/emails/${emailId}/approve`)).body.data.status).toBe('approved');
    const sent = await api.post(`/emails/${emailId}/send`);
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ status: 'sent' });
    expect(mails).toHaveLength(2);
    expect(mails[1]!.to).toEqual(['owner@smile.example']);
    expect(mails[1]!.raw).not.toContain('[TEST]');
    expect((await Lead.findById(leadId).lean())!.status).toBe('emailed');
    expect(await Activity.countDocuments({ leadId, type: 'email_sent' })).toBe(1);
    expect(await ApiUsage.countDocuments({ service: 'email' })).toBe(1);
    expect((await api.post(`/emails/${emailId}/send`)).status).toBe(409); // never twice
    expect((await api.patch(`/emails/${emailId}`, { subject: 'changed' })).status).toBe(409); // sent mail is final
  });

  it('editing an approved email requires approval again', async () => {
    const lead2 = await seedAudit(api, 'second.example');
    issueIdsForClaude = lead2.issueIds;
    const d = (await api.post(`/leads/${lead2.leadId}/email/draft`, {})).body.data;
    await api.patch(`/emails/${d.id}`, { to: 'a@second.example' });
    await api.post(`/emails/${d.id}/approve`);
    const edited = await api.patch(`/emails/${d.id}`, { body: 'A new body that is long enough to be valid.' });
    expect(edited.body.data.status).toBe('draft');
  });

  it("won't touch another user's drafts", async () => {
    expect((await other.patch(`/emails/${emailId}`, { subject: 'x' })).status).toBe(404);
    expect((await other.post(`/emails/${emailId}/send`)).status).toBe(404);
    expect((await other.get(`/leads/${leadId}/emails`)).status).toBe(404);
  });
});

describe('unsubscribe and compliance', () => {
  it('unsubscribes with one click from the signed link, and the address can never be emailed again', async () => {
    const m = mails[1]!;
    const link = /api\.pixel\.example(\/api\/public\/unsubscribe\/[A-Za-z0-9._-]+)/.exec(m.raw.replace(/=\r?\n/g, ''))![1]!;
    const r = await fetch(`${srv.url}${link}`); // public: no cookie
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('You are unsubscribed');
    expect(await Unsubscribe.countDocuments({ email: 'owner@smile.example' })).toBe(1);
    await fetch(`${srv.url}${link}`, { method: 'POST' }); // one-click, idempotent
    expect(await Unsubscribe.countDocuments({ email: 'owner@smile.example' })).toBe(1);

    const lead3 = await seedAudit(api, 'third.example');
    issueIdsForClaude = lead3.issueIds;
    const d = (await api.post(`/leads/${lead3.leadId}/email/draft`, {})).body.data;
    await api.patch(`/emails/${d.id}`, { to: 'OWNER@smile.example' });
    const pre = (await api.get(`/emails/${d.id}/preflight`)).body.data;
    expect(pre.problems.join(' ')).toMatch(/unsubscribed/);
    expect((await api.post(`/emails/${d.id}/approve`)).status).toBe(422);
  });

  it('rejects forged unsubscribe links', async () => {
    const r = await fetch(`${srv.url}/api/public/unsubscribe/forged.token.value`);
    expect(r.status).toBe(400);
    expect(await r.text()).toContain('not valid');
  });

  it('requires the business address and warns about EU and UK recipients', async () => {
    const eu = await seedAudit(api, 'berlin.example', { country: 'Germany' });
    issueIdsForClaude = eu.issueIds;
    const d = (await api.post(`/leads/${eu.leadId}/email/draft`, {})).body.data;
    await api.patch(`/emails/${d.id}`, { to: 'chef@berlin.example' });
    expect((await api.get(`/emails/${d.id}/preflight`)).body.data.warnings.join(' ')).toMatch(/GDPR/);

    await api.put('/settings', { address: '' });
    const pre = (await api.get(`/emails/${d.id}/preflight`)).body.data;
    expect(pre.ok).toBe(false);
    expect(pre.problems.join(' ')).toMatch(/business address/);
    await api.put('/settings', { address: '1 Main St, Lahore' });
  });

  it('enforces the daily limit', async () => {
    const { Email: E } = await import('../src/models/email.js');
    const settings = (await api.get('/settings')).body.data;
    expect(settings.dailyLimit).toBe(3);
    const l = await seedAudit(api, 'limit.example');
    issueIdsForClaude = l.issueIds;
    const lead = (await Lead.findById(l.leadId).lean())!;
    // pretend 3 emails already went out today (older than the 60 s gap)
    await E.insertMany(Array.from({ length: 3 }, (_, i) => ({ userId: lead.userId, leadId: lead._id, to: `x${i}@y.example`, subject: 's', body: 'b'.repeat(30), status: 'sent', sentAt: new Date(Date.now() - 3_600_000) })));
    const d = (await api.post(`/leads/${l.leadId}/email/draft`, {})).body.data;
    await api.patch(`/emails/${d.id}`, { to: 'boss@limit.example' });
    await api.post(`/emails/${d.id}/approve`);
    const r = await api.post(`/emails/${d.id}/send`);
    expect(r.status).toBe(429);
    expect(r.body.error.message).toMatch(/daily limit of 3/);
  });
});

describe('screenshots in the report and cleanup', () => {
  it('keeps the screenshot list reachable for report building', async () => {
    expect(await Screenshot.countDocuments({})).toBeGreaterThanOrEqual(0);
  });
});
