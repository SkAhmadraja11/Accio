import { useEffect, useState } from 'react';

interface LiveMatchSummary {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  status: string;
  cycle: number;
}

interface LiveScoreState {
  runs: number;
  wickets: number;
  overs: string;
  runRate: string;
  hasBalls: boolean;
}

interface HomePageProps {
  onWatchLive: (matchId: string) => void;
  onOpenAuth: (mode: 'login' | 'signup') => void;
}

function SafeImage({
  src,
  alt,
  className,
  lazy,
}: {
  src: string;
  alt: string;
  className: string;
  lazy: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return <div className={`${className} home-img-fallback`} aria-hidden="true" />;
  return (
    <img
      src={src}
      alt={alt}
      className={className}
      loading={lazy ? 'lazy' : 'eager'}
      decoding={lazy ? 'async' : 'sync'}
      onError={() => setFailed(true)}
    />
  );
}

export default function HomePage({ onWatchLive, onOpenAuth }: HomePageProps) {
  const [match, setMatch] = useState<LiveMatchSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [wsReconnecting, setWsReconnecting] = useState(false);
  const [score, setScore] = useState<LiveScoreState>({
    runs: 0,
    wickets: 0,
    overs: '0.0',
    runRate: '0.00',
    hasBalls: false,
  });

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetch('/api/matches')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { matches: LiveMatchSummary[] };
      })
      .then((data) => {
        if (!active) return;
        const demo = data.matches.find((m) => m.id === 'demo') ?? data.matches[0] ?? null;
        setMatch(demo);
      })
      .catch(() => {
        if (active) setError('Could not load live match.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [retryCount]);

  useEffect(() => {
    if (!match) return;
    let active = true;
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let latestSeq = 0;
    let currentCycle = match.cycle;
    let currentInnings = 1;
    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;

    const connect = () => {
      if (!active) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(
        `${proto}//${window.location.host}/ws?matchId=${encodeURIComponent(match.id)}&since=${latestSeq}`,
      );
      ws.onopen = () => {
        if (!active) return;
        attempt = 0;
        setWsReconnecting(false);
      };
      ws.onmessage = (evt) => {
        if (!active) return;
        try {
          const msg = JSON.parse(String(evt.data)) as {
            type: string;
            seq?: number;
            cycle?: number;
            innings?: number;
            runs?: number;
            extraRuns?: number;
            wicket?: boolean;
            legal?: boolean;
          };
          if (msg.type !== 'ball' || typeof msg.seq !== 'number') return;
          if (msg.seq <= latestSeq) return;
          latestSeq = msg.seq;

          if (msg.cycle !== currentCycle || msg.innings !== currentInnings) {
            currentCycle = msg.cycle ?? currentCycle;
            currentInnings = msg.innings ?? currentInnings;
            runs = 0;
            wickets = 0;
            legalBalls = 0;
          }
          runs += (msg.runs ?? 0) + (msg.extraRuns ?? 0);
          if (msg.wicket) wickets += 1;
          if (msg.legal) legalBalls += 1;

          setScore({
            runs,
            wickets,
            overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
            runRate: legalBalls > 0 ? ((runs * 6) / legalBalls).toFixed(2) : '0.00',
            hasBalls: true,
          });
        } catch {
          // ignore malformed WS message
        }
      };
      ws.onclose = () => {
        if (!active) return;
        setWsReconnecting(true);
        attempt += 1;
        const wait = Math.min(1000 * 2 ** Math.min(attempt, 5), 15000) + Math.random() * 400;
        timer = setTimeout(connect, wait);
      };
      ws.onerror = () => ws?.close();
    };

    connect();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, [match]);

  return (
    <div className="home">
      <section className="home-hero" aria-label="Krikbuzz Live">
        <SafeImage
          src="/images/hero-stadium.webp"
          alt="Cricket stadium pitch illuminated under floodlights at night"
          className="home-hero-img"
          lazy={false}
        />
        <div className="home-hero-overlay" />
        <div className="home-hero-content">
          <h1 className="home-hero-title">Every ball, the moment it happens.</h1>
          <button
            type="button"
            className="primary-btn"
            onClick={() => onWatchLive(match?.id || 'demo')}
          >
            Watch live
          </button>
        </div>
      </section>

      <main className="home-main">
        <section className="home-live-card" aria-label="Live match">
          {loading && (
            <div className="skel-group" role="status" aria-label="Loading live match">
              <div className="skel-line skel-line--short" />
              <div className="skel-row" />
            </div>
          )}

          {error && (
            <div role="alert" className="error-msg">
              <span>{error}</span>
              <button
                type="button"
                className="secondary-btn"
                onClick={() => setRetryCount((n) => n + 1)}
              >
                Try again
              </button>
            </div>
          )}

          {!loading && !error && !match && <p className="note">No live match yet</p>}

          {!loading && !error && match && (
            <div className="home-live-inner">
              <div>
                <p className="home-live-teams">
                  {match.teamA} v {match.teamB}
                </p>
                <p className="note">
                  {wsReconnecting
                    ? 'Reconnecting... score may be out of date'
                    : score.hasBalls
                      ? `Run rate ${score.runRate}`
                      : 'No balls yet'}
                </p>
              </div>
              <div className="home-live-score-wrap">
                <span className="home-live-score">
                  {score.runs}/{score.wickets}
                </span>
                <span className="home-live-overs">{score.overs} overs</span>
              </div>
              <button
                type="button"
                className="secondary-btn"
                onClick={() => onWatchLive(match.id)}
              >
                Open match
              </button>
            </div>
          )}
        </section>

        <section className="home-features" aria-label="Match features">
          <article className="home-row">
            <SafeImage
              src="/images/predict.webp"
              alt="Cricket stumps and bails on a turf pitch"
              className="home-row-img"
              lazy={true}
            />
            <div className="home-row-copy">
              <h2 className="home-row-title">Call the next over.</h2>
              <p className="home-row-text">Predict the runs and climb the leaderboard.</p>
            </div>
          </article>

          <article className="home-row home-row--flip">
            <SafeImage
              src="/images/crowd.webp"
              alt="Spectators watching a match from stadium stands"
              className="home-row-img"
              lazy={true}
            />
            <div className="home-row-copy">
              <h2 className="home-row-title">Watch it with the crowd.</h2>
              <p className="home-row-text">Chat with other fans during the match.</p>
            </div>
          </article>

          <article className="home-row">
            <SafeImage
              src="/images/scoreboard.webp"
              alt="Close-up of a cricket ground scoreboard display"
              className="home-row-img"
              lazy={true}
            />
            <div className="home-row-copy">
              <h2 className="home-row-title">Ask the match.</h2>
              <p className="home-row-text">Get answers from the live scorecard.</p>
            </div>
          </article>
        </section>
      </main>

      <footer className="home-footer">
        <div className="home-footer-inner">
          <div className="row-wrap">
            <button type="button" className="secondary-btn" onClick={() => onOpenAuth('login')}>
              Log in
            </button>
            <button type="button" className="primary-btn" onClick={() => onOpenAuth('signup')}>
              Sign up
            </button>
          </div>
          <p className="note">
            Photo credits: replace with photographer names and license notes for the four local
            files in public/images (hero-stadium.webp, predict.webp, crowd.webp, scoreboard.webp).
          </p>
        </div>
      </footer>
    </div>
  );
}
