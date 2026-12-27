import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { computeScore, type ScoreSummary } from './scoreboard.js';
import type { EventBus, PubSubMessage } from './pubsub.js';

const TEAM_A_BATTERS = [
  'R. Sharma', 'S. Gill', 'V. Kohli', 'S. Yadav', 'K. Rahul',
  'H. Pandya', 'R. Jadeja', 'A. Patel', 'K. Yadav', 'J. Bumrah', 'M. Siraj',
];
const TEAM_B_BATTERS = [
  'T. Head', 'D. Warner', 'M. Marsh', 'S. Smith', 'G. Maxwell',
  'M. Stoinis', 'J. Inglis', 'P. Cummins', 'M. Starc', 'A. Zampa', 'J. Hazlewood',
];
const TEAM_A_BOWLERS = ['J. Bumrah', 'M. Siraj', 'H. Pandya', 'R. Jadeja', 'K. Yadav'];
const TEAM_B_BOWLERS = ['M. Starc', 'P. Cummins', 'J. Hazlewood', 'G. Maxwell', 'A. Zampa'];

const WICKET_TYPES = ['caught', 'bowled', 'lbw', 'run out'];

export interface SimBallEvent {
  seq: number;
  matchId: string;
  cycleId: string;
  cycle: number;
  innings: number;
  over: number;
  ball: number;
  batter: string;
  bowler: string;
  runs: number;
  extraType: string | null;
  extraRuns: number;
  wicket: boolean;
  wicketType: string | null;
  legal: boolean;
  score: ScoreSummary;
  createdAt: string;
}

interface SimState {
  matchId: string;
  cycleId: string;
  cycle: number;
  oversPerInnings: number;
  innings: number;
  overNum: number; // 1-based
  legalInOver: number; // 0..5 before ball
  totalLegal: number;
  runs: number;
  wickets: number;
  strikerIdx: number;
  nonStrikerIdx: number;
  nextBatterIdx: number;
  bowlerIdx: number;
}

export interface SimulatorCallbacks {
  onBallStored?: (event: SimBallEvent) => void;
  onOverEnded?: (info: {
    matchId: string;
    cycleId: string;
    cycle: number;
    innings: number;
    over: number;
  }) => Promise<unknown> | void;
  onInningsEnded?: (info: {
    matchId: string;
    cycleId: string;
    cycle: number;
    innings: number;
  }) => Promise<unknown> | void;
}

export class MatchSimulator {
  private timers = new Map<string, NodeJS.Timeout>();
  private running = new Set<string>();
  private states = new Map<string, SimState>();
  private rng: () => number;

  constructor(
    private db: pg.Pool,
    private bus: EventBus,
    private intervalMs: number = 2000,
    private callbacks: SimulatorCallbacks = {},
    rng: () => number = Math.random,
  ) {
    this.rng = rng;
  }

  private battersFor(innings: number): string[] {
    return innings === 1 ? TEAM_A_BATTERS : TEAM_B_BATTERS;
  }

  private bowlersFor(innings: number): string[] {
    return innings === 1 ? TEAM_B_BOWLERS : TEAM_A_BOWLERS;
  }

  private async loadOrCreateState(matchId: string, forceNewCycle = false): Promise<SimState> {
    const matchRes = await this.db.query<{
      id: string;
      current_cycle: string;
      cycle_num: number;
      overs_per_innings: number;
    }>('SELECT id, current_cycle, cycle_num, overs_per_innings FROM matches WHERE id = $1', [
      matchId,
    ]);
    if (matchRes.rowCount === 0) {
      throw new Error(`Match not found: ${matchId}`);
    }
    const match = matchRes.rows[0];

    if (forceNewCycle) {
      const nextCycleNum = (match.cycle_num || 1) + 1;
      const nextCycleId = randomUUID();
      await this.db.query(
        `UPDATE matches SET current_cycle = $2, cycle_num = $3, status = 'live' WHERE id = $1`,
        [matchId, nextCycleId, nextCycleNum],
      );
      return {
        matchId,
        cycleId: nextCycleId,
        cycle: nextCycleNum,
        oversPerInnings: match.overs_per_innings,
        innings: 1,
        overNum: 1,
        legalInOver: 0,
        totalLegal: 0,
        runs: 0,
        wickets: 0,
        strikerIdx: 0,
        nonStrikerIdx: 1,
        nextBatterIdx: 2,
        bowlerIdx: 0,
      };
    }

    // Resume from latest ball in DB for current cycle
    const cycleId = match.current_cycle;
    const cycleNum = match.cycle_num || 1;
    const rows = await this.db.query<{
      innings: number;
      over_num: number;
      ball_in_over: number;
      legal: boolean;
      runs: number;
      extras: number;
      wicket: boolean;
      batter: string;
    }>(
      `SELECT innings, over_num, ball_in_over, legal, runs, extras, wicket, batter
       FROM balls
       WHERE match_id = $1 AND cycle_id = $2
       ORDER BY seq ASC`,
      [matchId, cycleId],
    );

    if (rows.rows.length === 0) {
      return {
        matchId,
        cycleId,
        cycle: cycleNum,
        oversPerInnings: match.overs_per_innings,
        innings: 1,
        overNum: 1,
        legalInOver: 0,
        totalLegal: 0,
        runs: 0,
        wickets: 0,
        strikerIdx: 0,
        nonStrikerIdx: 1,
        nextBatterIdx: 2,
        bowlerIdx: 0,
      };
    }

    const last = rows.rows[rows.rows.length - 1];
    const innBalls = rows.rows.filter((r) => r.innings === last.innings);
    const score = computeScore(
      innBalls.map((r) => ({
        runs: r.runs,
        extras: r.extras,
        wicket: r.wicket,
        legal: r.legal,
      })),
    );
    const totalLegal = innBalls.filter((r) => r.legal).length;
    const legalInOver = totalLegal % 6;
    const overNum = Math.floor(totalLegal / 6) + 1;
    const maxBalls = match.overs_per_innings * 6;

    // If previous innings already finished, advance
    if (totalLegal >= maxBalls || score.wickets >= 10) {
      if (last.innings === 1) {
        return {
          matchId,
          cycleId,
          cycle: cycleNum,
          oversPerInnings: match.overs_per_innings,
          innings: 2,
          overNum: 1,
          legalInOver: 0,
          totalLegal: 0,
          runs: 0,
          wickets: 0,
          strikerIdx: 0,
          nonStrikerIdx: 1,
          nextBatterIdx: 2,
          bowlerIdx: 0,
        };
      }
      return this.loadOrCreateState(matchId, true);
    }

    const nextBatterIdx = Math.min(2 + score.wickets, 10);
    return {
      matchId,
      cycleId,
      cycle: cycleNum,
      oversPerInnings: match.overs_per_innings,
      innings: last.innings,
      overNum,
      legalInOver,
      totalLegal,
      runs: score.runs,
      wickets: score.wickets,
      strikerIdx: Math.min(score.wickets, 10),
      nonStrikerIdx: Math.min(score.wickets + 1, 10),
      nextBatterIdx,
      bowlerIdx: (overNum - 1) % this.bowlersFor(last.innings).length,
    };
  }

  private rollDelivery(): {
    runs: number;
    extraType: string | null;
    extraRuns: number;
    wicket: boolean;
    wicketType: string | null;
    legal: boolean;
  } {
    const r = this.rng();
    if (r < 0.05) {
      return { runs: 0, extraType: 'wide', extraRuns: 1, wicket: false, wicketType: null, legal: false };
    }
    if (r < 0.08) {
      const hitRuns = this.rng() < 0.3 ? 4 : this.rng() < 0.6 ? 1 : 0;
      return { runs: hitRuns, extraType: 'noball', extraRuns: 1, wicket: false, wicketType: null, legal: false };
    }
    if (r < 0.14) {
      const wt = WICKET_TYPES[Math.floor(this.rng() * WICKET_TYPES.length)];
      return { runs: 0, extraType: null, extraRuns: 0, wicket: true, wicketType: wt, legal: true };
    }
    if (r < 0.40) return { runs: 0, extraType: null, extraRuns: 0, wicket: false, wicketType: null, legal: true };
    if (r < 0.68) return { runs: 1, extraType: null, extraRuns: 0, wicket: false, wicketType: null, legal: true };
    if (r < 0.80) return { runs: 2, extraType: null, extraRuns: 0, wicket: false, wicketType: null, legal: true };
    if (r < 0.82) return { runs: 3, extraType: null, extraRuns: 0, wicket: false, wicketType: null, legal: true };
    if (r < 0.93) return { runs: 4, extraType: null, extraRuns: 0, wicket: false, wicketType: null, legal: true };
    return { runs: 6, extraType: null, extraRuns: 0, wicket: false, wicketType: null, legal: true };
  }

  async step(matchId: string): Promise<SimBallEvent> {
    let state = this.states.get(matchId);
    if (!state) {
      state = await this.loadOrCreateState(matchId, false);
      this.states.set(matchId, state);
    }

    const batters = this.battersFor(state.innings);
    const bowlers = this.bowlersFor(state.innings);
    const batter = batters[state.strikerIdx] ?? batters[0];
    const bowler = bowlers[state.bowlerIdx % bowlers.length];

    const delivery = this.rollDelivery();
    const over = state.overNum;
    const ballInOver = delivery.legal ? state.legalInOver + 1 : state.legalInOver + 1;

    // Update running totals before computing score snapshot
    const newRuns = state.runs + delivery.runs + delivery.extraRuns;
    const newWickets = state.wickets + (delivery.wicket ? 1 : 0);
    const newTotalLegal = state.totalLegal + (delivery.legal ? 1 : 0);
    const score: ScoreSummary = {
      runs: newRuns,
      wickets: newWickets,
      overs: `${Math.floor(newTotalLegal / 6)}.${newTotalLegal % 6}`,
      runRate: newTotalLegal > 0 ? Number(((newRuns * 6) / newTotalLegal).toFixed(2)) : 0,
    };

    // STORE BEFORE BROADCAST
    const insertRes = await this.db.query<{ seq: string; created_at: Date }>(
      `INSERT INTO balls (
         match_id, cycle_id, cycle_num, innings, over_num, ball_in_over,
         legal, runs, extras, extra_type, wicket, wicket_type, batter, bowler
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING seq, created_at`,
      [
        state.matchId,
        state.cycleId,
        state.cycle,
        state.innings,
        over,
        ballInOver,
        delivery.legal,
        delivery.runs,
        delivery.extraRuns,
        delivery.extraType,
        delivery.wicket,
        delivery.wicketType,
        batter,
        bowler,
      ],
    );
    const seq = Number(insertRes.rows[0].seq);
    const createdAt = insertRes.rows[0].created_at.toISOString();

    const event: SimBallEvent = {
      seq,
      matchId: state.matchId,
      cycleId: state.cycleId,
      cycle: state.cycle,
      innings: state.innings,
      over,
      ball: ballInOver,
      batter,
      bowler,
      runs: delivery.runs,
      extraType: delivery.extraType,
      extraRuns: delivery.extraRuns,
      wicket: delivery.wicket,
      wicketType: delivery.wicketType,
      legal: delivery.legal,
      score,
      createdAt,
    };

    // Broadcast immediately — NEVER await LLM here
    const msg: PubSubMessage = {
      type: 'ball',
      seq: event.seq,
      matchId: event.matchId,
      cycle: event.cycle,
      innings: event.innings,
      over: event.over,
      ball: event.ball,
      batter: event.batter,
      bowler: event.bowler,
      runs: event.runs,
      extraType: event.extraType,
      extraRuns: event.extraRuns,
      wicket: event.wicket,
      wicketType: event.wicketType,
      legal: event.legal,
      score: event.score,
      createdAt: event.createdAt,
    };
    void this.bus.publish(matchId, msg);

    // Advance simulator state
    const completedCycleId = state.cycleId;
    const completedCycle = state.cycle;
    const completedInnings = state.innings;

    state.runs = newRuns;
    state.wickets = newWickets;
    state.totalLegal = newTotalLegal;

    if (delivery.wicket) {
      state.strikerIdx = Math.min(state.nextBatterIdx, batters.length - 1);
      state.nextBatterIdx += 1;
    } else if (delivery.runs % 2 === 1) {
      const tmp = state.strikerIdx;
      state.strikerIdx = state.nonStrikerIdx;
      state.nonStrikerIdx = tmp;
    }

    let overEnded = false;
    if (delivery.legal) {
      state.legalInOver += 1;
      if (state.legalInOver >= 6) {
        overEnded = true;
        state.legalInOver = 0;
        state.overNum += 1;
        state.bowlerIdx = (state.bowlerIdx + 1) % bowlers.length;
        // Strike swap at end of over
        const tmp = state.strikerIdx;
        state.strikerIdx = state.nonStrikerIdx;
        state.nonStrikerIdx = tmp;
      }
    }

    const maxBalls = state.oversPerInnings * 6;
    const inningsEnded = state.totalLegal >= maxBalls || state.wickets >= 10;

    if (inningsEnded) {
      if (state.innings === 1) {
        state.innings = 2;
        state.overNum = 1;
        state.legalInOver = 0;
        state.totalLegal = 0;
        state.runs = 0;
        state.wickets = 0;
        state.strikerIdx = 0;
        state.nonStrikerIdx = 1;
        state.nextBatterIdx = 2;
        state.bowlerIdx = 0;
      } else {
        // Start next match cycle forever; seq NEVER resets
        const nextState = await this.loadOrCreateState(matchId, true);
        this.states.set(matchId, nextState);
      }
    }

    // Fire side-effect callbacks without blocking delivery
    if (this.callbacks.onBallStored) {
      try {
        this.callbacks.onBallStored(event);
      } catch {
        // ignore callback error
      }
    }
    if (overEnded && this.callbacks.onOverEnded) {
      void Promise.resolve(
        this.callbacks.onOverEnded({
          matchId,
          cycleId: completedCycleId,
          cycle: completedCycle,
          innings: completedInnings,
          over,
        }),
      ).catch(() => {});
    }
    if (inningsEnded && this.callbacks.onInningsEnded) {
      void Promise.resolve(
        this.callbacks.onInningsEnded({
          matchId,
          cycleId: completedCycleId,
          cycle: completedCycle,
          innings: completedInnings,
        }),
      ).catch(() => {});
    }

    return event;
  }

  async start(matchId: string, restart = false): Promise<void> {
    if (restart) {
      this.stop(matchId);
      const fresh = await this.loadOrCreateState(matchId, true);
      this.states.set(matchId, fresh);
    } else if (this.running.has(matchId)) {
      return;
    }

    this.running.add(matchId);
    const tick = async () => {
      if (!this.running.has(matchId)) return;
      try {
        await this.step(matchId);
      } catch (err) {
        console.error(`simulator step error (${matchId}):`, err);
      }
      if (!this.running.has(matchId)) return;
      const t = setTimeout(() => void tick(), this.intervalMs);
      t.unref?.();
      this.timers.set(matchId, t);
    };

    const initial = setTimeout(() => void tick(), this.intervalMs);
    initial.unref?.();
    this.timers.set(matchId, initial);
  }

  stop(matchId: string): void {
    this.running.delete(matchId);
    const t = this.timers.get(matchId);
    if (t) clearTimeout(t);
    this.timers.delete(matchId);
  }

  stopAll(): void {
    for (const id of [...this.running]) {
      this.stop(id);
    }
  }
}
