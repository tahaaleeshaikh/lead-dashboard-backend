import fs from 'node:fs/promises';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { resetEnvCache, env } from '../../src/config/env.js';
import { connectDb, disconnectDb } from '../../src/db.js';

export interface TestDb {
  uri: string;
  stop(): Promise<void>;
}

/** Starts an in-memory MongoDB and connects mongoose to it (indexes included). */
export async function startTestDb(): Promise<TestDb> {
  // Each test file gets its own storage folder: files run in parallel and must not delete each other's files
  process.env.STORAGE_DIR = `storage/test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  resetEnvCache();
  const mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri('leadscope-test');
  process.env.MONGODB_URI = uri;
  resetEnvCache();
  await connectDb(uri);
  return {
    uri,
    async stop() {
      await disconnectDb();
      await mongod.stop();
      await fs.rm(env().STORAGE_PATH, { recursive: true, force: true });
    },
  };
}
