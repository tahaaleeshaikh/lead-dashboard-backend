import { Schema, model, type InferSchemaType } from 'mongoose';

export const EMAIL_STATUSES = ['draft', 'approved', 'sending', 'sent', 'failed'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];
export const TONES = ['friendly', 'professional', 'short'] as const;
export const LANGUAGES = ['english', 'urdu', 'roman_urdu'] as const;

const emailSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    auditId: { type: Schema.Types.ObjectId, ref: 'Audit' },
    reportId: { type: Schema.Types.ObjectId, ref: 'Report' },
    to: { type: String, default: '' },
    subject: { type: String, default: '' },
    /** Plain text. The footer (address and unsubscribe link) is added when sending. */
    body: { type: String, default: '' },
    tone: { type: String, enum: TONES, default: 'friendly' },
    language: { type: String, enum: LANGUAGES, default: 'english' },
    status: { type: String, enum: EMAIL_STATUSES, default: 'draft' },
    approvedAt: { type: Date },
    sentAt: { type: Date },
    messageId: { type: String },
    error: { type: String },
    model: { type: String },
  },
  { timestamps: true },
);
emailSchema.index({ userId: 1, status: 1, sentAt: -1 });

export type EmailDoc = InferSchemaType<typeof emailSchema>;
export const Email = model('Email', emailSchema);

/** Addresses that must never be emailed again (unique by address, as required). */
const unsubscribeSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
export const Unsubscribe = model('Unsubscribe', unsubscribeSchema);
