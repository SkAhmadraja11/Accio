import type pg from 'pg';
import { callLlm, hasLlmKey } from './llm.js';
import type { EventBus } from './pubsub.js';
import type { SimBallEvent } from './simulator.js';
import { computeScore } from './scoreboard.js';

export function templateCommentary(ball: {
  batter: string;
  bowler: string;
  runs: number;
  extraType: string | null;
  extraRuns: number;
  wicket: boolean;
  wicketType: string | null;
  over: number;
  ball: number;
}): string {
  if (ball.wicket) {
    const how = ball.wicketType ? ` (${ball.wicketType})` : '';
    return `Wicket! ${ball.bowler} removes ${ball.batter}${how}.`;
  }
  if (ball.extraType === 'wide') {
    return `Wide ball from ${ball.bowler} to ${ball.batter}, ${ball.extraRuns} extra.`;
  }
  if (ball.extraType === 'noball') {
    return `No-ball from ${ball.bowler}! ${ball.batter} scores ${ball.runs} plus ${ball.extraRuns} extra.`;
  }
  if (ball.runs === 6) return `Six! ${ball.batter} launches ${ball.bowler} over the boundary.`;
  if (ball.runs === 4) return `Four! ${ball.batter} puts ${ball.bowler} away to the rope.`;
  if (ball.runs === 0) return `Dot ball. ${ball.bowler} keeps ${ball.batter} quiet.`;
  return `${ball.batter} takes ${ball.runs} run${ball.runs === 1 ? '' : 's'} off ${ball.bowler}.`;
}

export async function generateBallCommentary(
  db: pg.Pool,
  bus: EventBus,
  ball: SimBallEvent,
): Promise<string> {
  let text = templateCommentary(ball);

  if (hasLlmKey()) {
    const factJson = JSON.stringify({
      bowler: ball.bowler,
      batter: ball.batter,
      runs: ball.runs,
      extraType: ball.extraType,
      extraRuns: ball.extraRuns,
      wicket: ball.wicket,
      wicketType: ball.wicketType,
    });
    const res = await callLlm({
      system:
        'Write ONE concise cricket commentary sentence strictly from the JSON ball data. Do not invent history, scores, or numbers not present in the JSON.',
      prompt: factJson,
      maxTokens: 45,
      timeoutMs: 3000,
    });
    if (res?.text) {
      const candidate = res.text.split('\n')[0].trim().slice(0, 180);
      if (candidate.length > 0) text = candidate;
    }
  }

  await db.query('UPDATE balls SET commentary = $2 WHERE seq = $1', [ball.seq, text]);
  void bus.publish(ball.matchId, {
    type: 'commentary',
    matchId: ball.matchId,
    seq: ball.seq,
    text,
  });
  return text;
}

export interface MatchFacts {
  matchId: string;
  teamA: string;
  teamB: string;
  cycle: number;
  innings: number;
  totalBalls: number;
  runs: number;
  wickets: number;
  overs: string;
  runRate: number;
  extras: number;
  fours: number;
  sixes: number;
  topScorer: { name: string; runs: number; balls: number } | null;
  bestBowler: { name: string; wickets: number; runs: number; overs: string } | null;
  overRuns: Record<number, number>;
  allowedNames: Set<string>;
  allowedNumbers: Set<string>;
}

export async function computeMatchFacts(
  db: pg.Pool,
  matchId: string,
  cycleIdOverride?: string,
  inningsOverride?: number,
): Promise<MatchFacts | null> {
  const mRes = await db.query<{
    id: string;
    team_a: string;
    team_b: string;
    current_cycle: string;
    cycle_num: number;
  }>('SELECT id, team_a, team_b, current_cycle, cycle_num FROM matches WHERE id = $1', [matchId]);
  if (mRes.rowCount === 0) return null;
  const match = mRes.rows[0];
  const cycleId = cycleIdOverride ?? match.current_cycle;

  const ballsRes = await db.query<{
    innings: number;
    over_num: number;
    legal: boolean;
    runs: number;
    extras: number;
    wicket: boolean;
    batter: string;
    bowler: string;
  }>(
    `SELECT innings, over_num, legal, runs, extras, wicket, batter, bowler
     FROM balls
     WHERE match_id = $1 AND cycle_id = $2
     ORDER BY seq ASC`,
    [matchId, cycleId],
  );

  const innings =
    inningsOverride ??
    (ballsRes.rows.length > 0 ? ballsRes.rows[ballsRes.rows.length - 1].innings : 1);
  const innBalls = ballsRes.rows.filter((b) => b.innings === innings);

  const score = computeScore(
    innBalls.map((b) => ({
      runs: b.runs,
      extras: b.extras,
      wicket: b.wicket,
      legal: b.legal,
    })),
  );

  const batters = new Map<string, { runs: number; balls: number }>();
  const bowlers = new Map<string, { wickets: number; runs: number; legal: number }>();
  const overRuns: Record<number, number> = {};
  let extras = 0;
  let fours = 0;
  let sixes = 0;

  for (const b of innBalls) {
    extras += b.extras;
    if (b.runs === 4) fours += 1;
    if (b.runs === 6) sixes += 1;
    overRuns[b.over_num] = (overRuns[b.over_num] ?? 0) + b.runs + b.extras;

    const bat = batters.get(b.batter) ?? { runs: 0, balls: 0 };
    bat.runs += b.runs;
    if (b.legal) bat.balls += 1;
    batters.set(b.batter, bat);

    const bowl = bowlers.get(b.bowler) ?? { wickets: 0, runs: 0, legal: 0 };
    if (b.wicket) bowl.wickets += 1;
    bowl.runs += b.runs + b.extras;
    if (b.legal) bowl.legal += 1;
    bowlers.set(b.bowler, bowl);
  }

  let topScorer: MatchFacts['topScorer'] = null;
  for (const [name, s] of batters) {
    if (!topScorer || s.runs > topScorer.runs) {
      topScorer = { name, runs: s.runs, balls: s.balls };
    }
  }

  let bestBowler: MatchFacts['bestBowler'] = null;
  for (const [name, s] of bowlers) {
    if (
      !bestBowler ||
      s.wickets > bestBowler.wickets ||
      (s.wickets === bestBowler.wickets && s.runs < bestBowler.runs)
    ) {
      bestBowler = {
        name,
        wickets: s.wickets,
        runs: s.runs,
        overs: `${Math.floor(s.legal / 6)}.${s.legal % 6}`,
      };
    }
  }

  const allowedNames = new Set<string>([match.team_a, match.team_b]);
  for (const name of batters.keys()) allowedNames.add(name);
  for (const name of bowlers.keys()) allowedNames.add(name);

  const allowedNumbers = new Set<string>([
    String(score.runs),
    String(score.wickets),
    score.overs,
    String(score.runRate),
    score.runRate.toFixed(2),
    String(extras),
    String(fours),
    String(sixes),
    String(innings),
    String(match.cycle_num || 1),
    String(innBalls.length),
  ]);
  for (const [ov, r] of Object.entries(overRuns)) {
    allowedNumbers.add(ov);
    allowedNumbers.add(String(r));
  }
  if (topScorer) {
    allowedNumbers.add(String(topScorer.runs));
    allowedNumbers.add(String(topScorer.balls));
  }
  if (bestBowler) {
    allowedNumbers.add(String(bestBowler.wickets));
    allowedNumbers.add(String(bestBowler.runs));
    allowedNumbers.add(bestBowler.overs);
  }

  return {
    matchId,
    teamA: match.team_a,
    teamB: match.team_b,
    cycle: match.cycle_num || 1,
    innings,
    totalBalls: innBalls.length,
    runs: score.runs,
    wickets: score.wickets,
    overs: score.overs,
    runRate: score.runRate,
    extras,
    fours,
    sixes,
    topScorer,
    bestBowler,
    overRuns,
    allowedNames,
    allowedNumbers,
  };
}

export function verifyGroundedAnswer(answer: string, facts: MatchFacts): boolean {
  // Reject any number not present in computed facts
  const nums = answer.match(/\d+(?:\.\d+)?/g) ?? [];
  for (const n of nums) {
    if (!facts.allowedNumbers.has(n)) {
      return false;
    }
  }

  // Reject player names (e.g., "X. Surname" pattern) not in facts
  const nameMatches = answer.match(/\b[A-Z]\.\s+[A-Z][a-z]+\b/g) ?? [];
  for (const nm of nameMatches) {
    if (!facts.allowedNames.has(nm)) {
      return false;
    }
  }
  return true;
}

function deterministicAnswer(question: string, facts: MatchFacts): string | null {
  if (facts.totalBalls === 0) {
    return 'No balls have been bowled yet, so there are no stats to report.';
  }
  const q = question.toLowerCase();

  const overMatch = q.match(/over\s+(\d+)/);
  if (overMatch) {
    const ov = Number(overMatch[1]);
    if (facts.overRuns[ov] === undefined) {
      return `Over ${ov} has not been bowled yet.`;
    }
    return `Over ${ov} produced ${facts.overRuns[ov]} runs.`;
  }

  if (/top\s*scorer|highest\s*scorer|most\s*runs|leading\s*run/.test(q)) {
    if (!facts.topScorer) return 'No batting data is available yet.';
    return `${facts.topScorer.name} is the top scorer with ${facts.topScorer.runs} runs off ${facts.topScorer.balls} balls.`;
  }

  if (/best\s*bowler|most\s*wickets|top\s*bowler|leading\s*wicket/.test(q)) {
    if (!facts.bestBowler) return 'No bowling data is available yet.';
    return `${facts.bestBowler.name} leads the bowling with ${facts.bestBowler.wickets} wickets for ${facts.bestBowler.runs} runs in ${facts.bestBowler.overs} overs.`;
  }

  if (/run\s*rate|\brr\b/.test(q)) {
    return `The current run rate is ${facts.runRate.toFixed(2)} (${facts.runs}/${facts.wickets} in ${facts.overs} overs).`;
  }

  if (/six(es)?/.test(q)) return `There have been ${facts.sixes} sixes in this innings.`;
  if (/four(s)?/.test(q)) return `There have been ${facts.fours} fours in this innings.`;
  if (/extra(s)?/.test(q)) return `There have been ${facts.extras} extras in this innings.`;
  if (/wicket/.test(q)) return `${facts.wickets} wickets have fallen in ${facts.overs} overs.`;
  if (/score|runs|over/.test(q)) {
    return `The score is ${facts.runs}/${facts.wickets} in ${facts.overs} overs (run rate ${facts.runRate.toFixed(2)}).`;
  }

  return null;
}

export async function answerQuestion(
  db: pg.Pool,
  matchId: string,
  question: string,
): Promise<string> {
  const facts = await computeMatchFacts(db, matchId);
  if (!facts) {
    throw new Error('Match not found');
  }

  const direct = deterministicAnswer(question, facts);
  if (direct) return direct;

  if (facts.totalBalls === 0) {
    return 'No balls have been bowled yet, so I cannot answer that.';
  }

  if (hasLlmKey()) {
    const publicFacts = {
      teamA: facts.teamA,
      teamB: facts.teamB,
      innings: facts.innings,
      runs: facts.runs,
      wickets: facts.wickets,
      overs: facts.overs,
      runRate: facts.runRate,
      extras: facts.extras,
      fours: facts.fours,
      sixes: facts.sixes,
      topScorer: facts.topScorer,
      bestBowler: facts.bestBowler,
      overRuns: facts.overRuns,
    };
    const res = await callLlm({
      system:
        'Answer the cricket question using ONLY the provided JSON facts. Every number and name must come verbatim from the JSON. If the JSON cannot answer the question, reply exactly: "I cannot answer that from the current match data."',
      prompt: `Facts: ${JSON.stringify(publicFacts)}\nQuestion: ${question}`,
      maxTokens: 90,
      timeoutMs: 4000,
    });
    if (res?.text && verifyGroundedAnswer(res.text, facts)) {
      return res.text;
    }
  }

  return 'I cannot answer that from the current match data.';
}

export async function generateInningsSummary(
  db: pg.Pool,
  bus: EventBus,
  info: { matchId: string; cycleId: string; cycle: number; innings: number },
): Promise<{ summary: string; highlights: string[] } | null> {
  const facts = await computeMatchFacts(db, info.matchId, info.cycleId, info.innings);
  if (!facts || facts.totalBalls === 0) return null;

  const highlights: string[] = [
    `Finished on ${facts.runs}/${facts.wickets} in ${facts.overs} overs (RR ${facts.runRate.toFixed(2)}).`,
    facts.topScorer
      ? `Top scorer: ${facts.topScorer.name} with ${facts.topScorer.runs} off ${facts.topScorer.balls} balls.`
      : `Boundaries hit: ${facts.fours} fours and ${facts.sixes} sixes.`,
    facts.bestBowler
      ? `Best bowler: ${facts.bestBowler.name} with ${facts.bestBowler.wickets} wickets for ${facts.bestBowler.runs} runs.`
      : `Extras conceded: ${facts.extras}.`,
  ];

  let summary = `Innings ${info.innings} ended at ${facts.runs}/${facts.wickets} in ${facts.overs} overs.`;

  if (hasLlmKey()) {
    const res = await callLlm({
      system:
        'Summarize the innings in one short sentence using ONLY the given facts. Do not introduce any new numbers or names.',
      prompt: highlights.join(' '),
      maxTokens: 60,
      timeoutMs: 3500,
    });
    if (res?.text && verifyGroundedAnswer(res.text, facts)) {
      summary = res.text;
    }
  }

  await db.query(
    `INSERT INTO innings_summaries (match_id, cycle_id, cycle_num, innings, summary, highlights)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (match_id, cycle_id, innings)
     DO UPDATE SET summary = EXCLUDED.summary, highlights = EXCLUDED.highlights`,
    [info.matchId, info.cycleId, info.cycle, info.innings, summary, JSON.stringify(highlights)],
  );

  void bus.publish(info.matchId, {
    type: 'summary',
    matchId: info.matchId,
    cycle: info.cycle,
    innings: info.innings,
    summary,
    highlights,
  });

  return { summary, highlights };
}
