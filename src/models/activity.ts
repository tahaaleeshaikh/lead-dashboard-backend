import { Schema, model } from 'mongoose';

const activitySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    type: { type: String, required: true },
    data: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
activitySchema.index({ leadId: 1, createdAt: -1 });

export const Activity = model('Activity', activitySchema);

const apiUsageSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    service: { type: String, enum: ['places', 'pagespeed', 'anthropic', 'openai', 'email'], required: true },
    units: { type: Number, default: 1 },
    /** Estimated cost in USD */
    cost: { type: Number, default: 0 },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead' },
    note: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
apiUsageSchema.index({ userId: 1, createdAt: -1 });

export const ApiUsage = model('ApiUsage', apiUsageSchema);
