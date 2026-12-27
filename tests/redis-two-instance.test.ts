import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { WebSocket } from 'ws';
import { createClient } from 'redis';
import type pg from 'pg';
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { RedisEventBus, type EventBus, type RedisClientLike } from '../src/pubsub.js';
import { MatchSimulator } from '../src/simulator.js';
import { attachWebSocketServer } from '../src/ws.js';

const DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/krikbuzz';
const SECRET = 'two-instance-test-secret-32-chars!!!!';

function makeInProcessRedisBroker() {
  const channels = new Map<string, Set<(msg: string, ch: string) => void>>();
  return (): RedisClientLike => ({
    async publish(ch, msg) {
      for (const fn of channels.get(ch) ?? []) fn(msg, ch);
    },
    async subscribe(ch, listener) {
      const set = channels.get(ch) ?? new Set();
      set.add(listener);
      channels.set(ch, set);
    },
    async unsubscribe(ch) {
      channels.delete(ch);
    },
    async quit() {},
  });
}

describe('Two app instances on different ports with one simulator over Redis pub/sub', () => {
  let db: pg.Pool;
  let busA: EventBus;
  let busB: EventBus;
  let serverA: http.Server;
  let serverB: http.Server;
  let wsA: ReturnType<typeof attachWebSocketServer>;
  let wsB: ReturnType<typeof attachWebSocketServer>;
  let portA: number;
  let portB: number;
  let sim: MatchSimulator;
  let appA: ReturnType<typeof createApp>;
  let fanToken = '';

  const matchId = `two-${randomUUID().slice(0, 8)}`;
  const email = `two-${randomUUID().slice(0, 8)}@krikbuzz.local`;

  beforeAll(async () => {
    db = createPool(DB_URL);
    await migrate(db);
    await db.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, current_cycle, cycle_num, overs_per_innings)
       VALUES ($1, 'Two Instance Match', 'IND', 'AUS', 'live', $2, 1, 2)`,
      [matchId, randomUUID()],
    );

    if (process.env.REDIS_URL) {
      const pubA = createClient({ url: process.env.REDIS_URL });
      const subA = pubA.duplicate();
      const pubB = createClient({ url: process.env.REDIS_URL });
      const subB = pubB.duplicate();
      await Promise.all([pubA.connect(), subA.connect(), pubB.connect(), subB.connect()]);
      busA = new RedisEventBus(pubA, subA);
      busB = new RedisEventBus(pubB, subB);
    } else {
      const createFake = makeInProcessRedisBroker();
      busA = new RedisEventBus(createFake(), createFake());
      busB = new RedisEventBus(createFake(), createFake());
    }

    // ONLY ONE simulator runs (on instance A)
    sim = new MatchSimulator(db, busA, 2000, {}, () => 0.5);

    appA = createApp({ db, bus: busA, jwtSecret: SECRET });
    const appB = createApp({ db, bus: busB, jwtSecret: SECRET });
    serverA = http.createServer(appA);
    serverB = http.createServer(appB);
    wsA = attachWebSocketServer(serverA, db, busA);
    wsB = attachWebSocketServer(serverB, db, busB);

    await new Promise<void>((r) => serverA.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => serverB.listen(0, '127.0.0.1', r));
    portA = (serverA.address() as { port: number }).port;
    portB = (serverB.address() as { port: number }).port;

    const signup = await request(appA)
      .post('/api/auth/signup')
      .send({ email, password: 'Password123!', name: 'Cross Fan' });
    fanToken = signup.body.token;
  });

  afterAll(async () => {
    sim.stopAll();
    await Promise.all([wsA.close(), wsB.close()]);
    await Promise.all([busA.close(), busB.close()]);
    serverA.close();
    serverB.close();
    await db.query('DELETE FROM matches WHERE id = $1', [matchId]);
    await db.query('DELETE FROM users WHERE email = $1', [email]);
    await db.end();
  });

  it('delivers every ball and chat message in exact order to WS clients on both ports', async () => {
    expect(portA).not.toBe(portB);

    const ballsA: number[] = [];
    const ballsB: number[] = [];
    const chatsA: string[] = [];
    const chatsB: string[] = [];

    const openClient = (port: number, balls: number[], chats: string[]) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=0`);
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
        ws.on('message', (data) => {
          const msg = JSON.parse(String(data)) as { type: string; seq?: number; text?: string };
          if (msg.type === 'ball' && typeof msg.seq === 'number') balls.push(msg.seq);
          if (msg.type === 'chat' && typeof msg.text === 'string') chats.push(msg.text);
        });
      });

    const clientA = await openClient(portA, ballsA, chatsA);
    const clientB = await openClient(portB, ballsB, chatsB);

    await new Promise((r) => setTimeout(r, 250));

    // Emit 3 balls from the single simulator on instance A
    const expectedSeqs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const ev = await sim.step(matchId);
      expectedSeqs.push(ev.seq);
    }

    // Post 2 chat messages on instance A
    for (const text of ['First cheer', 'Second cheer']) {
      const res = await request(appA)
        .post(`/api/matches/${matchId}/chat`)
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text });
      expect(res.status).toBe(201);
    }

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (
        ballsA.length === 3 &&
        ballsB.length === 3 &&
        chatsA.length === 2 &&
        chatsB.length === 2
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(ballsA).toEqual(expectedSeqs);
    expect(ballsB).toEqual(expectedSeqs);
    expect(chatsA).toEqual(['First cheer', 'Second cheer']);
    expect(chatsB).toEqual(['First cheer', 'Second cheer']);

    clientA.close();
    clientB.close();
  });
});
