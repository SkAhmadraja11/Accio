import http from 'node:http';
import { config } from './config.js';
import { migrate } from './db/schema.js';
import { seed } from './db/seed.js';
import { closePool } from './db/pool.js';
import { createApp } from './app.js';

async function main(): Promise<void> {
  await migrate();
  await seed();

  const app = createApp();
  const server = http.createServer(app);

  server.listen(config.port, () => {
    console.log(`Krikbuzz Live listening on http://localhost:${config.port}`);
  });

  const shutdown = async () => {
    server.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
