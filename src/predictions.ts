import type pg from 'pg';
import { scorePrediction, type Bucket } from './scoreboard.js';
import type { EventBus } from './pubsub.js';

export class PredictionError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface PredictionResult {
  id: string;
  matchId: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: Bucket;
}

export async function placePrediction(
  db: pg.Pool,
  input: {
    userId: string;
    matchId: string;
    innings: number;
    over: number;
    bucket: Bucket;
  },
): Promise<PredictionResult> {
  const matchRes = await db.query<{
    id: string;
    current_cycle: string;
    cycle_num: number;
    overs_per_innings: number;
  }>('SELECT id, current_cycle, cycle_num, overs_per_innings FROM matches WHERE id = $1', [
    input.matchId,
  ]);
  if (matchRes.rowCount === 0) {
    throw new PredictionError(404, 'Match not found');
  }
  const match = matchRes.rows[0];
  const cycleId = match.current_cycle;
  const cycleNum = match.cycle_num || 1;

  if (input.over < 1 || input.over > match.overs_per_innings) {
    throw new PredictionError(400, `over must be between 1 and ${match.overs_per_innings}`);
  }

  // Check current progress in this cycle
  const progressRes = await db.query<{ innings: number; legal_balls: string }>(
    `SELECT innings, COUNT(*) FILTER (WHERE legal = true) AS legal_balls
     FROM balls
     WHERE match_id = $1 AND cycle_id = $2
     GROUP BY innings
     ORDER BY innings DESC`,
    [input.matchId, cycleId],
  );

  let currentInnings = 1;
  let currentLegalBalls = 0;
  if (progressRes.rows.length > 0) {
    currentInnings = progressRes.rows[0].innings;
    currentLegalBalls = Number(progressRes.rows[0].legal_balls);
  }

  // Accept only for the next over not yet started
  const startedOvers = Math.floor(currentLegalBalls / 6);
  const hasBallInCurrentOver = await db.query(
    `SELECT 1 FROM balls
     WHERE match_id = $1 AND cycle_id = $2 AND innings = $3 AND over_num = $4
     LIMIT 1`,
    [input.matchId, cycleId, input.innings, input.over],
  );
  if (hasBallInCurrentOver.rowCount && hasBallInCurrentOver.rowCount > 0) {
    throw new PredictionError(409, 'Over already started or completed');
  }

  if (input.innings < currentInnings) {
    throw new PredictionError(409, 'Innings already completed');
  }

  const nextOver =
    progressRes.rows.length === 0
      ? 1
      : currentLegalBalls % 6 === 0 && currentLegalBalls > 0
        ? startedOvers + 1
        : startedOvers + 2;

  if (input.innings === currentInnings && input.over !== nextOver) {
    if (input.over < nextOver) {
      throw new PredictionError(409, 'Over already started or locked');
    }
    throw new PredictionError(409, `Predictions are only open for over ${nextOver}`);
  }

  if (input.innings > currentInnings) {
    throw new PredictionError(409, 'Innings has not started yet');
  }

  try {
    const ins = await db.query<{ id: string }>(
      `INSERT INTO predictions (user_id, match_id, cycle_id, cycle_num, innings, over_num, bucket)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [input.userId, input.matchId, cycleId, cycleNum, input.innings, input.over, input.bucket],
    );
    return {
      id: ins.rows[0].id,
      matchId: input.matchId,
      cycle: cycleNum,
      innings: input.innings,
      over: input.over,
      bucket: input.bucket,
    };
  } catch (err: unknown) {
    const pgErr = err as { code?: string };
    if (pgErr?.code === '23505') {
      throw new PredictionError(409, 'Prediction already placed for this over');
    }
    throw err;
  }
}

export async function scoreOverPredictions(
  db: pg.Pool,
  bus: EventBus,
  info: { matchId: string; cycleId: string; innings: number; over: number },
): Promise<number> {
  const runsRes = await db.query<{ total_runs: string }>(
    `SELECT COALESCE(SUM(runs + extras), 0) AS total_runs
     FROM balls
     WHERE match_id = $1 AND cycle_id = $2 AND innings = $3 AND over_num = $4`,
    [info.matchId, info.cycleId, info.innings, info.over],
  );
  const actualRuns = Number(runsRes.rows[0]?.total_runs ?? 0);

  const predsRes = await db.query<{ id: string; bucket: Bucket }>(
    `SELECT id, bucket
     FROM predictions
     WHERE match_id = $1 AND cycle_id = $2 AND innings = $3 AND over_num = $4 AND scored_at IS NULL`,
    [info.matchId, info.cycleId, info.innings, info.over],
  );

  for (const pred of predsRes.rows) {
    const pts = scorePrediction(pred.bucket, actualRuns);
    await db.query(
      'UPDATE predictions SET points = $2, scored_at = now() WHERE id = $1',
      [pred.id, pts],
    );
  }

  if (predsRes.rows.length > 0) {
    void bus.publish(info.matchId, { type: 'leaderboard', matchId: info.matchId });
  }
  return predsRes.rows.length;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  exact: number;
  adjacent: number;
  predictions: number;
}

export async function getLeaderboard(db: pg.Pool, matchId: string): Promise<LeaderboardEntry[]> {
  const res = await db.query<{
    user_id: string;
    name: string;
    points: string;
    exact: string;
    adjacent: string;
    predictions: string;
  }>(
    `SELECT p.user_id, u.name,
            COALESCE(SUM(p.points), 0) AS points,
            COUNT(*) FILTER (WHERE p.points = 10) AS exact,
            COUNT(*) FILTER (WHERE p.points = 3) AS adjacent,
            COUNT(*) AS predictions
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY p.user_id, u.name
     ORDER BY points DESC, exact DESC, u.name ASC`,
    [matchId],
  );

  return res.rows.map((r, i) => ({
    rank: i + 1,
    userId: r.user_id,
    name: r.name,
    points: Number(r.points),
    exact: Number(r.exact),
    adjacent: Number(r.adjacent),
    predictions: Number(r.predictions),
  }));
}
