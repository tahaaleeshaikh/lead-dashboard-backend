import { Schema, model, type InferSchemaType } from 'mongoose';

export const LEAD_STATUSES = ['new', 'audited', 'emailed', 'opened', 'replied', 'meeting', 'won', 'lost'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

const leadSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    searchId: { type: Schema.Types.ObjectId, ref: 'Search' },
    placeId: { type: String },
    businessName: { type: String, required: true, trim: true },
    domain: { type: String, required: true },
    websiteUrl: { type: String, required: true },
    email: { type: String, default: '' },
    emailSource: { type: String, enum: ['', 'found', 'guessed', 'verified', 'manual'], default: '' },
    /** Addresses found on the website (found), found and the domain can receive mail (verified), or pattern guesses (guessed) */
    emailCandidates: {
      type: [
        new Schema(
          {
            email: { type: String, required: true },
            source: { type: String, default: '' },
            kind: { type: String, enum: ['found', 'verified', 'guessed'], required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    phone: { type: String, default: '' },
    whatsappUrl: { type: String, default: '' },
    address: { type: String, default: '' },
    country: { type: String, default: '' },
    city: { type: String, default: '' },
    niche: { type: String, default: '' },
    rating: { type: Number },
    ratingCount: { type: Number },
    status: { type: String, enum: LEAD_STATUSES, default: 'new' },
    tags: { type: [String], default: [] },
    notes: { type: String, default: '' },
    dealValue: { type: Number, default: 0, min: 0 },
    healthScore: { type: Number, min: 0, max: 100 },
    leadScore: { type: Number, min: 0, max: 100 },
    leadScoreReason: { type: String, default: '' },
    issueCount: { type: Number, default: 0 },
    /** True when the last audit found the website unreachable (itself a lead) */
    siteDown: { type: Boolean, default: false },
    lastAuditId: { type: Schema.Types.ObjectId, ref: 'Audit' },
    lastAuditAt: { type: Date },
    lastActivityAt: { type: Date, default: () => new Date() },
  },
  { timestamps: true },
);

// Stop duplicates. partialFilterExpression lets manually-added leads omit placeId.
leadSchema.index({ userId: 1, domain: 1 }, { unique: true });
leadSchema.index({ userId: 1, placeId: 1 }, { unique: true, partialFilterExpression: { placeId: { $type: 'string' } } });
leadSchema.index({ userId: 1, status: 1 });
leadSchema.index({ userId: 1, createdAt: -1 });

export type LeadDoc = InferSchemaType<typeof leadSchema>;
export const Lead = model('Lead', leadSchema);
