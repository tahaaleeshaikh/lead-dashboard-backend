import mongoose from 'mongoose';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { Activity, ApiUsage } from './models/activity.js';
import { Audit, Issue, Screenshot } from './models/audit.js';
import { Email, Unsubscribe } from './models/email.js';
import { Lead } from './models/lead.js';
import { Report } from './models/report.js';
import { PlacesCache, Search } from './models/search.js';
import { Settings } from './models/settings.js';
import { User } from './models/user.js';

mongoose.set('strictQuery', true);

export async function connectDb(uri = env().MONGODB_URI): Promise<typeof mongoose> {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15_000 });
  // Create every index declared in the models (unique leads, TTL cache, ...).
  await Promise.all(
    [User, Settings, Search, PlacesCache, Lead, Audit, Issue, Screenshot, Activity, ApiUsage, Report, Email, Unsubscribe].map((m) => m.syncIndexes()),
  );
  logger.info('MongoDB connected, indexes synced');
  return mongoose;
}

export async function disconnectDb(): Promise<void> {
  await mongoose.disconnect();
}
