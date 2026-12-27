import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { sendWicketPush, type PushSender } from '../src/push.js';
import type { SimBallEvent } from '../src/simulator.js';

const DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/krikbuzz';
const SECRET = 'push-test-secret-minimum-32-chars!!!!!';

describe('Web push wicket alerts', () => {
  let db: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let token = '';
  let userId = '';
  const email = `push-${randomUUID().slice(0, 8)}@krikbuzz.local`;
  const testSeq = 900_000_000 + Math.floor(Math.random() * 1_000_000);
  const validEndpoint = `https://push.example/${randomUUID()}`;
  const expiredEndpoint = `https://push.example/expired-${randomUUID()}`;

  beforeAll(async () => {
    db = createPool(DB_URL);
    await migrate(db);
    app = createApp({ db, jwtSecret: SECRET });
    const signup = await request(app)
      .post('/api/auth/signup')
      .send({ email, password: 'Password123!', name: 'Push Fan' });
    token = signup.body.token;
    userId = signup.body.user.id;
  });

  afterAll(async () => {
    await db.query('DELETE FROM wicket_push_log WHERE seq = $1', [testSeq]);
    await db.query('DELETE FROM push_subscriptions WHERE endpoint = ANY($1)', [
      [validEndpoint, expiredEndpoint],
    ]);
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
    await db.end();
  });

  it('stores subscriptions via POST /api/push/subscribe (auth required)', async () => {
    const unauth = await request(app).post('/api/push/subscribe').send({});
    expect(unauth.status).toBe(401);

    const r1 = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ endpoint: validEndpoint, keys: { p256dh: 'key1', auth: 'auth1' } });
    expect(r1.status).toBe(201);

    const r2 = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ endpoint: expiredEndpoint, keys: { p256dh: 'key2', auth: 'auth2' } });
    expect(r2.status).toBe(201);
  });

  it('sends exactly one alert per wicket seq and deletes expired (410) subscriptions', async () => {
    const sentTo: string[] = [];
    const sender: PushSender = {
      async send(sub) {
        if (sub.endpoint === expiredEndpoint) {
          const err = new Error('Gone') as Error & { statusCode?: number };
          err.statusCode = 410;
          throw err;
        }
        sentTo.push(sub.endpoint);
      },
    };

    const wicketEvent: SimBallEvent = {
      seq: testSeq,
      matchId: 'demo',
      cycleId: 'c1',
      cycle: 1,
      innings: 1,
      over: 1,
      ball: 3,
      batter: 'V. Kohli',
      bowler: 'M. Starc',
      runs: 0,
      extraType: null,
      extraRuns: 0,
      wicket: true,
      wicketType: 'bowled',
      legal: true,
      score: { runs: 10, wickets: 1, overs: '0.3', runRate: 20 },
      createdAt: new Date().toISOString(),
    };

    const first = await sendWicketPush(db, wicketEvent, sender);
    expect(first.skipped).toBe(false);
    expect(first.sent).toBeGreaterThanOrEqual(1);
    expect(first.deleted).toBe(1);
    expect(sentTo).toContain(validEndpoint);

    // Expired subscription removed from DB
    const expCheck = await db.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1', [
      expiredEndpoint,
    ]);
    expect(expCheck.rowCount).toBe(0);

    // Second send for the SAME wicket seq must be skipped (exactly once)
    const countBefore = sentTo.length;
    const second = await sendWicketPush(db, wicketEvent, sender);
    expect(second.skipped).toBe(true);
    expect(sentTo.length).toBe(countBefore);
  });

  it('registers push and notificationclick handlers in service worker', () => {
    const sw = fs.readFileSync(path.resolve(process.cwd(), 'web/public/sw.js'), 'utf8');
    expect(sw).toContain("addEventListener('push'");
    expect(sw).toContain("addEventListener('notificationclick'");
    expect(sw).toContain('showNotification');
  });
});
