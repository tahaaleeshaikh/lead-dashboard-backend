import { Schema, model, type InferSchemaType } from 'mongoose';

export const KEY_NAMES = ['ai', 'places', 'pagespeed'] as const;
export type KeyName = (typeof KEY_NAMES)[number];

const settingsSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    agencyName: { type: String, default: '' },
    logoUrl: { type: String, default: '' },
    brandColor: { type: String, default: '#f59e0b' },
    signature: { type: String, default: '' },
    website: { type: String, default: '' },
    address: { type: String, default: '' },
    contactEmail: { type: String, default: '' },
    contactPhone: { type: String, default: '' },
    /** What the agency offers, one service per line (shown in reports) */
    services: { type: String, default: '' },
    dailyLimit: { type: Number, default: 20, min: 0 },
    autoApprove: { type: Boolean, default: false },
    /** Monthly budget in USD for paid API calls. 0 = no limit. */
    monthlyBudget: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);

export type SettingsDoc = InferSchemaType<typeof settingsSchema>;
export const Settings = model('Settings', settingsSchema);
