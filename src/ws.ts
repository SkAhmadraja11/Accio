import type http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type pg from 'pg';
import type { EventBus, PubSubMessage } from './pubsub.js';
import { computeScore, dedupeAndSortBySeq } from './scoreboard.js';

interface BallDbRow {
  seq: string | number;
  match_id: string;
  cycle_id: string;
  cycle_num: number;
  innings: number;
  over_num: number;
  ball_in_over: number;
  legal: boolean;
  runs: number;
  extras: number;
  extra_type: string | null;
  wicket: boolean;
  wicket_type: string | null;
  batter: string;
  bowler: string;
  commentary: string | null;
  created_at: Date;
}

interface AliveSocket extends WebSocket {
  isAlive?: boolean;
}

export interface WsServerHandle {
  wss: WebSocketServer;
  close(): Promise<void>;
}

export function attachWebSocketServer(
  server: http.Server,
  db: pg.Pool,
  bus: EventBus,
  heartbeatMs = 30000,
): WsServerHandle {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', async (ws: AliveSocket, req) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const url = new URL(req.url || '/ws', 'http://localhost');
    const matchId = url.searchParams.get('matchId') || 'demo';
    const rawSince = url.searchParams.get('since');
    const since = rawSince !== null && /^\d+$/.test(rawSince) ? Number(rawSince) : 0;

    // 1. Subscribe FIRST and buffer live messages while replaying from DB
    let replaying = true;
    const liveBuffer: PubSubMessage[] = [];
    const sentBallSeqs = new Set<number>();

    const sendJson = (msg: PubSubMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    const unsubscribe = bus.subscribe(matchId, (msg) => {
      if (replaying) {
        liveBuffer.push(msg);
        return;
      }
      if (msg.type === 'ball') {
        if (sentBallSeqs.has(msg.seq) || msg.seq <= since) return;
        sentBallSeqs.add(msg.seq);
      }
      sendJson(msg);
    });

    ws.on('close', () => {
      unsubscribe();
    });
    ws.on('error', () => {
      unsubscribe();
    });

    try {
      // 2. Replay missed balls from DB (seq > since, ascending)
      const allRes = await db.query<BallDbRow>(
        `SELECT seq, match_id, cycle_id, cycle_num, innings, over_num, ball_in_over, legal,
                runs, extras, extra_type, wicket, wicket_type, batter, bowler,
                commentary, created_at
         FROM balls
         WHERE match_id = $1
         ORDER BY seq ASC`,
        [matchId],
      );

      // Compute running score per (cycle_id, innings)
      const running = new Map<string, { runs: number; wickets: number; legal: number }>();
      const replayedBalls: Array<Extract<PubSubMessage, { type: 'ball' }>> = [];
      const replayedComments: Array<Extract<PubSubMessage, { type: 'commentary' }>> = [];

      for (const r of allRes.rows) {
        const key = `${r.cycle_id}:${r.innings}`;
        const acc = running.get(key) ?? { runs: 0, wickets: 0, legal: 0 };
        acc.runs += r.runs + r.extras;
        if (r.wicket) acc.wickets += 1;
        if (r.legal) acc.legal += 1;
        running.set(key, acc);

        const seq = Number(r.seq);
        if (seq > since) {
          const score = computeScore([{ runs: acc.runs, extras: 0, wicket: false, legal: false }]);
          const overs = `${Math.floor(acc.legal / 6)}.${acc.legal % 6}`;
          const runRate = acc.legal > 0 ? Number(((acc.runs * 6) / acc.legal).toFixed(2)) : 0;
          replayedBalls.push({
            type: 'ball',
            seq,
            matchId: r.match_id,
            cycle: r.cycle_num || 1,
            innings: r.innings,
            over: r.over_num,
            ball: r.ball_in_over,
            batter: r.batter,
            bowler: r.bowler,
            runs: r.runs,
            extraType: r.extra_type,
            extraRuns: r.extras,
            wicket: r.wicket,
            wicketType: r.wicket_type,
            legal: r.legal,
            score: { runs: score.runs, wickets: acc.wickets, overs, runRate },
            createdAt: r.created_at.toISOString(),
          });
          if (r.commentary) {
            replayedComments.push({
              type: 'commentary',
              matchId: r.match_id,
              seq,
              text: r.commentary,
            });
          }
        }
      }

      // 3. Merge buffered live balls, dedupe by seq, keep ascending order
      const bufferedBalls = liveBuffer.filter(
        (m): m is Extract<PubSubMessage, { type: 'ball' }> => m.type === 'ball' && m.seq > since,
      );
      const mergedBalls = dedupeAndSortBySeq([...replayedBalls, ...bufferedBalls]);

      for (const b of mergedBalls) {
        sentBallSeqs.add(b.seq);
        sendJson(b);
      }

      // Replay stored commentary + flush non-ball buffered events
      for (const c of replayedComments) {
        sendJson(c);
      }
      for (const m of liveBuffer) {
        if (m.type !== 'ball') {
          sendJson(m);
        }
      }
    } catch (err) {
      console.error('ws replay error:', err);
    } finally {
      replaying = false;
      liveBuffer.length = 0;
    }
  });

  // Heartbeat drops dead sockets
  const interval = setInterval(() => {
    for (const client of wss.clients) {
      const sock = client as AliveSocket;
      if (sock.isAlive === false) {
        sock.terminate();
        continue;
      }
      sock.isAlive = false;
      sock.ping();
    }
  }, heartbeatMs);
  interval.unref?.();

  return {
    wss,
    async close() {
      clearInterval(interval);
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
