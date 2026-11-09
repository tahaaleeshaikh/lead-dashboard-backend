/**
 * Local MongoDB for development when you do not want to use Atlas: no Docker, no installer.
 * Data is kept in backend/.mongo-data between runs.
 *
 *   npm run dev:db
 *   (then in .env: MONGODB_URI=mongodb://127.0.0.1:27017/leadscope)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';

const dbPath = path.resolve(process.cwd(), '.mongo-data');
await fs.mkdir(dbPath, { recursive: true });

const mongod = await MongoMemoryServer.create({
  instance: { port: 27017, dbPath, storageEngine: 'wiredTiger' },
});
console.log(`Local MongoDB running: ${mongod.getUri('leadscope')}`);
console.log('Keep this window open while you work. Press Ctrl+C to stop.');

const stop = async () => {
  await mongod.stop({ doCleanup: false });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => undefined, 1 << 30);
