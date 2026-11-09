/**
 * Developer tool: runs the REAL audit pipeline on one public URL (no queue, temporary in-memory DB)
 * and prints the result. Usage:  npm run audit:url -- https://example.com
 * Optional: set PAGESPEED_API_KEY in backend/.env to use your PageSpeed key.
 */
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import crypto from 'node:crypto';

process.env.NODE_ENV ??= 'development';
process.env.JWT_SECRET ??= crypto.randomBytes(32).toString('hex');
const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri('audit-url');
process.env.STORAGE_DIR ??= 'storage/audit-url';

const { connectDb } = await import('../src/db.js');
const { runAudit } = await import('../src/audit/runner.js');
const { closeBrowser } = await import('../src/audit/checks/browser.js');
const { Audit, Issue, Screenshot } = await import('../src/models/audit.js');
const { Lead } = await import('../src/models/lead.js');
const { extractDomain, normalizeWebsiteUrl } = await import('../src/lib/url.js');

const input = process.argv[2];
if (!input) {
  console.error('Usage: npm run audit:url -- https://example.com');
  process.exit(1);
}
const url = normalizeWebsiteUrl(input);
await connectDb(process.env.MONGODB_URI);

const userId = new mongoose.Types.ObjectId();
const lead = await Lead.create({ userId, businessName: extractDomain(url), domain: extractDomain(url), websiteUrl: url });
const audit = await Audit.create({ userId, leadId: lead._id, status: 'queued' });

const started = Date.now();
await runAudit(String(audit._id), new AbortController().signal);
const seconds = ((Date.now() - started) / 1000).toFixed(1);

const done = (await Audit.findById(audit._id).lean())!;
const issues = await Issue.find({ auditId: audit._id }).lean();
const shots = await Screenshot.find({ auditId: audit._id }).lean();
const order = { critical: 0, warning: 1, info: 2 } as const;
issues.sort((a, b) => order[a.severity] - order[b.severity]);

console.log(`\nAudit of ${url} finished in ${seconds}s  (status: ${done.status})`);
console.log(`Health score: ${done.healthScore}   Category scores: ${JSON.stringify(done.scores)}`);
const executed = done.checks.filter((c) => c.status !== 'skipped').length;
console.log(`Checks executed: ${executed}   skipped: ${done.checks.filter((c) => c.status === 'skipped').length}   issues: ${issues.length}`);
console.log(`Screenshots: ${shots.map((s) => `${s.type} -> ${s.file}`).join(', ') || 'none'}\n`);
for (const i of issues) console.log(`[${i.severity.toUpperCase()}] (${i.category}) ${i.title}\n    evidence: ${JSON.stringify(i.evidence?.value)?.slice(0, 160)}`);
console.log('\nSkipped checks (not problems):');
for (const c of done.checks.filter((x) => x.status === 'skipped')) console.log(`  - ${c.checkId}: ${c.reason}`);

await closeBrowser();
await mongoose.disconnect();
await mongod.stop();
process.exit(0);
