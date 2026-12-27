import { createApp } from '../dist/server/app.js';
import { pool } from '../dist/server/db/pool.js';
import { migrate } from '../dist/server/db/schema.js';
import { seed } from '../dist/server/db/seed.js';
import { InMemoryEventBus } from '../dist/server/pubsub.js';

const bus = new InMemoryEventBus();
const app = createApp({ db: pool, bus });

let initPromise;
function ensureInit() {
  if (!initPromise) {
    initPromise = (async () => {
      // Fast check: if core tables already exist, skip DDL on cold start
      const check = await pool.query(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'matches'",
      );
      if (check.rowCount === 0) {
        await migrate(pool);
        await seed(pool);
      }
    })().catch((err) => {
      initPromise = undefined;
      throw err;
    });
  }
  return initPromise;
}

export default async function handler(req, res) {
  try {
    if (!process.env.DATABASE_URL) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'DATABASE_URL is not configured' }));
      return;
    }
    await ensureInit();
    return app(req, res);
  } catch (err) {
    console.error('Vercel API handler error:', err);
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'UNKNOWN';
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Server initialization failed', code }));
  }
}
