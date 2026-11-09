import { Schema, model, type InferSchemaType } from 'mongoose';

export const AUDIT_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;
export type AuditStatus = (typeof AUDIT_STATUSES)[number];

export const ISSUE_CATEGORIES = [
  'availability',
  'performance',
  'mobile',
  'functionality',
  'seo',
  'accessibility',
  'security',
  'branding',
  'email_dns',
  'technology',
] as const;
export type IssueCategory = (typeof ISSUE_CATEGORIES)[number];
export const SEVERITIES = ['critical', 'warning', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

const checkSchema = new Schema(
  {
    checkId: { type: String, required: true },
    category: { type: String, required: true },
    /** passed | failed | skipped. Skipped checks are NEVER reported as problems. */
    status: { type: String, enum: ['passed', 'failed', 'skipped'], required: true },
    reason: { type: String },
  },
  { _id: false },
);

const auditSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    status: { type: String, enum: AUDIT_STATUSES, default: 'queued', index: true },
    step: { type: String, default: 'queued' },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    attempts: { type: Number, default: 0 },
    startedAt: { type: Date },
    finishedAt: { type: Date },
    siteDown: { type: Boolean, default: false },
    healthScore: { type: Number },
    /** Category scores 0-100, only for categories where at least one check ran */
    scores: { type: Schema.Types.Mixed, default: {} },
    checks: { type: [checkSchema], default: [] },
    rawData: { type: Schema.Types.Mixed, default: {} },
    error: { type: String },
    /** AI layer: plain-language explanations and summary, written ONLY from this audit's issues */
    ai: {
      status: { type: String, enum: ['none', 'queued', 'running', 'done', 'failed', 'skipped'], default: 'none' },
      error: { type: String },
      attempts: { type: Number, default: 0 },
      model: { type: String },
      summary: { type: String, default: '' },
      priorities: {
        type: [new Schema({ issueId: { type: Schema.Types.ObjectId, ref: 'Issue' }, reason: { type: String, default: '' } }, { _id: false })],
        default: [],
      },
      generatedAt: { type: Date },
    },
  },
  { timestamps: true },
);
auditSchema.index({ userId: 1, createdAt: -1 });

export type AuditDoc = InferSchemaType<typeof auditSchema>;
export const Audit = model('Audit', auditSchema);

const issueSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    auditId: { type: Schema.Types.ObjectId, ref: 'Audit', required: true, index: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    checkId: { type: String, required: true },
    category: { type: String, enum: ISSUE_CATEGORIES, required: true },
    severity: { type: String, enum: SEVERITIES, required: true },
    title: { type: String, required: true },
    /** Plain-language text, filled by the AI layer in phase 2 (only from this issue's data) */
    explanation: { type: String, default: '' },
    impact: { type: String, default: '' },
    evidence: {
      url: { type: String },
      value: { type: Schema.Types.Mixed },
      screenshotId: { type: Schema.Types.ObjectId, ref: 'Screenshot' },
    },
    fixHint: { type: String, default: '' },
    hidden: { type: Boolean, default: false },
    editedText: { type: String, default: '' },
  },
  { timestamps: true },
);

export type IssueDoc = InferSchemaType<typeof issueSchema>;
export const Issue = model('Issue', issueSchema);

const screenshotSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    auditId: { type: Schema.Types.ObjectId, ref: 'Audit', required: true, index: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    type: { type: String, enum: ['desktop', 'mobile'], required: true },
    /** Path relative to STORAGE_DIR. Files are served only through the authenticated API. */
    file: { type: String, required: true },
    width: { type: Number },
    height: { type: Number },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const Screenshot = model('Screenshot', screenshotSchema);
