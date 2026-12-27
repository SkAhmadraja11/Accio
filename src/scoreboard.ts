export interface ScoreSummary {
  runs: number;
  wickets: number;
  overs: string;
  runRate: number;
}

export interface BallLike {
  runs: number;
  extras: number;
  wicket: boolean;
  legal: boolean;
}

export type Bucket = '0-5' | '6-10' | '11+';

export function formatOvers(legalBalls: number): string {
  const completed = Math.floor(legalBalls / 6);
  const rem = legalBalls % 6;
  return `${completed}.${rem}`;
}

export function computeRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

export function computeScore(balls: BallLike[]): ScoreSummary {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  for (const b of balls) {
    runs += b.runs + b.extras;
    if (b.wicket) wickets += 1;
    if (b.legal) legalBalls += 1;
  }
  return {
    runs,
    wickets,
    overs: formatOvers(legalBalls),
    runRate: computeRunRate(runs, legalBalls),
  };
}

export function bucketForRuns(totalRuns: number): Bucket {
  if (totalRuns <= 5) return '0-5';
  if (totalRuns <= 10) return '6-10';
  return '11+';
}

const BUCKET_INDEX: Record<Bucket, number> = {
  '0-5': 0,
  '6-10': 1,
  '11+': 2,
};

export function scorePrediction(predicted: Bucket, actualRuns: number): number {
  const actual = bucketForRuns(actualRuns);
  const diff = Math.abs(BUCKET_INDEX[predicted] - BUCKET_INDEX[actual]);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

export function dedupeAndSortBySeq<T extends { seq: number }>(items: T[]): T[] {
  const seen = new Map<number, T>();
  for (const item of items) {
    seen.set(item.seq, item);
  }
  return [...seen.values()].sort((a, b) => a.seq - b.seq);
}
