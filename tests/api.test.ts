import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { env, resetEnvCache } from '../src/config/env.js';
import { Audit, Issue, Screenshot } from '../src/models/audit.js';
import { ApiUsage, Activity } from '../src/models/activity.js';
import { Lead } from '../src/models/lead.js';
import { writeStorageFile } from '../src/lib/storage.js';
import type { ApiClient } from './helpers/client.js';
import { startServer } from './helpers/client.js';
import { startTestDb, type TestDb } from './helpers/db.js';

// The real queue talks to MongoDB through Agenda and would start audits (network). Stub it:
// we test our own API here and the audit runner separately.
const queued: string[] = [];
const cancelled: string[] = [];
vi.mock('../src/jobs/queue.js', () => ({
  enqueueAuditJob: vi.fn(async (id: string) => void queued.push(id)),
  cancelAuditJobs: vi.fn(async (ids: string[]) => void cancelled.push(...ids)),
  enqueueContactsJob: vi.fn(async () => undefined),
  startQueue: vi.fn(),
  stopQueue: vi.fn(),
}));

/** API keys come from the server environment; tests change them like a deployment would. */
function setServerKey(name: 'GOOGLE_PLACES_API_KEY' | 'SERPER_API_KEY' | 'PAGESPEED_API_KEY' | 'ANTHROPIC_API_KEY', value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  resetEnvCache();
}

let db: TestDb;
let srv: Awaited<ReturnType<typeof startServer>>;
let alice: ApiClient;
let bob: ApiClient;

// ---- Google Places stub (everything else uses the real fetch) ----
const realFetch = globalThis.fetch;
let placesCalls = 0;
let serperCalls = 0;
let lastSerperBody: Record<string, unknown> = {};
const PAGES: Record<string, unknown> = {
  first: {
    places: Array.from({ length: 20 }, (_, i) => ({
      id: `p${i}`,
      displayName: { text: `Clinic ${i}` },
      types: ['dentist', 'health'],
      formattedAddress: `Street ${i}`,
      websiteUri: i % 4 === 0 ? undefined : `https://clinic${i}.example/?utm_source=x`,
      internationalPhoneNumber: `+92 300 000${String(i).padStart(4, '0')}`,
      rating: 3 + (i % 20) / 10,
    })),
    nextPageToken: 'tok2',
  },
  tok2: {
    places: Array.from({ length: 20 }, (_, i) => ({
      id: `q${i}`,
      displayName: { text: `Dental ${i}` },
      types: ['dental_clinic'],
      websiteUri: `https://dental${i}.example/`,
      rating: 4,
    })),
  },
};

beforeAll(async () => {
  setServerKey('GOOGLE_PLACES_API_KEY', 'AIzaSyGoodKey1234567890wxyz');
  setServerKey('ANTHROPIC_API_KEY', 'sk-ant-SECRET-abcd');
  db = await startTestDb();
  srv = await startServer();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://places.googleapis.com/')) {
      placesCalls++;
      const key = (init?.headers as Record<string, string>)['X-Goog-Api-Key'];
      if (key === 'BAD_KEY') {
        return new Response(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } }), { status: 400 });
      }
      const body = JSON.parse(String(init?.body));
      // Real addresses name the city that was searched ("dentist in Lahore, Pakistan").
      const city = /in (.+?),/.exec(body.textQuery)?.[1] ?? '';
      const pageData = PAGES[body.pageToken ?? 'first'] as { places: { formattedAddress?: string }[]; nextPageToken?: string };
      const withCity = { ...pageData, places: pageData.places.map((p) => ({ ...p, formattedAddress: `${p.formattedAddress ?? 'Main Road'}, ${city}` })) };
      return new Response(JSON.stringify(withCity), { status: 200 });
    }
    if (url === 'https://google.serper.dev/places') {
      serperCalls++;
      if ((init?.headers as Record<string, string>)['X-API-KEY'] === 'BAD_SERPER') {
        return new Response(JSON.stringify({ message: 'Unauthorized.', statusCode: 403 }), { status: 403 });
      }
      const body = JSON.parse(String(init?.body));
      lastSerperBody = body;
      const page: number = body.page;
      const tag = page === 1 ? '' : `${page}-`;
      const places =
        page <= 8
          ? Array.from({ length: 10 }, (_, i) => ({
              title: `Serper Clinic ${tag}${i}`,
              address: `Road ${i}, ${/in (.+?),/.exec(body.q)?.[1] ?? ''}`,
              // a few results have no website, like real data
              website: page > 1 && i === 9 ? undefined : `https://serper${tag}${i}.example/`,
              phoneNumber: '0300 0000000',
              rating: 4.5,
              ratingCount: 12,
              cid: `c${tag}${i}`,
              // the /places endpoint returns one "category" (not type/types); one unrelated business on page 1
              category: page === 1 && i === 5 ? 'Pharmacy' : 'Dental clinic',
            }))
          : [];
      return new Response(JSON.stringify({ places }), { status: 200 });
    }
    return realFetch(input, init);
  });
  alice = srv.client();
  bob = srv.client();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await srv.close();
  await db.stop();
});

describe('auth and security', () => {
  it('serves health publicly and rejects anonymous access with the standard error shape', async () => {
    expect((await alice.get('/health')).body).toEqual({ data: { status: 'ok' } });
    const r = await alice.get('/leads');
    expect(r.status).toBe(401);
    expect(r.body.error).toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('registers the first user, sets httpOnly auth cookie and a readable CSRF cookie', async () => {
    const res = await fetch(`${srv.url}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice', email: 'Alice@Example.com', password: 'correct horse battery' }),
    });
    expect(res.status).toBe(201);
    const cookies = res.headers.getSetCookie();
    expect(cookies.find((c) => c.startsWith('ls_token='))).toMatch(/HttpOnly/i);
    expect(cookies.find((c) => c.startsWith('ls_csrf='))).not.toMatch(/HttpOnly/i);
    const json = (await res.json()) as { data: { email: string } };
    expect(json.data.email).toBe('alice@example.com');
    expect(JSON.stringify(json)).not.toMatch(/password/i);
  });

  it('validates input with per-field messages (422)', async () => {
    const r = await alice.post('/auth/register', { name: '', email: 'nope', password: 'short' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(Object.keys(r.body.error.details.fields).sort()).toEqual(['email', 'name', 'password']);
  });

  it('rejects unknown fields', async () => {
    const r = await alice.post('/auth/login', { email: 'a@b.co', password: 'x', admin: true });
    expect(r.status).toBe(422);
  });

  it('logs in, returns the current user and rejects wrong passwords without revealing which part was wrong', async () => {
    const bad = await alice.post('/auth/login', { email: 'alice@example.com', password: 'wrong password' });
    expect(bad.status).toBe(401);
    const unknown = await alice.post('/auth/login', { email: 'nobody@example.com', password: 'wrong password' });
    expect(unknown.body.error.message).toBe(bad.body.error.message);

    const ok = await alice.post('/auth/login', { email: 'alice@example.com', password: 'correct horse battery' });
    expect(ok.status).toBe(200);
    const me = await alice.get('/auth/me');
    expect(me.body.data).toMatchObject({ email: 'alice@example.com', name: 'Alice', role: 'owner' });
  });

  it('blocks state-changing requests without the CSRF header', async () => {
    const r = await alice.request('PATCH', '/settings', { agencyName: 'X' }, { csrf: false });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
  });

  it('stores the password hashed', async () => {
    const { User } = await import('../src/models/user.js');
    const u = await User.findOne({ email: 'alice@example.com' }).lean();
    expect(u!.passwordHash).toMatch(/^\$2[aby]\$12\$/);
  });

  it('allows a second account only because ALLOW_REGISTRATION=true in tests', async () => {
    const r = await bob.post('/auth/register', { name: 'Bob', email: 'bob@example.com', password: 'another good password' });
    expect(r.status).toBe(201);
    expect((await bob.get('/auth/me')).body.data.role).toBe('member');
  });

  it('logout clears the session', async () => {
    const tmp = srv.client();
    await tmp.post('/auth/login', { email: 'alice@example.com', password: 'correct horse battery' });
    expect((await tmp.get('/auth/me')).status).toBe(200);
    await tmp.post('/auth/logout');
    expect((await tmp.get('/auth/me')).status).toBe(401);
  });
});

describe('settings and API keys', () => {
  it('saves profile fields and validates them', async () => {
    const ok = await alice.put('/settings', { agencyName: 'Pixel Agency', brandColor: '#0ea5e9', address: '1 Main St', dailyLimit: 20, monthlyBudget: 0 });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ agencyName: 'Pixel Agency', brandColor: '#0ea5e9' });
    const bad = await alice.put('/settings', { brandColor: 'blue', logoUrl: 'javascript:alert(1)' });
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.body.error.details.fields).sort()).toEqual(['brandColor', 'logoUrl']);
  });

  it('reads API keys from the server environment and only ever returns the last 4 characters', async () => {
    const r = await alice.get('/settings');
    expect(r.body.data.keys.places).toEqual({ set: true, masked: '••••••••wxyz', envVar: 'GOOGLE_PLACES_API_KEY or SERPER_API_KEY' });
    expect(r.body.data.keys.ai.masked).toBe('••••••••abcd');
    expect(r.body.data.keys.pagespeed).toEqual({ set: false, masked: null, envVar: 'PAGESPEED_API_KEY' });
    expect(JSON.stringify(r.body)).not.toContain('AIzaSyGoodKey');
    expect(JSON.stringify(r.body)).not.toContain('sk-ant-SECRET');
  });

  it('has no endpoint to store or change keys from the browser', async () => {
    expect((await alice.put('/settings/keys', { places: 'x' })).status).toBe(404);
    expect((await alice.put('/settings', { keys: { places: 'x' } })).status).toBe(422);
  });

  it('tests the server key with a clear error for an invalid one', async () => {
    setServerKey('GOOGLE_PLACES_API_KEY', 'BAD_KEY');
    const bad = await alice.post('/settings/keys/test', { name: 'places' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_API_KEY');
    setServerKey('GOOGLE_PLACES_API_KEY', 'AIzaSyGoodKey1234567890wxyz');
    const good = await alice.post('/settings/keys/test', { name: 'places' });
    expect(good.status).toBe(200);
    expect(good.body.data.message).toMatch(/works/);
    expect((await alice.post('/settings/keys/test', { name: 'places', key: 'smuggled' })).status).toBe(422);
  });

  it('says which variable to set when a key is missing', async () => {
    const r = await alice.post('/settings/keys/test', { name: 'pagespeed' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('API_KEY_MISSING');
    expect(r.body.error.message).toContain('PAGESPEED_API_KEY');
  });
});

describe('leads', () => {
  let leadId: string;

  it('creates a lead, de-duplicates by domain and validates the URL', async () => {
    const r = await alice.post('/leads', { businessName: 'Smile Dental', websiteUrl: 'www.smile.example', phone: '+92 300 1112223', tags: ['lahore'] });
    expect(r.status).toBe(201);
    leadId = r.body.data.id;
    expect(r.body.data).toMatchObject({ domain: 'smile.example', websiteUrl: 'https://www.smile.example/', status: 'new', whatsappUrl: 'https://wa.me/923001112223' });
    expect(r.body.data.userId).toBeUndefined();

    const dup = await alice.post('/leads', { businessName: 'Other name', websiteUrl: 'https://smile.example/about' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.details.leadId).toBe(leadId);

    const bad = await alice.post('/leads', { businessName: 'X', websiteUrl: 'not a url' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details.fields.websiteUrl).toBeDefined();
  });

  it('lists with pagination meta, search, filters and sorting', async () => {
    for (let i = 0; i < 5; i++) await alice.post('/leads', { businessName: `Bulk ${i}`, websiteUrl: `https://bulk${i}.example`, niche: i % 2 ? 'dentist' : 'gym', country: 'Pakistan' });
    const all = await alice.get('/leads?page=1&pageSize=3&sort=businessName&order=asc');
    expect(all.body.meta).toEqual({ page: 1, pageSize: 3, total: 6 });
    expect(all.body.data).toHaveLength(3);
    expect(all.body.data[0].businessName).toBe('Bulk 0');

    expect((await alice.get('/leads?q=smile')).body.meta.total).toBe(1);
    expect((await alice.get('/leads?niche=dentist')).body.meta.total).toBe(2);
    expect((await alice.get('/leads?tag=lahore')).body.meta.total).toBe(1);
    expect((await alice.get('/leads?q=.*')).body.meta.total).toBe(0); // regex characters are escaped
    expect((await alice.get('/leads?pageSize=1000')).status).toBe(422);
    expect((await alice.get('/leads?status=bogus')).status).toBe(422);
  });

  it('patches fields and records status changes in the activity timeline', async () => {
    const r = await alice.patch(`/leads/${leadId}`, { status: 'replied', notes: 'Called them', dealValue: 1500, tags: ['lahore', 'hot'] });
    expect(r.body.data).toMatchObject({ status: 'replied', notes: 'Called them', dealValue: 1500 });
    const acts = await alice.get(`/leads/${leadId}/activities`);
    const types = acts.body.data.map((a: { type: string }) => a.type);
    expect(types).toEqual(expect.arrayContaining(['lead_created', 'status_changed', 'note_updated']));
    expect((await alice.patch(`/leads/${leadId}`, { status: 'bogus' })).status).toBe(422);
    expect((await alice.patch(`/leads/${leadId}`, { userId: 'x' })).status).toBe(422);
  });

  it('applies bulk actions', async () => {
    const list = (await alice.get('/leads?pageSize=100')).body.data as { id: string }[];
    const ids = list.map((l) => l.id);
    expect((await alice.post('/leads/bulk', { ids, operation: { action: 'addTag', value: 'batch' } })).body.data.affected).toBe(6);
    expect((await alice.get('/leads?tag=batch')).body.meta.total).toBe(6);
    expect((await alice.post('/leads/bulk', { ids, operation: { action: 'removeTag', value: 'batch' } })).status).toBe(200);
    expect((await alice.get('/leads?tag=batch')).body.meta.total).toBe(0);
    expect((await alice.post('/leads/bulk', { ids: ids.slice(0, 2), operation: { action: 'status', value: 'lost' } })).body.data.affected).toBe(2);
    expect((await alice.post('/leads/bulk', { ids: [], operation: { action: 'delete' } })).status).toBe(422);
  });

  it('never exposes or modifies another user\'s leads', async () => {
    expect((await bob.get(`/leads/${leadId}`)).status).toBe(404);
    expect((await bob.patch(`/leads/${leadId}`, { notes: 'hacked' })).status).toBe(404);
    expect((await bob.delete(`/leads/${leadId}`)).status).toBe(404);
    expect((await bob.post(`/leads/${leadId}/audit`)).status).toBe(404);
    expect((await bob.get(`/leads/${leadId}/activities`)).status).toBe(404);
    expect((await bob.get('/leads')).body.meta.total).toBe(0);
    expect((await bob.post('/leads/bulk', { ids: [leadId], operation: { action: 'delete' } })).status).toBe(404);
    expect((await alice.get(`/leads/${leadId}`)).body.data.notes).toBe('Called them');
    // same domain is fine for a different user
    expect((await bob.post('/leads', { businessName: 'Smile (Bob)', websiteUrl: 'https://smile.example' })).status).toBe(201);
  });

  it('returns 404 for malformed ids', async () => {
    expect((await alice.get('/leads/not-an-id')).status).toBe(404);
  });
});

describe('audit queue, issues and screenshots', () => {
  let leadId: string;
  let auditId: string;

  it('queues one audit per lead (409 while one is active)', async () => {
    leadId = (await alice.post('/leads', { businessName: 'Audit Me', websiteUrl: 'https://auditme.example' })).body.data.id;
    const a = await alice.post(`/leads/${leadId}/audit`);
    expect(a.status).toBe(201);
    auditId = a.body.data.auditId;
    expect(queued).toContain(auditId);
    const again = await alice.post(`/leads/${leadId}/audit`);
    expect(again.status).toBe(409);
    expect((await Audit.findById(auditId).lean())!.status).toBe('queued');
  });

  it('lists the queue with a status summary', async () => {
    const q = await alice.get('/audits/queue?status=queued');
    expect(q.body.meta.summary.queued).toBe(1);
    expect(q.body.data[0]).toMatchObject({ id: auditId, status: 'queued', lead: { businessName: 'Audit Me' } });
    expect((await alice.get('/audits/queue?status=nope')).status).toBe(422);
  });

  it('cancels a queued audit and retries a cancelled one', async () => {
    expect((await alice.post(`/audits/${auditId}/cancel`)).status).toBe(200);
    expect(cancelled).toContain(auditId);
    expect((await Audit.findById(auditId).lean())!.status).toBe('cancelled');
    expect((await alice.post(`/audits/${auditId}/cancel`)).status).toBe(409);
    expect((await alice.post(`/audits/${auditId}/retry`)).status).toBe(200);
    expect((await Audit.findById(auditId).lean())!.status).toBe('queued');
    expect((await alice.post(`/audits/${auditId}/retry`)).status).toBe(409); // not failed
  });

  it('bulk-queues audits and reports skipped leads', async () => {
    const other = (await alice.post('/leads', { businessName: 'Second', websiteUrl: 'https://second.example' })).body.data.id;
    const r = await alice.post('/audits/bulk', { leadIds: [leadId, other] });
    expect(r.body.data.queued).toHaveLength(1);
    expect(r.body.data.skipped[0]).toMatchObject({ leadId, reason: expect.stringMatching(/already/) });
  });

  it('streams live audit events (Server-Sent Events) to the owner only', async () => {
    const controller = new AbortController();
    const res = await fetch(`${srv.url}/api/audits/stream`, { headers: { cookie: alice.cookieHeader }, signal: controller.signal });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const { publishAudit } = await import('../src/lib/events.js');
    const me = await alice.get('/auth/me');
    publishAudit({ userId: 'someone-else', auditId: 'x', leadId: 'y', status: 'running', step: 'LEAK', progress: 50 });
    publishAudit({ userId: me.body.data.id, auditId: 'a1', leadId: 'l1', status: 'running', step: 'Crawling', progress: 40 });
    let text = '';
    const deadline = Date.now() + 4000;
    while (!text.includes('Crawling') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    controller.abort();
    expect(text).toContain('event: audit');
    expect(text).toContain('"step":"Crawling"');
    expect(text).not.toContain('LEAK');
    expect(text).not.toContain('userId');
    expect((await srv.client().get('/audits/stream')).status).toBe(401);
  });

  it('hides and edits issues (ownership enforced) and keeps the lead issue count in sync', async () => {
    const uidOf = (await Lead.findById(leadId).lean())!.userId;
    const done = await Audit.create({ userId: uidOf, leadId, status: 'done', healthScore: 61 });
    await Lead.updateOne({ _id: leadId }, { $set: { lastAuditId: done._id, issueCount: 2 } });
    const mk = (title: string) => Issue.create({ userId: uidOf, auditId: done._id, leadId, checkId: 'seo.title', category: 'seo', severity: 'warning', title, fixHint: 'fix' });
    const [i1] = [await mk('First'), await mk('Second')];

    const hide = await alice.patch(`/issues/${i1._id}`, { hidden: true });
    expect(hide.body.data.hidden).toBe(true);
    expect((await Lead.findById(leadId).lean())!.issueCount).toBe(1);

    const edit = await alice.patch(`/issues/${i1._id}`, { editedText: 'Custom wording' });
    expect(edit.body.data.editedText).toBe('Custom wording');
    expect((await bob.patch(`/issues/${i1._id}`, { hidden: false })).status).toBe(404);
    expect((await alice.patch(`/issues/${i1._id}`, { title: 'rewrite' })).status).toBe(422);

    const detail = await alice.get(`/audits/${done._id}`);
    expect(detail.body.data.issues).toHaveLength(2);
    expect((await bob.get(`/audits/${done._id}`)).status).toBe(404);
  });

  it('serves screenshots only to their owner', async () => {
    const lead = (await Lead.findById(leadId).lean())!;
    const aud = await Audit.findOne({ leadId }).lean();
    const file = `screenshots/${aud!._id}/desktop.jpg`;
    await writeStorageFile(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const shot = await Screenshot.create({ userId: lead.userId, auditId: aud!._id, leadId, type: 'desktop', file });
    const r = await fetch(`${srv.url}/api/screenshots/${shot._id}/file`, { headers: { cookie: alice.cookieHeader } });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/jpeg');
    expect((await r.arrayBuffer()).byteLength).toBe(4);
    const denied = await fetch(`${srv.url}/api/screenshots/${shot._id}/file`, { headers: { cookie: bob.cookieHeader } });
    expect(denied.status).toBe(404);
  });

  it('deletes a lead together with its audits, issues, screenshots, files and activity', async () => {
    const audits = await Audit.find({ leadId }).lean();
    expect(audits.length).toBeGreaterThan(0);
    const dir = path.join(env().STORAGE_PATH, 'screenshots', String(audits.find((a) => a.status === 'done')!._id));
    expect((await alice.delete(`/leads/${leadId}`)).status).toBe(200);
    expect(await Audit.countDocuments({ leadId })).toBe(0);
    expect(await Issue.countDocuments({ leadId })).toBe(0);
    expect(await Screenshot.countDocuments({ leadId })).toBe(0);
    expect(await Activity.countDocuments({ leadId })).toBe(0);
    await expect(fs.access(dir)).rejects.toThrow();
    expect(cancelled.length).toBeGreaterThan(0);
  });
});

describe('lead finder (Google Places)', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    country: 'Pakistan',
    city: 'Lahore',
    niche: 'dentist',
    count: 10,
    filters: { mustHaveWebsite: true, excludeDuplicates: true, excludeContacted: false },
    ...over,
  });
  let searchId: string;

  it('asks for the Places key when the server has none', async () => {
    setServerKey('GOOGLE_PLACES_API_KEY', undefined);
    const r = await bob.post('/searches', body());
    setServerKey('GOOGLE_PLACES_API_KEY', 'AIzaSyGoodKey1234567890wxyz');
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('API_KEY_MISSING');
    expect(r.body.error.message).toMatch(/Google Places connection is not set up/);
    expect(r.body.error.message).not.toMatch(/.env|API_KEY/); // no server internals in user-facing text
  });

  it('validates the request', async () => {
    const r = await alice.post('/searches', body({ count: 7, niche: '', filters: { minRating: 5, maxRating: 2 } }));
    expect(r.status).toBe(422);
    expect(Object.keys(r.body.error.details.fields)).toEqual(expect.arrayContaining(['count', 'niche', 'filters.minRating']));
  });

  it('estimates the cost before running', async () => {
    const e = await alice.post('/searches/estimate', body({ city: 'Karachi', count: 40 }));
    expect(e.body.data).toMatchObject({ cached: false, maxRequests: 2, estimatedCostUsd: 0.07, query: 'dentist in Karachi, Pakistan' });
    // only 5 to 40, in steps of 5
    for (const count of [0, 7, 45, 50]) expect((await alice.post('/searches/estimate', body({ count }))).status).toBe(422);
    expect((await alice.post('/searches/estimate', body({ count: 5 }))).status).toBe(200);
  });

  it('returns real-shaped results with websites only, de-duplicated, and records the cost', async () => {
    placesCalls = 0;
    const r = await alice.post('/searches', body());
    expect(r.status).toBe(201);
    searchId = r.body.data.id;
    expect(r.body.data.results).toHaveLength(10);
    expect(r.body.data.results.every((c: { websiteUrl: string }) => c.websiteUrl.startsWith('https://'))).toBe(true);
    expect(r.body.data.results[0].websiteUrl).not.toContain('utm_source');
    expect(r.body.data).toMatchObject({ fromCache: false, apiRequests: 1, cost: 0.035 });
    expect(placesCalls).toBe(1); // 15 of the first 20 have websites, enough for 10
    const usage = await ApiUsage.find({ service: 'places' }).lean();
    expect(usage).toHaveLength(1);
    expect(usage[0]!.cost).toBeCloseTo(0.035);
  });

  it('serves the same query from the 30-day cache without calling Google again', async () => {
    placesCalls = 0;
    const again = await alice.post('/searches', body());
    expect(again.body.data).toMatchObject({ fromCache: true, apiRequests: 0, cost: 0 });
    expect(placesCalls).toBe(0);
    expect((await alice.post('/searches/estimate', body())).body.data).toMatchObject({ cached: true, estimatedCostUsd: 0 });
  });

  it('fetches the next page only when more candidates are needed', async () => {
    placesCalls = 0;
    const r = await alice.post('/searches', body({ count: 20 }));
    expect(r.body.data.results).toHaveLength(20);
    expect(placesCalls).toBe(1); // page 2 only (page 1 is cached)
    expect(r.body.data.apiRequests).toBe(1);
  });

  it('applies the rating filter', async () => {
    const r = await alice.post('/searches', body({ filters: { mustHaveWebsite: true, minRating: 4.5, excludeDuplicates: true, excludeContacted: false } }));
    expect(r.body.data.results.every((c: { rating: number }) => c.rating >= 4.5)).toBe(true);
  });

  it('lists search history and returns a search with current lead statuses', async () => {
    const list = await alice.get('/searches?pageSize=2');
    expect(list.body.meta.total).toBeGreaterThanOrEqual(4);
    expect(list.body.data[0].results).toBeUndefined();
    expect((await alice.get(`/searches/${searchId}`)).body.data.results).toHaveLength(10);
    expect((await bob.get(`/searches/${searchId}`)).status).toBe(404);
  });

  it('saves selected results as leads into a list and queues audits in one step', async () => {
    const results = (await alice.get(`/searches/${searchId}`)).body.data.results as { placeId: string }[];
    const pick = results.slice(0, 3).map((r) => r.placeId);
    queued.length = 0;
    const r = await alice.post(`/searches/${searchId}/leads`, { placeIds: pick, listName: 'Dentists Lahore', audit: true });
    expect(r.status).toBe(200);
    expect(r.body.data.saved).toHaveLength(3);
    expect(r.body.data.auditsQueued).toBe(3);
    expect(queued).toHaveLength(3);

    const leads = await alice.get('/leads?tag=Dentists%20Lahore');
    expect(leads.body.meta.total).toBe(3);
    expect(leads.body.data[0]).toMatchObject({ country: 'Pakistan', city: 'Lahore', niche: 'dentist', status: 'new' });

    // saving again does not duplicate; audits are skipped because they are already queued
    const again = await alice.post(`/searches/${searchId}/leads`, { placeIds: pick, audit: true });
    expect(again.body.data.saved.every((s: { created: boolean }) => !s.created)).toBe(true);
    expect(again.body.data.auditsQueued).toBe(0);
    expect(again.body.data.auditsSkipped).toHaveLength(3);

    const refreshed = (await alice.get(`/searches/${searchId}`)).body.data.results as { placeId: string; leadStatus?: string }[];
    expect(refreshed.find((x) => x.placeId === pick[0])!.leadStatus).toBe('new');
    expect((await alice.post(`/searches/${searchId}/leads`, { placeIds: ['nope'] })).status).toBe(400);
  });

  it('excludes already saved leads from the next search by default', async () => {
    const r = await alice.post('/searches', body({ count: 20 }));
    const names = r.body.data.results.map((c: { businessName: string }) => c.businessName);
    expect(r.body.data.results).toHaveLength(20);
    expect(names).not.toContain('Clinic 1');
  });

  it('enforces the monthly budget before paying for a new query', async () => {
    await alice.put('/settings', { monthlyBudget: 0.05 });
    const blocked = await alice.post('/searches', body({ city: 'Islamabad' }));
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('BUDGET_EXCEEDED');
    // cached queries still work (they cost nothing)
    expect((await alice.post('/searches', body())).status).toBe(201);
    await alice.put('/settings', { monthlyBudget: 0 });
  });

  it('maps Google errors to clear messages', async () => {
    setServerKey('GOOGLE_PLACES_API_KEY', 'BAD_KEY');
    const r = await bob.post('/searches', body({ city: 'Multan' }));
    setServerKey('GOOGLE_PLACES_API_KEY', 'AIzaSyGoodKey1234567890wxyz');
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('INVALID_API_KEY');
  });

  it('uses Serper.dev when only SERPER_API_KEY is set', async () => {
    setServerKey('GOOGLE_PLACES_API_KEY', undefined);
    setServerKey('SERPER_API_KEY', 'serper-good-key');
    serperCalls = 0;
    try {
      const r = await bob.post('/searches', body({ city: 'Hyderabad', count: 10 }));
      expect(r.status).toBe(201);
      expect(r.body.data.results).toHaveLength(10);
      expect(r.body.data.results[0]).toMatchObject({ placeId: 'c0', businessName: 'Serper Clinic 0', phone: '0300 0000000', websiteUrl: 'https://serper0.example/' });
      // the pharmacy does not fit the "dentist" niche, so a second page is needed for 10 results
      expect(r.body.data.results.map((c: { placeId: string }) => c.placeId)).not.toContain('c5');
      expect(serperCalls).toBe(2);
      // searches from inside the chosen country, in English
      expect(lastSerperBody).toMatchObject({ q: 'dentist in Hyderabad, Pakistan', gl: 'pk', hl: 'en', page: 2 });

      const test = await alice.post('/settings/keys/test', { name: 'places' });
      expect(test.body.data.message).toMatch(/Serper API key works/);

      serperCalls = 0;
      const forty = await bob.post('/searches', body({ city: 'Quetta', count: 40 }));
      expect(forty.status).toBe(201);
      expect(forty.body.data.results).toHaveLength(40); // exactly the number asked for
      expect(serperCalls).toBe(5); // 9 + 9 + 9 + 9 + 9 dentists with websites
      const estimate = await bob.post('/searches/estimate', body({ city: 'Peshawar', count: 40 }));
      expect(estimate.body.data.maxRequests).toBe(4);

      setServerKey('SERPER_API_KEY', 'BAD_SERPER');
      const bad = await bob.post('/searches', body({ city: 'Sukkur' }));
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('INVALID_API_KEY');
    } finally {
      setServerKey('SERPER_API_KEY', undefined);
      setServerKey('GOOGLE_PLACES_API_KEY', 'AIzaSyGoodKey1234567890wxyz');
    }
  });
});

describe('dashboard', () => {
  it('returns real aggregates', async () => {
    const r = await alice.get('/dashboard/overview?days=7');
    expect(r.status).toBe(200);
    expect(r.body.data.kpis.leadsFound).toBeGreaterThan(0);
    expect(r.body.data.leadsPerDay).toHaveLength(7);
    const d = r.body.data;
    expect(d.auditsPerDay).toHaveLength(7);
    expect(d.emailsPerDay).toHaveLength(7);
    expect(d.pipeline.map((p: { status: string }) => p.status)).toEqual(['new', 'audited', 'emailed', 'opened', 'replied', 'meeting', 'won', 'lost']);
    const pipelineTotal = d.pipeline.reduce((n: number, p: { count: number }) => n + p.count, 0);
    expect(pipelineTotal).toBe(d.reach.total);
    expect(pipelineTotal).toBeGreaterThan(0);
    expect(d.siteTypes.reduce((n: number, t: { count: number }) => n + t.count, 0)).toBe(d.reach.total);
    expect(d.health).toEqual({ poor: expect.any(Number), fair: expect.any(Number), good: expect.any(Number) });
    expect(Array.isArray(d.categoryScores)).toBe(true);
    expect(d.outreach).toMatchObject({ emailsSent: expect.any(Number), contacted: expect.any(Number), replied: expect.any(Number), won: expect.any(Number) });
    // Other users' leads never count.
    const bobData = (await bob.get('/dashboard/overview?days=7')).body.data;
    expect(bobData.reach.total).toBe(bobData.pipeline.reduce((n: number, p: { count: number }) => n + p.count, 0));
    expect((await alice.get('/dashboard/overview?from=2025-02-01&to=2025-01-01')).status).toBe(422);
  });
});

describe('unknown routes', () => {
  it('return the standard error shape', async () => {
    const r = await alice.get('/nope');
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('NOT_FOUND');
  });
  it('sets security headers', async () => {
    const r = await alice.get('/health');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-powered-by')).toBeNull();
  });
});

describe('owner decisions on apps found by name', () => {
  it('confirms an app (it then counts for reports) or removes it for good', async () => {
    const created = await alice.post('/leads', { businessName: 'Apps Co', websiteUrl: 'https://apps-co.example/' });
    const id = created.body.data.id;
    await Lead.updateOne(
      { _id: id },
      {
        $set: {
          apps: [
            { store: 'apple', appId: '111', url: 'https://apps.apple.com/app/id111', match: 'possible', name: 'Apps Co', available: true, problems: [] },
            { store: 'google', appId: 'com.other', url: 'https://play.google.com/store/apps/details?id=com.other', match: 'possible', name: 'Apps Co Other', available: true, problems: [] },
          ],
        },
      },
    );
    const ok = await alice.post(`/leads/${id}/apps/decision`, { store: 'apple', appId: '111', decision: 'confirm' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.apps.find((a: { appId: string }) => a.appId === '111')).toMatchObject({ match: 'confirmed', confirmedByUser: true });

    const no = await alice.post(`/leads/${id}/apps/decision`, { store: 'google', appId: 'com.other', decision: 'reject' });
    expect(no.body.data.apps.map((a: { appId: string }) => a.appId)).toEqual(['111']);
    expect(no.body.data.rejectedApps).toEqual(['google:com.other']);

    expect((await alice.post(`/leads/${id}/apps/decision`, { store: 'google', appId: 'nope', decision: 'confirm' })).status).toBe(404);
    expect((await alice.post(`/leads/${id}/apps/decision`, { store: 'web', appId: '1', decision: 'confirm' })).status).toBe(422);
    expect((await bob.post(`/leads/${id}/apps/decision`, { store: 'apple', appId: '111', decision: 'reject' })).status).toBe(404); // not bob's lead
  });
});

describe('website type filter', () => {
  it('filters leads by the kind of website', async () => {
    const a = (await alice.post('/leads', { businessName: 'Landing Co', websiteUrl: 'https://landing-co.example/' })).body.data.id;
    const b = (await alice.post('/leads', { businessName: 'Shop Co', websiteUrl: 'https://shop-co.example/' })).body.data.id;
    await Lead.updateOne({ _id: a }, { $set: { siteType: 'landing' } });
    await Lead.updateOne({ _id: b }, { $set: { siteType: 'webapp' } });
    const r = await alice.get('/leads?siteType=webapp&pageSize=100');
    expect(r.status).toBe(200);
    expect(r.body.data.map((l: { id: string }) => l.id)).toEqual([b]);
    expect((await alice.get('/leads?siteType=blog')).status).toBe(422);
  });
});
