import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRuntime } from './runtime.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { app, db, logger } = await createRuntime({ staticDir: join(root, 'dist'), runMigrations: true });

const port = Number(process.env.PORT ?? 3001);
const server = app.listen(port, () => logger.info({ message: 'listening', port, database: db.kind }));

function shutdown(signal) {
  logger.info({ message: 'shutting down', signal });
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
