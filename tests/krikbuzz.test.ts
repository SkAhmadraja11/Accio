import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { WebSocket } from 'ws';
import type pg from 'pg';
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/schema.js';
import { createApp } from '../src/app.js';
import { InMemoryEventBus, RedisEventBus, type RedisClientLike } from '../src/pubsub.js';
import { MatchSimulator } from '../src/simulator.js';
import { attachWebSocketServer } from '../src/ws.js';
import {
  bucketForRuns,
  computeRunRate,
  computeScore,
  dedupeAndSortBySeq,
  scorePrediction,
} from '../src/scoreboard.js';
import { isBlockedByBlocklist, SlidingWindowRateLimiter } from '../src/chat.js';
import { scoreOverPredictions } from '../src/predictions.js';
import {
  generateBallCommentary,
  generateInningsSummary,
  templateCommentary,
  verifyGroundedAnswer,
  type MatchFacts,
} from '../src/ai.js';

const DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/krikbuzz';
const SECRET = 'krikbuzz-test-secret-minimum-32-chars!!';

describe('Unit: scoreboard, buckets, moderation, rate limit, grounding', () => {
  it('computes overs (legal balls only) and run rate', () => {
    const score = computeScore([
      { runs: 4, extras: 0, wicket: false, legal: true },
      { runs: 0, extras: 1, wicket: false, legal: false }, // wide
      { runs: 2, extras: 0, wicket: false, legal: true },
      { runs: 0, extras: 0, wicket: true, legal: true },
    ]);
    expect(score).toEqual({ runs: 7, wickets: 1, overs: '0.3', runRate: 14 });
    expect(computeRunRate(10, 0)).toBe(0);
  });

  it('scores predictions: 10 exact, 3 adjacent, 0 otherwise', () => {
    expect(bucketForRuns(5)).toBe('0-5');
    expect(bucketForRuns(6)).toBe('6-10');
    expect(bucketForRuns(11)).toBe('11+');
    expect(scorePrediction('0-5', 4)).toBe(10);
    expect(scorePrediction('0-5', 8)).toBe(3);
    expect(scorePrediction('0-5', 14)).toBe(0);
    expect(scorePrediction('11+', 7)).toBe(3);
  });

  it('dedupes and sorts buffered+replayed balls by seq ascending', () => {
    const merged = dedupeAndSortBySeq([
      { seq: 3 },
      { seq: 1 },
      { seq: 2 },
      { seq: 2 },
      { seq: 3 },
    ]);
    expect(merged.map((b) => b.seq)).toEqual([1, 2, 3]);
  });

  it('blocks abusive words and enforces 5 msgs / 10s rate limit', () => {
    expect(isBlockedByBlocklist('great six!')).toBe(false);
    expect(isBlockedByBlocklist('you are an idiot')).toBe(true);
    expect(isBlockedByBlocklist('crypto giveaway click')).toBe(true);

    const limiter = new SlidingWindowRateLimiter(5, 10_000);
    const t0 = 1_000_000;
    for (let i = 0; i < 5; i++) expect(limiter.allow('u1', t0 + i * 100)).toBe(true);
    expect(limiter.allow('u1', t0 + 500)).toBe(false);
    expect(limiter.allow('u1', t0 + 10_001)).toBe(true);
  });

  it('rejects ungrounded numbers and unknown names in Ask answers', () => {
    const facts: MatchFacts = {
      matchId: 'm1',
      teamA: 'IND',
      teamB: 'AUS',
      cycle: 1,
      innings: 1,
      totalBalls: 6,
      runs: 12,
      wickets: 1,
      overs: '1.0',
      runRate: 12,
      extras: 1,
      fours: 1,
      sixes: 1,
      topScorer: { name: 'R. Sharma', runs: 10, balls: 4 },
      bestBowler: { name: 'M. Starc', wickets: 1, runs: 12, overs: '1.0' },
      overRuns: { 1: 12 },
      allowedNames: new Set(['IND', 'AUS', 'R. Sharma', 'M. Starc']),
      allowedNumbers: new Set(['12', '1', '1.0', '10', '4']),
    };
    expect(verifyGroundedAnswer('R. Sharma has 10 runs off 4 balls.', facts)).toBe(true);
    expect(verifyGroundedAnswer('R. Sharma has 99 runs.', facts)).toBe(false);
    expect(verifyGroundedAnswer('V. Kohli scored 10 runs.', facts)).toBe(false);
  });

  it('produces template commentary strictly from ball data', () => {
    expect(
      templateCommentary({
        batter: 'R. Sharma',
        bowler: 'M. Starc',
        runs: 6,
        extraType: null,
        extraRuns: 0,
        wicket: false,
        wicketType: null,
        over: 1,
        ball: 2,
      }),
    ).toContain('Six!');
  });
});

describe('Phase 8: RedisEventBus two-instance pub/sub fanout', () => {
  it('delivers published messages from instance A to subscriber on instance B', async () => {
    const channels = new Map<string, Set<(msg: string, ch: string) => void>>();
    const makeFakeRedis = (): RedisClientLike => ({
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

    const busA = new RedisEventBus(makeFakeRedis(), makeFakeRedis());
    const busB = new RedisEventBus(makeFakeRedis(), makeFakeRedis());
    const received: number[] = [];

    const unsub = busB.subscribe('demo', (m) => {
      if (m.type === 'ball') received.push(m.seq);
    });
    await new Promise((r) => setTimeout(r, 10));

    await busA.publish('demo', {
      type: 'ball',
      seq: 42,
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 1,
      ball: 1,
      batter: 'R. Sharma',
      bowler: 'M. Starc',
      runs: 4,
      extraType: null,
      extraRuns: 0,
      wicket: false,
      legal: true,
      score: { runs: 4, wickets: 0, overs: '0.1', runRate: 24 },
    });

    expect(received).toEqual([42]);
    unsub();
    await busA.close();
    await busB.close();
  });
});

describe('Full integration: contract, simulator, predictions, chat, AI, 50-client WS load', () => {
  let db: pg.Pool;
  let bus: InMemoryEventBus;
  let server: http.Server;
  let port: number;
  let wsHandle: ReturnType<typeof attachWebSocketServer>;
  let app: ReturnType<typeof createApp>;
  let sim: MatchSimulator;

  const matchId = `int-${randomUUID().slice(0, 8)}`;
  const fanEmail = `fan-${randomUUID().slice(0, 8)}@krikbuzz.local`;
  let fanToken = '';

  beforeAll(async () => {
    db = createPool(DB_URL);
    await migrate(db);
    await db.query(
      `INSERT INTO matches (id, title, team_a, team_b, status, current_cycle, cycle_num, overs_per_innings)
       VALUES ($1, 'Integration Match', 'IND', 'AUS', 'live', $2, 1, 2)`,
      [matchId, randomUUID()],
    );

    bus = new InMemoryEventBus();
    sim = new MatchSimulator(
      db,
      bus,
      2000,
      {
        onBallStored: (ev) => {
          void generateBallCommentary(db, bus, ev).catch(() => {});
        },
        onOverEnded: (info) => scoreOverPredictions(db, bus, info),
        onInningsEnded: (info) => generateInningsSummary(db, bus, info),
      },
      () => 0.7, // deterministic 2 runs per legal ball
    );

    app = createApp({ db, bus, jwtSecret: SECRET });
    server = http.createServer(app);
    wsHandle = attachWebSocketServer(server, db, bus, 30_000);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;

    const signup = await request(app)
      .post('/api/auth/signup')
      .send({ email: fanEmail, password: 'Password123!', name: 'Fan One' });
    fanToken = signup.body.token;
  });

  afterAll(async () => {
    sim.stopAll();
    await wsHandle.close();
    await bus.close();
    server.close();
    await db.query('DELETE FROM matches WHERE id = $1', [matchId]);
    await db.query('DELETE FROM users WHERE email = $1', [fanEmail]);
    await db.end();
  });

  it('locks prediction for over 1, rejects duplicate/started, scores after over ends, updates leaderboard', async () => {
    const pred1 = await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '11+' });
    expect(pred1.status).toBe(201);

    const dup = await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '0-5' });
    expect(dup.status).toBe(409);

    // Simulate 6 legal balls (each 2 runs => 12 runs total => exact '11+' = 10 pts)
    for (let i = 0; i < 6; i++) {
      await sim.step(matchId);
    }
    await new Promise((r) => setTimeout(r, 400));

    // Over 1 already ended -> locked (409)
    const locked = await request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 1, bucket: '11+' });
    expect(locked.status).toBe(409);

    const lb = await request(app).get(`/api/matches/${matchId}/leaderboard`);
    expect(lb.status).toBe(200);
    expect(lb.body.leaderboard[0].name).toBe('Fan One');
    expect(lb.body.leaderboard[0].points).toBe(10);
  });

  it('enforces chat abuse (422) and rate limit (429)', async () => {
    const unauth = await request(app)
      .post(`/api/matches/${matchId}/chat`)
      .send({ text: 'hello' });
    expect(unauth.status).toBe(401);

    const abusive = await request(app)
      .post(`/api/matches/${matchId}/chat`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'you are an idiot' });
    expect(abusive.status).toBe(422);

    // Already consumed 1 slot in limiter above; send 4 ok messages then expect 429
    for (let i = 0; i < 4; i++) {
      const ok = await request(app)
        .post(`/api/matches/${matchId}/chat`)
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ text: `Cheer ${i}` });
      expect(ok.status).toBe(201);
    }
    const limited = await request(app)
      .post(`/api/matches/${matchId}/chat`)
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'too fast' });
    expect(limited.status).toBe(429);
  });

  it('answers grounded Ask queries deterministically without LLM and refuses unknown', async () => {
    const scoreAsk = await request(app)
      .post(`/api/matches/${matchId}/ask`)
      .send({ question: 'What is the score?' });
    expect(scoreAsk.status).toBe(200);
    expect(scoreAsk.body.answer).toContain('12/0');

    const overAsk = await request(app)
      .post(`/api/matches/${matchId}/ask`)
      .send({ question: 'Runs in over 1?' });
    expect(overAsk.status).toBe(200);
    expect(overAsk.body.answer).toContain('12');

    const unknownAsk = await request(app)
      .post(`/api/matches/${matchId}/ask`)
      .send({ question: 'Who won the world cup in 1983?' });
    expect(unknownAsk.status).toBe(200);
    expect(unknownAsk.body.answer).toMatch(/cannot answer/i);
  });

  it('delivers live ball to 50 concurrent WS clients under 1s and replays on reconnect without duplicates', async () => {
    const ballsRes = await request(app).get(`/api/matches/${matchId}/balls?since=0`);
    const existingSeqs = (ballsRes.body.balls as Array<{ seq: number }>).map((b) => b.seq);
    const replaySince = existingSeqs[2]; // should replay balls[3..5]

    // Open 50 clients
    const sockets: WebSocket[] = [];
    const receivedByClient: number[][] = Array.from({ length: 50 }, () => []);

    await Promise.all(
      Array.from({ length: 50 }, (_, idx) => {
        return new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=${replaySince}`);
          sockets.push(ws);
          ws.on('open', () => resolve());
          ws.on('error', reject);
          ws.on('message', (data) => {
            const msg = JSON.parse(String(data)) as { type: string; seq?: number };
            if (msg.type === 'ball' && typeof msg.seq === 'number') {
              receivedByClient[idx].push(msg.seq);
            }
          });
        });
      }),
    );

    // Wait for initial replay to finish across all 50 clients (remote Supabase DB)
    const replayTarget = existingSeqs[existingSeqs.length - 1];
    const replayDeadline = Date.now() + 8000;
    while (Date.now() < replayDeadline) {
      if (receivedByClient.every((arr) => arr.includes(replayTarget))) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    // Measure delivery latency from publish/store completion to all 50 WS clients
    let broadcastAt = 0;
    const origPublish = bus.publish.bind(bus);
    bus.publish = (mId, msg) => {
      if (msg.type === 'ball' && broadcastAt === 0) broadcastAt = Date.now();
      return origPublish(mId, msg);
    };

    const liveBall = await sim.step(matchId);
    bus.publish = origPublish;

    const deadline = (broadcastAt || Date.now()) + 1000;
    while (Date.now() < deadline) {
      if (receivedByClient.every((arr) => arr.includes(liveBall.seq))) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const elapsed = Date.now() - (broadcastAt || Date.now());

    expect(elapsed).toBeLessThan(1000);
    for (const seqs of receivedByClient) {
      expect(seqs).toContain(liveBall.seq);
      expect(new Set(seqs).size).toBe(seqs.length); // no duplicates
      for (let i = 1; i < seqs.length; i++) {
        expect(seqs[i]).toBeGreaterThan(seqs[i - 1]); // strictly ascending
      }
    }

    for (const ws of sockets) ws.close();
  });
});
