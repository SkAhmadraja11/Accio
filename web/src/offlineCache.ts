export interface CachedMatchesSnapshot<TMatch> {
  matches: TMatch[];
  updatedAt: string;
}

export interface CachedScorecardSnapshot<TBall> {
  matchId: string;
  balls: TBall[];
  updatedAt: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const MATCHES_KEY = 'krikbuzz:matches:v1';
const scorecardKey = (matchId: string) => `krikbuzz:scorecard:v1:${matchId}`;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function saveLastMatches<TMatch>(
  matches: TMatch[],
  updatedAt: string = new Date().toISOString(),
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    const payload: CachedMatchesSnapshot<TMatch> = { matches, updatedAt };
    storage.setItem(MATCHES_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

export function loadLastMatches<TMatch>(
  storage: StorageLike | null = defaultStorage(),
): CachedMatchesSnapshot<TMatch> | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(MATCHES_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedMatchesSnapshot<TMatch>>;
    if (!Array.isArray(parsed.matches) || typeof parsed.updatedAt !== 'string') return null;
    return { matches: parsed.matches, updatedAt: parsed.updatedAt };
  } catch {
    return null;
  }
}

export function saveLastScorecard<TBall>(
  matchId: string,
  balls: TBall[],
  updatedAt: string = new Date().toISOString(),
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage || !matchId) return;
  try {
    const payload: CachedScorecardSnapshot<TBall> = { matchId, balls, updatedAt };
    storage.setItem(scorecardKey(matchId), JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

export function loadLastScorecard<TBall>(
  matchId: string,
  storage: StorageLike | null = defaultStorage(),
): CachedScorecardSnapshot<TBall> | null {
  if (!storage || !matchId) return null;
  try {
    const raw = storage.getItem(scorecardKey(matchId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedScorecardSnapshot<TBall>>;
    if (
      parsed.matchId !== matchId ||
      !Array.isArray(parsed.balls) ||
      typeof parsed.updatedAt !== 'string'
    ) {
      return null;
    }
    return { matchId: parsed.matchId, balls: parsed.balls, updatedAt: parsed.updatedAt };
  } catch {
    return null;
  }
}

export function formatLastUpdated(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    day: 'numeric',
    month: 'short',
  }).format(date);
}
