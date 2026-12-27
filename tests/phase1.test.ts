import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { hashPassword, verifyPassword, signToken, verifyToken } from '../src/auth.js';
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { createApp } from '../src/app.js';

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/krikbuzz';
const TEST_SECRET = 'test-secret-for-phase-1-at-least-32-chars';
const ADMIN_EMAIL = 'admin-test@krikbuzz.local';
const ADMIN_PASSWORD = 'AdminPassword123!';

describe('auth crypto helpers', () => {
  it('hashes and verifies passwords with scrypt', () => {
    const hash = hashPassword('hunter2');
    expect(hash).not.toContain('hunter2');
    expect(hash.split(':')).toHaveLength(2);
    expect(verifyPassword('hunter2', hash)).toBe(true);
    expect(verifyPassword('wrong', hash)).toBe(false);
  });

  it('signs and verifies bearer tokens and rejects tampering', () => {
    const user = { id: 'u1', email: 'a@b.com', name: 'A', role: 'fan' as const };
    const token = signToken(user, TEST_SECRET, 60);
    expect(verifyToken(token, TEST_SECRET)).toEqual(user);
    expect(verifyToken(token + 'x', TEST_SECRET)).toBeNull();
    expect(verifyToken(token, 'other-secret')).toBeNull();
  });

  it('rejects expired tokens', () => {
    const user = { id: 'u1', email: 'a@b.com', name: 'A', role: 'fan' as const };
    const token = signToken(user, TEST_SECRET, -10);
    expect(verifyToken(token, TEST_SECRET)).toBeNull();
  });
});

describe('Phase 1 API integration', () => {
  let db: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let fanToken = '';
  let adminToken = '';
  const fanEmail = `fan-${randomUUID()}@krikbuzz.local`;
  const testMatchId = `test-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    db = createPool(TEST_DB_URL);
    await migrate(db);
    await seed(db, {
      port: 0,
      databaseUrl: TEST_DB_URL,
      jwtSecret: TEST_SECRET,
      adminEmail: ADMIN_EMAIL,
      adminPassword: ADMIN_PASSWORD,
      adminName: 'Test Admin',
      llmProvider: 'gemini',
      geminiApiKey: '',
      groqApiKey: '',
      llmTimeoutMs: 5000,
      nodeEnv: 'test',
    });
    app = createApp({ db, jwtSecret: TEST_SECRET });

    await db.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, current_cycle, overs_per_innings)
       VALUES ($1, 'Test Match', 'T1', 'T2', 'live', 'cycle-1', 2)`,
      [testMatchId],
    );
  });

  afterAll(async () => {
    try {
      await db.query('DELETE FROM matches WHERE id = $1', [testMatchId]);
      await db.query('DELETE FROM users WHERE email = $1', [fanEmail]);
    } catch {
      // ignore teardown errors if beforeAll failed (e.g. DB auth/connection)
    } finally {
      await db.end();
    }
  });

  it('GET /api/health returns ok', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('POST /api/auth/signup always creates fan and hashes password', async () => {
    const res = await request(app)
      .post('/api/auth/signup')
      .send({ email: fanEmail, password: 'Password123!', name: 'Test Fan', role: 'admin' });
    expect(res.status).toBe(201);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.role).toBe('fan');
    expect(res.body.user.email).toBe(fanEmail);
    fanToken = res.body.token;

    const dbRow = await db.query<{ password_hash: string; role: string }>(
      'SELECT password_hash, role FROM users WHERE email = $1',
      [fanEmail],
    );
    expect(dbRow.rows[0].role).toBe('fan');
    expect(dbRow.rows[0].password_hash).not.toBe('Password123!');

    const dup = await request(app)
      .post('/api/auth/signup')
      .send({ email: fanEmail, password: 'Password123!', name: 'Dup Fan' });
    expect(dup.status).toBe(409);
  });

  it('POST /api/auth/login authenticates fan and seeded admin, rejects bad password', async () => {
    const bad = await request(app)
      .post('/api/auth/login')
      .send({ email: fanEmail, password: 'wrong' });
    expect(bad.status).toBe(401);

    const adminRes = await request(app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.user.role).toBe('admin');
    adminToken = adminRes.body.token;
  });

  it('GET /api/matches includes demo match', async () => {
    const res = await request(app).get('/api/matches');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.matches)).toBe(true);
    expect(res.body.matches.some((m: { id: string }) => m.id === 'demo')).toBe(true);
  });

  it('GET /api/matches/:id/balls?since=<seq> returns ascending balls strictly after since', async () => {
    const inserted = await db.query<{ seq: string }>(
      `INSERT INTO balls (match_id, cycle_id, innings, over_num, ball_in_over, legal, runs, extras, wicket, batter, bowler)
       VALUES
         ($1, 'cycle-1', 1, 1, 1, true, 1, 0, false, 'Kohli', 'Starc'),
         ($1, 'cycle-1', 1, 1, 2, true, 4, 0, false, 'Kohli', 'Starc'),
         ($1, 'cycle-1', 1, 1, 3, true, 0, 0, true, 'Kohli', 'Starc')
       RETURNING seq`,
      [testMatchId],
    );
    const seqs = inserted.rows.map((r) => Number(r.seq));

    const allRes = await request(app).get(`/api/matches/${testMatchId}/balls?since=0`);
    expect(allRes.status).toBe(200);
    expect(allRes.body.balls).toHaveLength(3);
    expect(allRes.body.balls.map((b: { seq: number }) => b.seq)).toEqual(seqs);

    const afterFirst = await request(app).get(`/api/matches/${testMatchId}/balls?since=${seqs[0]}`);
    expect(afterFirst.status).toBe(200);
    expect(afterFirst.body.balls.map((b: { seq: number }) => b.seq)).toEqual([seqs[1], seqs[2]]);

    const badSince = await request(app).get(`/api/matches/${testMatchId}/balls?since=-1`);
    expect(badSince.status).toBe(400);

    const missing = await request(app).get('/api/matches/does-not-exist/balls?since=0');
    expect(missing.status).toBe(404);
  });

  it('POST /api/matches/:id/simulate enforces admin role', async () => {
    const unauth = await request(app).post(`/api/matches/${testMatchId}/simulate`);
    expect(unauth.status).toBe(401);

    const fanRes = await request(app)
      .post(`/api/matches/${testMatchId}/simulate`)
      .set('Authorization', `Bearer ${fanToken}`);
    expect(fanRes.status).toBe(403);

    const adminRes = await request(app)
      .post(`/api/matches/${testMatchId}/simulate`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body).toEqual({ status: 'ok', matchId: testMatchId });
  });
});
