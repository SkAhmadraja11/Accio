import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  formatLastUpdated,
  loadLastMatches,
  loadLastScorecard,
  saveLastMatches,
  saveLastScorecard,
} from './offlineCache';

interface MatchSummary {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  status: string;
  currentCycle: string;
  oversPerInnings: number;
}

interface Ball {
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

type TabId = 'live' | 'predict' | 'chat' | 'ask';
type Bucket = '0-5' | '6-10' | '11+';

const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'live', label: 'Live' },
  { id: 'predict', label: 'Predict' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
];

const BUCKETS: Bucket[] = ['0-5', '6-10', '11+'];

function formatBallLabel(ball: Ball): string {
  if (ball.wicket) return 'W';
  if (!ball.legal) {
    if (ball.extraType === 'wide') return 'Wd';
    if (ball.extraType === 'noball') return 'Nb';
    return 'Ex';
  }
  const total = ball.runs + ball.extras;
  return total === 0 ? '.' : String(total);
}

function ballKind(ball: Ball): 'wicket' | 'boundary' | 'normal' {
  if (ball.wicket) return 'wicket';
  if (ball.runs === 4 || ball.runs === 6) return 'boundary';
  return 'normal';
}

function formatBallSummary(ball: Ball): string {
  const outcome = ball.wicket
    ? ball.wicketType
      ? `Wicket (${ball.wicketType})`
      : 'Wicket'
    : !ball.legal
      ? `${ball.extraType ?? 'Extra'}, ${ball.runs + ball.extras}`
      : ball.runs === 0 && ball.extras === 0
        ? 'Dot ball'
        : `${ball.runs + ball.extras} run${ball.runs + ball.extras === 1 ? '' : 's'}`;
  return `${ball.bowler} to ${ball.batter}, ${outcome}`;
}

export default function App() {
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [selectedMatchId, setSelectedMatchId] = useState<string>('');
  const [balls, setBalls] = useState<Ball[]>([]);
  const [loadingMatches, setLoadingMatches] = useState(true);
  const [loadingBalls, setLoadingBalls] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ballsError, setBallsError] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [usingCachedScorecard, setUsingCachedScorecard] = useState(false);
  const [activeTab, setActiveTab] = useState<TabId>('live');
  const [bucket, setBucket] = useState<Bucket>('6-10');
  const [chatText, setChatText] = useState('');
  const [question, setQuestion] = useState('');
  const [flashSeq, setFlashSeq] = useState<number | null>(null);
  const prevTopSeqRef = useRef<number | null>(null);
  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    live: null,
    predict: null,
    chat: null,
    ask: null,
  });

  useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/matches')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { matches: MatchSummary[] };
      })
      .then((data) => {
        if (!active) return;
        const now = new Date().toISOString();
        saveLastMatches(data.matches, now);
        setMatches(data.matches);
        setError(null);
        setIsOffline(false);
        if (data.matches.length > 0) {
          setSelectedMatchId((prev) => prev || data.matches[0].id);
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        const cached = loadLastMatches<MatchSummary>();
        if (cached && cached.matches.length > 0) {
          setMatches(cached.matches);
          setSelectedMatchId((prev) => prev || cached.matches[0].id);
          setLastUpdated(cached.updatedAt);
          setUsingCachedScorecard(true);
          setIsOffline(true);
          setError(null);
        } else {
          setError(err instanceof Error ? err.message : 'Unable to load matches');
        }
      })
      .finally(() => {
        if (active) setLoadingMatches(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!selectedMatchId) return;
    let active = true;
    setLoadingBalls(true);
    setBallsError(null);

    fetch(`/api/matches/${encodeURIComponent(selectedMatchId)}/balls?since=0`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { balls: Ball[] };
      })
      .then((data) => {
        if (!active) return;
        const now = new Date().toISOString();
        saveLastScorecard(selectedMatchId, data.balls, now);
        setBalls(data.balls);
        setLastUpdated(now);
        setUsingCachedScorecard(false);
        setBallsError(null);
        const latest = data.balls[data.balls.length - 1];
        if (latest) {
          const isHighlight = latest.wicket || latest.runs === 4 || latest.runs === 6;
          if (
            prevTopSeqRef.current !== null &&
            latest.seq !== prevTopSeqRef.current &&
            isHighlight
          ) {
            setFlashSeq(latest.seq);
          }
          prevTopSeqRef.current = latest.seq;
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        const cached = loadLastScorecard<Ball>(selectedMatchId);
        if (cached) {
          setBalls(cached.balls);
          setLastUpdated(cached.updatedAt);
          setUsingCachedScorecard(true);
          setIsOffline(true);
          setBallsError(null);
        } else {
          setBallsError(err instanceof Error ? err.message : 'Unable to load balls');
        }
      })
      .finally(() => {
        if (active) setLoadingBalls(false);
      });

    return () => {
      active = false;
    };
  }, [selectedMatchId]);

  const selectedMatch = matches.find((m) => m.id === selectedMatchId) ?? null;

  const scoreboard = useMemo(() => {
    const cycleBalls = selectedMatch
      ? balls.filter((b) => b.cycleId === selectedMatch.currentCycle)
      : balls;
    const latestInnings =
      cycleBalls.length > 0 ? cycleBalls[cycleBalls.length - 1].innings : 1;
    const inningsBalls = cycleBalls.filter((b) => b.innings === latestInnings);

    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;
    for (const b of inningsBalls) {
      runs += b.runs + b.extras;
      if (b.wicket) wickets += 1;
      if (b.legal) legalBalls += 1;
    }

    const completedOvers = Math.floor(legalBalls / 6);
    const ballsInOver = legalBalls % 6;
    const overs = `${completedOvers}.${ballsInOver}`;
    const runRate = legalBalls > 0 ? (runs / (legalBalls / 6)).toFixed(2) : '0.00';

    const currentOverNumber =
      inningsBalls.length > 0 ? inningsBalls[inningsBalls.length - 1].over : 1;
    const currentOverBalls = inningsBalls.filter((b) => b.over === currentOverNumber);

    return {
      runs,
      wickets,
      overs,
      runRate,
      innings: latestInnings,
      currentOverNumber,
      currentOverBalls,
      feed: [...inningsBalls].reverse(),
    };
  }, [balls, selectedMatch]);

  const scoreAnnouncement = selectedMatch
    ? `${selectedMatch.teamA} vs ${selectedMatch.teamB}: ${scoreboard.runs} for ${scoreboard.wickets} in ${scoreboard.overs} overs, run rate ${scoreboard.runRate}`
    : '';

  const statusText = isOffline || usingCachedScorecard
    ? 'Offline'
    : loadingMatches || loadingBalls
      ? 'Loading...'
      : error || ballsError
        ? 'Reconnecting...'
        : selectedMatch
          ? selectedMatch.status
          : '';

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = TABS.length - 1;
    else return;

    e.preventDefault();
    const nextTab = TABS[nextIdx].id;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  }

  return (
    <div className="app">
      <header className="scoreboard">
        <div className="scoreboard-inner">
          <div className="scoreboard-top">
            <h1 className="match-name">
              {selectedMatch ? `${selectedMatch.teamA} vs ${selectedMatch.teamB}` : 'Krikbuzz Live'}
            </h1>
            {statusText && <span className="conn-status">{statusText}</span>}
          </div>

          <div className="score-row" aria-label="Score">
            <span className="score-main">
              {scoreboard.runs}/{scoreboard.wickets}
            </span>
            <div className="score-meta">
              <span className="stat">
                <span className="stat-label">Overs</span>
                <span className="stat-value">{scoreboard.overs}</span>
              </span>
              <span className="stat">
                <span className="stat-label">RR</span>
                <span className="stat-value">{scoreboard.runRate}</span>
              </span>
            </div>
          </div>

          <div className="sr-only" aria-live="polite" aria-atomic="true">
            {scoreAnnouncement}
          </div>

          {matches.length > 1 && (
            <div className="match-select-row">
              <label htmlFor="match-picker" className="sr-only">
                Match
              </label>
              <select
                id="match-picker"
                className="match-select"
                value={selectedMatchId}
                onChange={(e) => setSelectedMatchId(e.target.value)}
              >
                {matches.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.title}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </header>

      {(isOffline || usingCachedScorecard) && (
        <div role="status" className="offline-banner">
          {lastUpdated
            ? `Offline · Last updated ${formatLastUpdated(lastUpdated)}`
            : 'Offline · No cached scorecard'}
        </div>
      )}

      <section className="over-strip" aria-label={`Over ${scoreboard.currentOverNumber}`}>
        <span className="over-label">Over {scoreboard.currentOverNumber}</span>
        <div className="over-balls">
          {scoreboard.currentOverBalls.length === 0 ? (
            <span className="ball-dot ball-dot--empty" aria-label="No deliveries yet">
              -
            </span>
          ) : (
            scoreboard.currentOverBalls.map((ball) => {
              const kind = ballKind(ball);
              const cls =
                kind === 'wicket'
                  ? 'ball-dot ball-dot--wicket'
                  : kind === 'boundary'
                    ? 'ball-dot ball-dot--boundary'
                    : 'ball-dot';
              return (
                <span key={ball.seq} className={cls} aria-label={formatBallSummary(ball)}>
                  {formatBallLabel(ball)}
                </span>
              );
            })
          )}
        </div>
      </section>

      <nav className="tablist" role="tablist" aria-label="Match sections">
        {TABS.map((tab, idx) => (
          <button
            key={tab.id}
            ref={(el) => {
              tabRefs.current[tab.id] = el;
            }}
            id={`tab-${tab.id}`}
            role="tab"
            type="button"
            className="tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`panel-${tab.id}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            onClick={() => setActiveTab(tab.id)}
            onKeyDown={(e) => handleTabKeyDown(e, idx)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <main className="content">
        {error && (
          <p role="alert" className="notice notice--error">
            Error: {error}
          </p>
        )}

        {activeTab === 'live' && (
          <section id="panel-live" role="tabpanel" aria-labelledby="tab-live">
            <h2 className="section-heading">Ball feed</h2>
            {(loadingMatches || loadingBalls) && <p className="notice">Loading...</p>}
            {ballsError && (
              <p role="alert" className="notice notice--error">
                Error: {ballsError}
              </p>
            )}
            {!loadingMatches && !loadingBalls && !error && !ballsError && matches.length === 0 && (
              <p className="notice">No matches yet</p>
            )}
            {!loadingMatches &&
              !loadingBalls &&
              !error &&
              !ballsError &&
              matches.length > 0 &&
              scoreboard.feed.length === 0 && <p className="notice">No balls yet</p>}
            {scoreboard.feed.length > 0 && (
              <ol className="ball-feed">
                {scoreboard.feed.map((ball) => {
                  const kind = ballKind(ball);
                  const dotCls =
                    kind === 'wicket'
                      ? 'ball-dot ball-dot--wicket'
                      : kind === 'boundary'
                        ? 'ball-dot ball-dot--boundary'
                        : 'ball-dot';
                  const rowCls =
                    flashSeq === ball.seq
                      ? kind === 'wicket'
                        ? 'ball-row ball-row--flash-wicket'
                        : kind === 'boundary'
                          ? 'ball-row ball-row--flash-boundary'
                          : 'ball-row'
                      : 'ball-row';
                  return (
                    <li key={ball.seq} className={rowCls}>
                      <span className="ball-over">
                        {ball.over - 1}.{ball.ballInOver}
                      </span>
                      <span className={dotCls} aria-hidden="true">
                        {formatBallLabel(ball)}
                      </span>
                      <div className="ball-text">
                        <p className="ball-summary">{formatBallSummary(ball)}</p>
                        {ball.commentary && <p className="ball-comm">{ball.commentary}</p>}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        )}

        {activeTab === 'predict' && (
          <section id="panel-predict" role="tabpanel" aria-labelledby="tab-predict">
            <h2 className="section-heading">Runs in over {scoreboard.currentOverNumber + 1}</h2>
            <div className="form-stack">
              <div className="bucket-row" role="group" aria-label="Run bucket">
                {BUCKETS.map((b) => (
                  <button
                    key={b}
                    type="button"
                    className="bucket-btn"
                    aria-pressed={bucket === b}
                    onClick={() => setBucket(b)}
                  >
                    {b}
                  </button>
                ))}
              </div>
              <button type="button" className="primary-btn" disabled>
                Lock prediction
              </button>
              <p className="helper">Predictions open after sign-in.</p>
            </div>

            <div className="divider-section">
              <h2 className="section-heading">Leaderboard</h2>
              <table className="leader-table">
                <thead>
                  <tr>
                    <th scope="col">Rank</th>
                    <th scope="col">Fan</th>
                    <th scope="col">Pts</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td colSpan={3}>No scores yet</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        )}

        {activeTab === 'chat' && (
          <section id="panel-chat" role="tabpanel" aria-labelledby="tab-chat">
            <h2 className="section-heading">Chat</h2>
            <p className="notice">No messages yet</p>
            <div className="divider-section">
              <form className="form-stack" onSubmit={(e) => e.preventDefault()}>
                <div>
                  <label htmlFor="chat-input" className="field-label">
                    Message
                  </label>
                  <input
                    id="chat-input"
                    type="text"
                    className="text-input"
                    value={chatText}
                    onChange={(e) => setChatText(e.target.value)}
                    placeholder="Write a message"
                  />
                </div>
                <button type="submit" className="primary-btn" disabled>
                  Send
                </button>
                <p className="helper">Chat opens after sign-in.</p>
              </form>
            </div>
          </section>
        )}

        {activeTab === 'ask' && (
          <section id="panel-ask" role="tabpanel" aria-labelledby="tab-ask">
            <h2 className="section-heading">Ask</h2>
            <form className="form-stack" onSubmit={(e) => e.preventDefault()}>
              <div>
                <label htmlFor="ask-input" className="field-label">
                  Question
                </label>
                <input
                  id="ask-input"
                  type="text"
                  className="text-input"
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="Runs in over 1?"
                />
              </div>
              <button type="submit" className="primary-btn" disabled>
                Ask
              </button>
              <p className="helper">Stats Q&amp;A is not enabled yet.</p>
            </form>
          </section>
        )}
      </main>
    </div>
  );
}
