import http from 'node:http';
import { createClient } from 'redis';
import { config } from './config.js';
import { migrate } from './db/schema.js';
import { seed } from './db/seed.js';
import { pool, closePool } from './db/pool.js';
import { createApp } from './app.js';
import { InMemoryEventBus, RedisEventBus, type EventBus } from './pubsub.js';
import { MatchSimulator } from './simulator.js';
import { attachWebSocketServer } from './ws.js';
import { scoreOverPredictions } from './predictions.js';
import { generateBallCommentary, generateInningsSummary } from './ai.js';
import { sendWicketPush } from './push.js';

async function createEventBus(): Promise<EventBus> {
  if (!config.redisUrl) {
    return new InMemoryEventBus();
  }
  const pub = createClient({ url: config.redisUrl });
  const sub = pub.duplicate();
  await Promise.all([pub.connect(), sub.connect()]);
  console.log('Connected to Redis pub/sub');
  return new RedisEventBus(pub, sub);
}

async function main(): Promise<void> {
  await migrate();
  await seed();

  const bus = await createEventBus();

  const simulator = new MatchSimulator(pool, bus, config.simIntervalMs, {
    onBallStored: (event) => {
      void generateBallCommentary(pool, bus, event).catch(() => {});
      void sendWicketPush(pool, event).catch(() => {});
    },
    onOverEnded: (info) => scoreOverPredictions(pool, bus, info),
    onInningsEnded: (info) => generateInningsSummary(pool, bus, info),
  });

  const app = createApp({
    db: pool,
    bus,
    onSimulate: async (matchId) => {
      await simulator.start(matchId, true);
    },
  });

  const server = http.createServer(app);
  const wsHandle = attachWebSocketServer(server, pool, bus);

  server.listen(config.port, () => {
    console.log(`Krikbuzz Live listening on http://localhost:${config.port}`);
    if (config.enableSimulator) {
      void simulator.start('demo').catch((err) => {
        console.error('Failed to start demo simulator:', err);
      });
    }
  });

  const shutdown = async () => {
    simulator.stopAll();
    await wsHandle.close();
    await bus.close();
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
