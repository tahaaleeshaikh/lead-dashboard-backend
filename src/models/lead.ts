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
            /** owner = contains the owner's name, generic = info@/sales@..., other = anything else */
            role: { type: String, enum: ['owner', 'generic', 'other'] },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    phone: { type: String, default: '' },
    /** Other phone numbers found on the website */
    phones: { type: [String], default: [] },
    whatsappUrl: { type: String, default: '' },
    /** Business profiles linked from the website */
    socials: {
      facebook: { type: String },
      instagram: { type: String },
      linkedin: { type: String },
      x: { type: String },
      tiktok: { type: String },
      youtube: { type: String },
    },
    /** Owner or founder named on the website (structured data or page text) */
    ownerName: { type: String, default: '' },
    ownerTitle: { type: String, default: '' },
    /** Apps linked from the website, with store data and the problems found */
    apps: {
      type: [
        new Schema(
          {
            store: { type: String, enum: ['apple', 'google'], required: true },
            appId: { type: String, required: true },
            url: { type: String, required: true },
            /** linked = the website links to it; confirmed = found by name and the developer is the business; possible = only the name matches */
            match: { type: String, enum: ['linked', 'confirmed', 'possible'], default: 'linked' },
            name: { type: String, default: '' },
            developer: { type: String },
            supportEmail: { type: String },
            rating: { type: Number },
            ratingCount: { type: Number },
            lastUpdated: { type: Date },
            version: { type: String },
            available: { type: Boolean, default: true },
            problems: {
              type: [new Schema({ severity: { type: String, enum: ['critical', 'warning', 'info'], required: true }, text: { type: String, required: true } }, { _id: false })],
              default: [],
            },
            reviewsRead: { type: Number },
            complaints: {
              type: [new Schema({ topic: { type: String, required: true }, count: { type: Number, required: true }, quote: { type: String, required: true } }, { _id: false })],
              default: undefined,
            },
            designIssues: {
              type: [new Schema({ severity: { type: String, enum: ['critical', 'warning', 'info'], required: true }, text: { type: String, required: true } }, { _id: false })],
              default: undefined,
            },
            feedbackSummary: { type: String },
            features: {
              type: [new Schema({ name: { type: String, required: true }, note: { type: String } }, { _id: false })],
              default: undefined,
            },
            whatsNew: { type: String },
            /** First published in the store */
            releasedAt: { type: Date },
            confirmedByUser: { type: Boolean },
            checkedAt: { type: Date },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    /** What kind of website: landing page, app landing page, full website or web app (from contact discovery) */
    siteType: { type: String, enum: ['', 'landing', 'app_landing', 'website', 'webapp'], default: '' },
    siteTypeReasons: { type: [String], default: [] },
    /** Different pages linked from the home page */
    sitePages: { type: Number },
    /** "store:appId" of apps the owner said are not this business's; never added again */
    rejectedApps: { type: [String], default: [] },
    /** Automatic contact discovery: '' = never run */
    contactsStatus: { type: String, enum: ['', 'running', 'done', 'failed'], default: '' },
    contactsCheckedAt: { type: Date },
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
leadSchema.index({ userId: 1, siteType: 1 });
leadSchema.index({ userId: 1, createdAt: -1 });

export type LeadDoc = InferSchemaType<typeof leadSchema>;
export const Lead = model('Lead', leadSchema);
