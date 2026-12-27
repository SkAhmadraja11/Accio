import path from 'node:path';
import fs from 'node:fs';
import express, { type Express, type Request, type Response } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { config } from './config.js';
import { pool as defaultPool } from './db/pool.js';
import {
  hashPassword,
  verifyPassword,
  signToken,
  requireAuth,
  requireAdmin,
  type AuthUser,
} from './auth.js';

export interface AppOptions {
  db?: pg.Pool;
  jwtSecret?: string;
  webDistDir?: string;
  onSimulate?: (matchId: string) => Promise<void> | void;
}

const signupSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(6).max(128),
  name: z.string().trim().min(1).max(100),
});

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128),
});

export interface SerializedBall {
  seq: number;
  matchId: string;
  cycleId: string;
  innings: number;
  over: number;
  ballInOver: number;
  legal: boolean;
  runs: number;
  extras: number;
  extraType: string | null;
  wicket: boolean;
  wicketType: string | null;
  batter: string;
  bowler: string;
  commentary: string | null;
  createdAt: string;
}

interface BallRow {
  seq: string | number;
  match_id: string;
  cycle_id: string;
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
  created_at: Date | string;
}

export function serializeBall(row: BallRow): SerializedBall {
  return {
    seq: Number(row.seq),
    matchId: row.match_id,
    cycleId: row.cycle_id,
    innings: row.innings,
    over: row.over_num,
    ballInOver: row.ball_in_over,
    legal: row.legal,
    runs: row.runs,
    extras: row.extras,
    extraType: row.extra_type,
    wicket: row.wicket,
    wicketType: row.wicket_type,
    batter: row.batter,
    bowler: row.bowler,
    commentary: row.commentary,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export function createApp(opts: AppOptions = {}): Express {
  const db = opts.db ?? defaultPool;
  const jwtSecret = opts.jwtSecret ?? config.jwtSecret;
  const webDistDir = opts.webDistDir ?? path.resolve(process.cwd(), 'dist/web');
  const auth = requireAuth(jwtSecret);

  const app = express();
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  app.post('/api/auth/signup', async (req: Request, res: Response) => {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid signup payload', details: parsed.error.flatten() });
      return;
    }
    const email = parsed.data.email.trim().toLowerCase();
    const passwordHash = hashPassword(parsed.data.password);

    try {
      const result = await db.query<{
        id: string;
        email: string;
        name: string;
        role: 'fan' | 'admin';
      }>(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, 'fan')
         RETURNING id, email, name, role`,
        [email, passwordHash, parsed.data.name],
      );
      const user: AuthUser = result.rows[0];
      const token = signToken(user, jwtSecret);
      res.status(201).json({ token, user });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr?.code === '23505') {
        res.status(409).json({ error: 'Email already registered' });
        return;
      }
      console.error('signup error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid login payload' });
      return;
    }
    const email = parsed.data.email.trim().toLowerCase();
    try {
      const result = await db.query<{
        id: string;
        email: string;
        name: string;
        role: 'fan' | 'admin';
        password_hash: string;
      }>('SELECT id, email, name, role, password_hash FROM users WHERE email = $1', [email]);
      const row = result.rows[0];
      if (!row || !verifyPassword(parsed.data.password, row.password_hash)) {
        res.status(401).json({ error: 'Invalid email or password' });
        return;
      }
      const user: AuthUser = {
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
      };
      const token = signToken(user, jwtSecret);
      res.json({ token, user });
    } catch (err) {
      console.error('login error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/matches', async (_req: Request, res: Response) => {
    try {
      const result = await db.query<{
        id: string;
        title: string;
        team_a: string;
        team_b: string;
        status: string;
        current_cycle: string;
        overs_per_innings: number;
        created_at: Date;
      }>(
        `SELECT id, title, team_a, team_b, status, current_cycle, overs_per_innings, created_at
         FROM matches
         ORDER BY created_at ASC`,
      );
      const matches = result.rows.map((r) => ({
        id: r.id,
        title: r.title,
        teamA: r.team_a,
        teamB: r.team_b,
        status: r.status,
        currentCycle: r.current_cycle,
        oversPerInnings: r.overs_per_innings,
        createdAt: r.created_at.toISOString(),
      }));
      res.json({ matches });
    } catch (err) {
      console.error('matches error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/matches/:id/balls', async (req: Request, res: Response) => {
    const matchId = req.params.id;
    const rawSince = req.query.since;
    let since = 0;
    if (rawSince !== undefined) {
      const parsed = Number(rawSince);
      if (!Number.isInteger(parsed) || parsed < 0) {
        res.status(400).json({ error: 'since must be a non-negative integer' });
        return;
      }
      since = parsed;
    }

    try {
      const matchCheck = await db.query('SELECT id FROM matches WHERE id = $1', [matchId]);
      if (matchCheck.rowCount === 0) {
        res.status(404).json({ error: 'Match not found' });
        return;
      }
      const result = await db.query<BallRow>(
        `SELECT seq, match_id, cycle_id, innings, over_num, ball_in_over, legal,
                runs, extras, extra_type, wicket, wicket_type, batter, bowler,
                commentary, created_at
         FROM balls
         WHERE match_id = $1 AND seq > $2
         ORDER BY seq ASC`,
        [matchId, since],
      );
      res.json({ balls: result.rows.map(serializeBall) });
    } catch (err) {
      console.error('balls error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.post('/api/matches/:id/simulate', auth, requireAdmin, async (req: Request, res: Response) => {
    const matchId = req.params.id;
    try {
      const matchCheck = await db.query('SELECT id FROM matches WHERE id = $1', [matchId]);
      if (matchCheck.rowCount === 0) {
        res.status(404).json({ error: 'Match not found' });
        return;
      }
      if (opts.onSimulate) {
        await opts.onSimulate(matchId);
      }
      res.json({ status: 'ok', matchId });
    } catch (err) {
      console.error('simulate error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Unknown API routes return 404 JSON rather than SPA HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  if (fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(webDistDir, 'index.html'));
    });
  }

  return app;
}
