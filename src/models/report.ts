import { Schema, model, type InferSchemaType } from 'mongoose';

const reportSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true, index: true },
    auditId: { type: Schema.Types.ObjectId, ref: 'Audit', required: true },
    /** PDF path relative to STORAGE_DIR. Served only through the authenticated API. */
    file: { type: String, required: true },
    fileName: { type: String, required: true },
    sizeBytes: { type: Number, default: 0 },
    issueIds: { type: [Schema.Types.ObjectId], default: [] },
    issueCount: { type: Number, default: 0 },
    healthScore: { type: Number },
    note: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
reportSchema.index({ userId: 1, createdAt: -1 });

export type ReportDoc = InferSchemaType<typeof reportSchema>;
export const Report = model('Report', reportSchema);
