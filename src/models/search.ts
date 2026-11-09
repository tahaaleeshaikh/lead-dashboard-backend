import { Schema, model, type InferSchemaType } from 'mongoose';

const candidateSchema = new Schema(
  {
    placeId: { type: String, required: true },
    businessName: { type: String, required: true },
    /** Empty when the business has no website (only possible when mustHaveWebsite is off) */
    websiteUrl: { type: String, default: '' },
    domain: { type: String, default: '' },
    phone: { type: String, default: '' },
    address: { type: String, default: '' },
    rating: { type: Number },
    ratingCount: { type: Number },
    /** Set when this business is already saved as a lead */
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead' },
    leadStatus: { type: String },
  },
  { _id: false },
);

const searchSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    country: { type: String, required: true },
    city: { type: String, required: true },
    niche: { type: String, required: true },
    count: { type: Number, required: true },
    filters: {
      mustHaveWebsite: { type: Boolean, default: true },
      minRating: { type: Number },
      maxRating: { type: Number },
      excludeContacted: { type: Boolean, default: false },
      excludeDuplicates: { type: Boolean, default: true },
    },
    results: { type: [candidateSchema], default: [] },
    resultsCount: { type: Number, default: 0 },
    costEstimate: { type: Number, default: 0 },
    /** Estimated cost actually spent (0 when fully served from cache) */
    cost: { type: Number, default: 0 },
    apiRequests: { type: Number, default: 0 },
    fromCache: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
searchSchema.index({ userId: 1, createdAt: -1 });

export type SearchDoc = InferSchemaType<typeof searchSchema>;
export const Search = model('Search', searchSchema);

/** Raw Google Places results, cached per query for 30 days (TTL index on expiresAt). */
const placesCacheSchema = new Schema({
  key: { type: String, required: true, unique: true },
  places: { type: [Schema.Types.Mixed], default: [] },
  nextPageToken: { type: String },
  pages: { type: Number, default: 0 },
  exhausted: { type: Boolean, default: false },
  expiresAt: { type: Date, required: true },
});
placesCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const PlacesCache = model('PlacesCache', placesCacheSchema);
