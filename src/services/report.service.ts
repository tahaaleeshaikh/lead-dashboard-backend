import fs from 'node:fs/promises';
import type { Types } from 'mongoose';
import { getBrowser } from '../audit/checks/browser.js';
import { AppError } from '../lib/errors.js';
import { resolveStoragePath, writeStorageFile } from '../lib/storage.js';
import { Audit, Issue, Screenshot } from '../models/audit.js';
import { Lead } from '../models/lead.js';
import { Report } from '../models/report.js';
import { Settings } from '../models/settings.js';
import { logActivity } from './activity.service.js';
import { brandColorOf } from './settings.service.js';

const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const SEV_LABEL = { critical: 'Critical', warning: 'Warning', info: 'Info' } as const;
const SEV_COLOR = { critical: '#b91c1c', warning: '#b45309', info: '#1d4ed8' } as const;
const CAT_LABEL: Record<string, string> = {
  availability: 'Availability', performance: 'Performance', mobile: 'Mobile', functionality: 'Functionality', seo: 'SEO', accessibility: 'Accessibility',
  security: 'Security', branding: 'Branding', email_dns: 'Email / DNS', technology: 'Technology',
};

export interface ReportIssue {
  id: string;
  category: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  /** What the report shows: the agency's edited wording, else the AI explanation, else the measured impact */
  text: string;
  impact: string;
  fixHint: string;
  evidence: string;
}

export interface ReportData {
  agency: { name: string; logoUrl: string; brandColor: string; website: string; address: string; email: string; phone: string; services: string[] };
  business: { name: string; website: string };
  healthScore: number | null;
  scores: Record<string, number>;
  summary: string;
  priorities: { title: string; reason: string }[];
  issues: ReportIssue[];
  note: string;
  auditedAt: Date | null;
  siteDown: boolean;
  screenshots: { desktop?: string; mobile?: string };
  /** The business's own apps (linked from the website or confirmed by the developer's website) */
  apps?: ReportApp[];
}

export interface ReportApp {
  name: string;
  store: string;
  rating?: number;
  ratingCount?: number;
  lastUpdated?: Date;
  releasedAt?: Date;
  problems: { severity: 'critical' | 'warning' | 'info'; text: string }[];
  complaints: { topic: string; count: number; quote: string }[];
  reviewsRead: number;
  designIssues: { severity: 'critical' | 'warning' | 'info'; text: string }[];
  summary: string;
  /** What the app offers, from its store description */
  features?: { name: string; note?: string }[];
}

const safeColor = (c: string) => (/^#[0-9a-fA-F]{6}$/.test(c) ? c : '#f59e0b');

function scoreColor(n: number) {
  return n < 50 ? '#b91c1c' : n < 80 ? '#b45309' : '#15803d';
}

function evidenceText(v: unknown): string {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v).slice(0, 300);
  try {
    return JSON.stringify(v).slice(0, 300);
  } catch {
    return '';
  }
}

function appsSection(apps: ReportApp[]): string {
  if (!apps.length) return '';
  const findings = (list: ReportApp['problems']) =>
    list
      .map((p) => `<div class="issue"><div class="sev" style="color:${SEV_COLOR[p.severity]};border-color:${SEV_COLOR[p.severity]}">${SEV_LABEL[p.severity]}</div><div class="issue-main"><p style="margin:0">${esc(p.text)}</p></div></div>`)
      .join('');
  const block = (a: ReportApp) => {
    const facts = [
      esc(a.store),
      a.rating !== undefined ? `Rated ${a.rating.toFixed(1)} / 5${a.ratingCount ? ` (${a.ratingCount.toLocaleString('en-US')} ratings)` : ''}` : 'No ratings yet',
      a.releasedAt ? `First published ${a.releasedAt.toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })}` : '',
      a.lastUpdated ? `Last updated ${a.lastUpdated.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}` : '',
    ].filter(Boolean);
    return `<h3 style="margin-bottom:4px">${esc(a.name || 'Your app')}</h3><p style="margin-top:0;color:#52525b">${facts.join(' · ')}</p>
      ${a.summary ? `<div class="sum">${esc(a.summary)}</div>` : ''}
      ${a.features?.length ? `<h4>What the app offers today</h4><ul class="help">${a.features.map((f) => `<li><b>${esc(f.name)}</b>${f.note ? ` — ${esc(f.note)}` : ''}</li>`).join('')}</ul>` : ''}
      ${a.problems.length ? `<h4>From the store listing</h4>${findings(a.problems)}` : ''}
      ${a.complaints.length ? `<h4>What users complain about (${a.reviewsRead} recent reviews read)</h4><ul class="help">${a.complaints.map((c) => `<li><b>${esc(c.topic)}</b> (${c.count} ${c.count === 1 ? 'review' : 'reviews'}): “${esc(c.quote)}”</li>`).join('')}</ul>` : ''}
      ${a.designIssues.length ? `<h4>Design, from the store screenshots</h4>${findings(a.designIssues)}` : ''}`;
  };
  return `<div class="page" style="padding:0 40px"><h2>Your mobile app</h2>${apps.map(block).join('')}
    <p style="color:#71717a;font-size:10px;margin-top:12px">App findings come from the public App Store / Google Play listing and its recent user reviews.</p></div>`;
}

/** Pure: renders the report HTML. Only the data passed in is shown, nothing is invented. */
export function renderReportHtml(d: ReportData): string {
  const brand = safeColor(d.agency.brandColor);
  const issueBlock = (i: ReportIssue) => `
    <div class="issue">
      <div class="sev" style="color:${SEV_COLOR[i.severity]};border-color:${SEV_COLOR[i.severity]}">${SEV_LABEL[i.severity]}</div>
      <div class="issue-main">
        <h4>${esc(i.title)} <span class="cat">${esc(CAT_LABEL[i.category] ?? i.category)}</span></h4>
        ${i.text ? `<p>${esc(i.text)}</p>` : ''}
        ${i.impact && i.impact !== i.text ? `<p class="impact"><b>Why it matters:</b> ${esc(i.impact)}</p>` : ''}
        ${i.fixHint ? `<p class="fix"><b>How to fix:</b> ${esc(i.fixHint)}</p>` : ''}
        ${i.evidence ? `<p class="evidence"><b>What we measured:</b> ${esc(i.evidence)}</p>` : ''}
      </div>
    </div>`;

  const order = ['critical', 'warning', 'info'] as const;
  const grouped = order
    .map((sev) => ({ sev, list: d.issues.filter((i) => i.severity === sev) }))
    .filter((g) => g.list.length)
    .map((g) => `<h3 class="grp" style="color:${SEV_COLOR[g.sev]}">${SEV_LABEL[g.sev]} (${g.list.length})</h3>${g.list.map(issueBlock).join('')}`)
    .join('');

  const scoreBars = Object.entries(d.scores)
    .map(([k, v]) => `<div class="bar"><span>${esc(CAT_LABEL[k] ?? k)}</span><i><b style="width:${v}%;background:${scoreColor(v)}"></b></i><em>${v}</em></div>`)
    .join('');

  const shots =
    d.screenshots.desktop || d.screenshots.mobile
      ? `<div class="page" style="padding:0 40px"><h2>How the website looks today</h2><div class="shots">
          ${d.screenshots.desktop ? `<figure><img src="${d.screenshots.desktop}" alt="Desktop"/><figcaption>Desktop</figcaption></figure>` : ''}
          ${d.screenshots.mobile ? `<figure class="m"><img src="${d.screenshots.mobile}" alt="Mobile"/><figcaption>Mobile</figcaption></figure>` : ''}
        </div></div>`
      : '';

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
  *{box-sizing:border-box} body{font-family:Inter,Segoe UI,Arial,sans-serif;color:#18181b;margin:0;font-size:12px;line-height:1.5}
  .page{padding:0;page-break-after:always} .page:last-child{page-break-after:auto}
  .cover{background:${brand};color:#fff;padding:48px 40px;border-radius:0 0 16px 16px;margin-bottom:28px}
  .cover img.logo{max-height:48px;max-width:200px;background:#fff;border-radius:8px;padding:6px;margin-bottom:24px}
  .cover .agency{font-size:14px;opacity:.9;margin-bottom:24px}
  .cover h1{font-size:30px;margin:0 0 6px} .cover p{margin:2px 0;font-size:14px;opacity:.95}
  .score{display:flex;align-items:center;gap:24px;margin:8px 0 20px}
  .ring{width:110px;height:110px;border-radius:50%;border:10px solid;display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:700;flex:none}
  .bar{display:flex;align-items:center;gap:10px;margin:5px 0} .bar span{width:110px;color:#52525b} .bar i{flex:1;height:8px;background:#e4e4e7;border-radius:4px;overflow:hidden} .bar b{display:block;height:100%} .bar em{width:26px;text-align:right;font-style:normal;font-weight:600}
  h2{font-size:18px;margin:22px 0 8px;color:${brand}} h3.grp{font-size:14px;margin:18px 0 6px} h4{margin:0 0 4px;font-size:13px}
  .cat{font-weight:400;color:#71717a;font-size:11px;margin-left:6px}
  .sum{background:#f4f4f5;border-radius:10px;padding:14px 16px;font-size:13px} ol.pri{padding-left:18px} ol.pri li{margin:6px 0}
  .issue{display:flex;gap:12px;border:1px solid #e4e4e7;border-radius:10px;padding:10px 12px;margin:8px 0;page-break-inside:avoid}
  .sev{flex:none;height:fit-content;font-size:10px;font-weight:700;border:1px solid;border-radius:999px;padding:2px 8px;text-transform:uppercase}
  .issue p{margin:3px 0} .impact{color:#3f3f46} .fix{color:#14532d} .evidence{color:#71717a;font-size:11px;word-break:break-word}
  .note{border-left:4px solid ${brand};padding:8px 14px;background:#fafafa;margin:14px 0;font-size:13px}
  .shots{display:flex;gap:18px;align-items:flex-start} figure{margin:0} figure img{width:100%;border:1px solid #e4e4e7;border-radius:8px} figure.m{width:30%;flex:none} figure:not(.m){flex:1} figcaption{text-align:center;color:#71717a;margin-top:4px}
  .help li{margin:4px 0} .contact{margin-top:18px;padding:14px 16px;border:2px solid ${brand};border-radius:10px;font-size:13px}
  .down{background:#fef2f2;border:1px solid #fecaca;color:#7f1d1d;padding:12px 14px;border-radius:10px;margin:10px 0}
  </style></head><body>
  <div class="page">
    <div class="cover">
      ${d.agency.logoUrl ? `<img class="logo" src="${esc(d.agency.logoUrl)}" alt=""/>` : ''}
      <div class="agency">${esc(d.agency.name)}</div>
      <h1>Website health report</h1>
      <p><b>${esc(d.business.name)}</b></p>
      <p>${esc(d.business.website)}</p>
      <p>${d.auditedAt ? `Audited on ${esc(d.auditedAt.toISOString().slice(0, 10))}` : ''}</p>
    </div>
    <div style="padding:0 40px">
      ${d.siteDown ? `<div class="down"><b>The website could not be opened.</b> Visitors and search engines cannot reach it right now.</div>` : ''}
      <div class="score">
        ${d.healthScore === null ? '' : `<div class="ring" style="color:${scoreColor(d.healthScore)};border-color:${scoreColor(d.healthScore)}">${d.healthScore}</div>`}
        <div style="flex:1"><h2 style="margin-top:0">Health score${d.healthScore === null ? ' not available' : ' out of 100'}</h2>${scoreBars}</div>
      </div>
      ${d.summary ? `<h2>Summary</h2><div class="sum">${esc(d.summary)}</div>` : ''}
      ${d.priorities.length ? `<h2>Top ${d.priorities.length} priorities</h2><ol class="pri">${d.priorities.map((p) => `<li><b>${esc(p.title)}</b>${p.reason ? ` — ${esc(p.reason)}` : ''}</li>`).join('')}</ol>` : ''}
      ${d.note ? `<div class="note">${esc(d.note)}</div>` : ''}
    </div>
  </div>
  ${shots}
  <div class="page" style="padding:0 40px"><h2>Issues found (${d.issues.length})</h2>${grouped || '<p>No problems were found.</p>'}</div>
  ${appsSection(d.apps ?? [])}
  <div class="page" style="padding:0 40px"><h2>How ${esc(d.agency.name)} can help</h2>
    ${d.agency.services.length ? `<ul class="help">${d.agency.services.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : '<p>We can fix the problems in this report and keep your website fast, secure and easy to find.</p>'}
    <div class="contact"><b>${esc(d.agency.name)}</b><br/>
      ${d.agency.email ? `Email: ${esc(d.agency.email)}<br/>` : ''}${d.agency.phone ? `Phone: ${esc(d.agency.phone)}<br/>` : ''}${d.agency.website ? `Website: ${esc(d.agency.website)}<br/>` : ''}${d.agency.address ? esc(d.agency.address) : ''}
    </div>
    <p style="color:#71717a;font-size:10px;margin-top:20px">Every finding in this report was measured by automated checks on the website at the date shown above.</p>
  </div>
  </body></html>`;
}

async function dataUri(relative: string): Promise<string | undefined> {
  try {
    const buf = await fs.readFile(resolveStoragePath(relative));
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch {
    return undefined;
  }
}

export interface ReportOptions {
  /** Issue ids to include. Default: all visible (not hidden) issues */
  issueIds?: string[];
  note?: string;
}

/** Builds the report data from the database. Only real issues of the lead's latest finished audit. */
export async function buildReportData(userId: Types.ObjectId, leadId: Types.ObjectId, opts: ReportOptions = {}) {
  const lead = await Lead.findOne({ _id: leadId, userId }).lean();
  if (!lead) throw AppError.notFound('Lead not found.');
  const audit = await Audit.findOne({ userId, leadId, status: 'done' }).sort({ finishedAt: -1 }).lean();
  if (!audit) throw AppError.conflict('Run an audit first. A report is built from audit results.');
  const settings = await Settings.findOne({ userId }).lean();
  const all = await Issue.find({ userId, auditId: audit._id }).lean();
  const wanted = opts.issueIds ? new Set(opts.issueIds) : null;
  const chosen = all.filter((i) => (wanted ? wanted.has(String(i._id)) : !i.hidden));
  const order = { critical: 0, warning: 1, info: 2 } as const;
  chosen.sort((a, b) => order[a.severity] - order[b.severity]);

  const shots = await Screenshot.find({ userId, auditId: audit._id }).lean();
  const desktop = shots.find((s) => s.type === 'desktop');
  const mobile = shots.find((s) => s.type === 'mobile');

  const byId = new Map(all.map((i) => [String(i._id), i]));
  const priorities = (audit.ai?.priorities ?? [])
    .filter((p) => p.issueId && byId.has(String(p.issueId)) && chosen.some((c) => String(c._id) === String(p.issueId)))
    .map((p) => ({ title: byId.get(String(p.issueId))!.title, reason: p.reason ?? '' }));
  const fallback = priorities.length ? priorities : chosen.slice(0, 3).map((i) => ({ title: i.title, reason: i.impact ?? '' }));

  const data: ReportData = {
    agency: {
      name: settings?.agencyName || 'Our agency',
      logoUrl: settings?.logoUrl ?? '',
      brandColor: brandColorOf(settings?.brandColor),
      website: settings?.website ?? '',
      address: settings?.address ?? '',
      email: settings?.contactEmail ?? '',
      phone: settings?.contactPhone ?? '',
      services: (settings?.services ?? '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 12),
    },
    business: { name: lead.businessName, website: lead.websiteUrl },
    healthScore: audit.healthScore ?? null,
    scores: Object.fromEntries(Object.entries((audit.scores ?? {}) as Record<string, number>).filter(([, v]) => typeof v === 'number')),
    summary: audit.ai?.status === 'done' || audit.ai?.status === 'skipped' ? audit.ai?.summary ?? '' : '',
    priorities: fallback,
    issues: chosen.map((i) => ({
      id: String(i._id),
      category: i.category,
      severity: i.severity,
      title: i.title,
      text: i.editedText || i.explanation || '',
      impact: i.impact ?? '',
      fixHint: i.fixHint ?? '',
      evidence: evidenceText(i.evidence?.value),
    })),
    note: (opts.note ?? '').slice(0, 1000),
    auditedAt: audit.finishedAt ?? null,
    siteDown: !!audit.siteDown,
    screenshots: { desktop: desktop ? await dataUri(desktop.file) : undefined, mobile: mobile ? await dataUri(mobile.file) : undefined },
    apps: (lead.apps ?? [])
      .filter((a) => a.match !== 'possible' && (a.problems.length || a.complaints?.length || a.designIssues?.length || a.features?.length))
      .map((a) => ({
        name: a.name,
        store: a.store === 'apple' ? 'App Store' : 'Google Play',
        rating: a.rating ?? undefined,
        ratingCount: a.ratingCount ?? undefined,
        lastUpdated: a.lastUpdated ?? undefined,
        releasedAt: a.releasedAt ?? undefined,
        problems: a.problems.map((p) => ({ severity: p.severity, text: p.text })),
        complaints: (a.complaints ?? []).map((c) => ({ topic: c.topic, count: c.count, quote: c.quote })),
        reviewsRead: a.reviewsRead ?? 0,
        designIssues: (a.designIssues ?? []).map((p) => ({ severity: p.severity, text: p.text })),
        summary: a.feedbackSummary ?? '',
        features: (a.features ?? []).map((f) => ({ name: f.name, note: f.note ?? undefined })),
      })),
  };
  return { data, lead, audit };
}

export async function renderPdf(html: string): Promise<Buffer> {
  const browser = await getBrowser();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    // The report is self-contained (screenshots are embedded); block any other network access.
    await page.route('**/*', (route) => (/^(data:|about:)/.test(route.request().url()) || route.request().resourceType() === 'document' ? route.continue() : route.abort()));
    await page.setContent(html, { waitUntil: 'load' });
    const pdf = await page.pdf({ format: 'A4', printBackground: true, margin: { top: '0', bottom: '16mm', left: '0', right: '0' } });
    return Buffer.from(pdf);
  } finally {
    await context.close().catch(() => undefined);
  }
}

export async function generateReport(userId: Types.ObjectId, leadId: Types.ObjectId, opts: ReportOptions = {}) {
  const { data, lead, audit } = await buildReportData(userId, leadId, opts);
  const pdf = await renderPdf(renderReportHtml(data));
  const slug = lead.domain.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const doc = await Report.create({
    userId,
    leadId,
    auditId: audit._id,
    file: 'pending',
    fileName: `website-report-${slug}.pdf`,
    sizeBytes: pdf.length,
    issueIds: data.issues.map((i) => i.id),
    issueCount: data.issues.length,
    healthScore: data.healthScore ?? undefined,
    note: data.note,
  });
  const file = `reports/${doc._id}.pdf`;
  await writeStorageFile(file, pdf);
  doc.file = file;
  await doc.save();
  await logActivity(userId, leadId, 'report_generated', { reportId: String(doc._id), issues: data.issues.length });
  return doc;
}

export async function removeReportFile(file: string): Promise<void> {
  await fs.rm(resolveStoragePath(file), { force: true });
}
