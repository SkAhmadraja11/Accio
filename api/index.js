import { migrate } from '../dist/server/db/schema.js';
import { seed } from '../dist/server/db/seed.js';
import { pool } from '../dist/server/db/pool.js';
import { createApp } from '../dist/server/app.js';
import { InMemoryEventBus } from '../dist/server/pubsub.js';

const bus = new InMemoryEventBus();
const app = createApp({ db: pool, bus });

let initPromise;
function ensureInit() {
  if (!initPromise) {
    initPromise = (async () => {
      await migrate(pool);
      await seed(pool);
    })().catch((err) => {
      initPromise = undefined;
      throw err;
    });
  }
  return initPromise;
}

export default async function handler(req, res) {
  try {
    await ensureInit();
    return app(req, res);
  } catch (err) {
    console.error('Vercel API handler error:', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Database connection or initialization failed' }));
  }
}
