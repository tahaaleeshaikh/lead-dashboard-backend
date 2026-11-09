import { createApp } from './app.js';
import { closeBrowser } from './audit/checks/browser.js';
import { env } from './config/env.js';
import { connectDb, disconnectDb } from './db.js';
import { logger } from './lib/logger.js';
import { startQueue, stopQueue } from './jobs/queue.js';

async function main() {
  const config = env(); // fails fast with a readable message when .env is incomplete
  await connectDb();
  await startQueue();

  const app = createApp();
  const server = app.listen(config.PORT, () => logger.info(`LeadScope API listening on http://localhost:${config.PORT}`));

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'Shutting down');
    server.close();
    await stopQueue().catch(() => undefined);
    await closeBrowser();
    await disconnectDb().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

process.on('unhandledRejection', (err) => logger.error({ err }, 'Unhandled promise rejection'));

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
