import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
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
  cycle: number;
  oversPerInnings: number;
}

interface Ball {
  seq: number;
  matchId: string;
  cycleId?: string;
  cycle: number;
  innings: number;
  over: number;
  ball: number;
  ballInOver?: number;
  legal: boolean;
  runs: number;
  extraRuns: number;
  extras?: number;
  extraType: string | null;
  wicket: boolean;
  wicketType?: string | null;
  batter: string;
  bowler: string;
  commentary?: string | null;
  score?: {
    runs: number;
    wickets: number;
    overs: string;
    runRate: number;
  };
  createdAt?: string;
}

interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  exact: number;
  adjacent: number;
  predictions: number;
}

interface ChatMessage {
  id: string;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}

interface InningsSummary {
  cycle: number;
  innings: number;
  summary: string;
  highlights: string[];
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
const AUTH_KEY = 'krikbuzz:auth:v1';

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionInstance) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionInstance;
    webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function formatBallLabel(ball: Ball): string {
  if (ball.wicket) return 'W';
  if (!ball.legal) {
    if (ball.extraType === 'wide') return 'Wd';
    if (ball.extraType === 'noball') return 'Nb';
    return 'Ex';
  }
  const total = ball.runs + (ball.extraRuns ?? ball.extras ?? 0);
  return total === 0 ? '.' : String(total);
}

function ballKind(ball: Ball): 'wicket' | 'boundary' | 'normal' {
  if (ball.wicket) return 'wicket';
  if (ball.runs === 4 || ball.runs === 6) return 'boundary';
  return 'normal';
}

function formatBallSummary(ball: Ball): string {
  const extra = ball.extraRuns ?? ball.extras ?? 0;
  const total = ball.runs + extra;
  const outcome = ball.wicket
    ? ball.wicketType
      ? `Wicket (${ball.wicketType})`
      : 'Wicket'
    : !ball.legal
      ? `${ball.extraType ?? 'Extra'}, ${total}`
      : total === 0
        ? 'Dot ball'
        : `${total} run${total === 1 ? '' : 's'}`;
  return `${ball.bowler} to ${ball.batter}, ${outcome}`;
}

function loadStoredAuth(): { token: string; user: AuthUser } | null {
  try {
    const raw = localStorage.getItem(AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { token?: string; user?: AuthUser };
    if (typeof parsed.token === 'string' && parsed.user?.id) {
      return { token: parsed.token, user: parsed.user };
    }
    return null;
  } catch {
    return null;
  }
}

export default function App() {
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [selectedMatchId, setSelectedMatchId] = useState<string>('');
  const [balls, setBalls] = useState<Ball[]>([]);
  const [loadingMatches, setLoadingMatches] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wsState, setWsState] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [usingCachedScorecard, setUsingCachedScorecard] = useState(false);

  const [activeTab, setActiveTab] = useState<TabId>('live');
  const [flashSeq, setFlashSeq] = useState<number | null>(null);
  const prevTopSeqRef = useRef<number | null>(null);
  const lastSeqRef = useRef<number>(0);

  // Auth
  const [auth, setAuth] = useState<{ token: string; user: AuthUser } | null>(() => loadStoredAuth());
  const [authOpen, setAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);

  // Predict & Leaderboard
  const [bucket, setBucket] = useState<Bucket>('6-10');
  const [predStatus, setPredStatus] = useState<string | null>(null);
  const [predError, setPredError] = useState<string | null>(null);
  const [predBusy, setPredBusy] = useState(false);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [lbLoading, setLbLoading] = useState(false);
  const [lbError, setLbError] = useState<string | null>(null);

  // Chat
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatLoadError, setChatLoadError] = useState<string | null>(null);
  const [chatText, setChatText] = useState('');
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatBusy, setChatBusy] = useState(false);

  // Ask & Voice
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const speechSupported = useMemo(() => getSpeechRecognitionCtor() !== null, []);

  // Innings summary
  const [summary, setSummary] = useState<InningsSummary | null>(null);

  // Wicket push alerts
  const [pushStatus, setPushStatus] = useState<string | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const pushSupported =
    typeof window !== 'undefined' && 'Notification' in window && 'serviceWorker' in navigator;

  const tabRefs = useRef<Record<TabId, HTMLButtonElement | null>>({
    live: null,
    predict: null,
    chat: null,
    ask: null,
  });

  const fetchLeaderboard = useCallback(async (matchId: string) => {
    setLbLoading(true);
    setLbError(null);
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { leaderboard: LeaderboardEntry[] };
      setLeaderboard(data.leaderboard);
    } catch (err: unknown) {
      setLbError(err instanceof Error ? err.message : 'Unable to load leaderboard');
    } finally {
      setLbLoading(false);
    }
  }, []);

  const fetchChat = useCallback(async (matchId: string) => {
    setChatLoading(true);
    setChatLoadError(null);
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(matchId)}/chat`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { messages: ChatMessage[] };
      setMessages(data.messages);
    } catch (err: unknown) {
      setChatLoadError(err instanceof Error ? err.message : 'Unable to load chat');
    } finally {
      setChatLoading(false);
    }
  }, []);

  const fetchSummary = useCallback(async (matchId: string) => {
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(matchId)}/summary`);
      if (!res.ok) return;
      const data = (await res.json()) as { summary: InningsSummary | null };
      setSummary(data.summary);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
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
        saveLastMatches(data.matches, new Date().toISOString());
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

  // Load initial REST snapshot + connect WS with reconnect backoff + jitter
  useEffect(() => {
    if (!selectedMatchId) return;
    let active = true;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    lastSeqRef.current = 0;
    prevTopSeqRef.current = null;
    setBalls([]);
    setMessages([]);
    setLeaderboard([]);
    setSummary(null);

    const mergeBall = (incoming: Ball) => {
      if (incoming.seq > lastSeqRef.current) lastSeqRef.current = incoming.seq;
      setBalls((prev) => {
        if (prev.some((b) => b.seq === incoming.seq)) return prev;
        const next = [...prev, incoming].sort((a, b) => a.seq - b.seq);
        const now = new Date().toISOString();
        saveLastScorecard(selectedMatchId, next.slice(-240), now);
        setLastUpdated(now);
        setUsingCachedScorecard(false);
        return next;
      });
      const isHighlight = incoming.wicket || incoming.runs === 4 || incoming.runs === 6;
      if (prevTopSeqRef.current !== null && incoming.seq > prevTopSeqRef.current && isHighlight) {
        setFlashSeq(incoming.seq);
      }
      if (prevTopSeqRef.current === null || incoming.seq > prevTopSeqRef.current) {
        prevTopSeqRef.current = incoming.seq;
      }
    };

    const cached = loadLastScorecard<Ball>(selectedMatchId);
    if (cached && !navigator.onLine) {
      setBalls(cached.balls);
      setLastUpdated(cached.updatedAt);
      setUsingCachedScorecard(true);
    }

    void fetchLeaderboard(selectedMatchId);
    void fetchChat(selectedMatchId);
    void fetchSummary(selectedMatchId);

    const connect = () => {
      if (!active) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const since = lastSeqRef.current;
      const url = `${proto}//${window.location.host}/ws?matchId=${encodeURIComponent(selectedMatchId)}&since=${since}`;
      setWsState(attempt === 0 ? 'connecting' : 'reconnecting');

      ws = new WebSocket(url);
      ws.onopen = () => {
        if (!active) return;
        attempt = 0;
        setWsState('live');
        setIsOffline(false);
      };
      ws.onmessage = (evt) => {
        if (!active) return;
        try {
          const msg = JSON.parse(String(evt.data)) as
            | ({ type: 'ball' } & Ball)
            | { type: 'commentary'; seq: number; text: string }
            | ({ type: 'chat' } & ChatMessage)
            | { type: 'leaderboard' }
            | ({ type: 'summary' } & InningsSummary);

          if (msg.type === 'ball') {
            mergeBall(msg);
          } else if (msg.type === 'commentary') {
            setBalls((prev) =>
              prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.text } : b)),
            );
          } else if (msg.type === 'chat') {
            setMessages((prev) =>
              prev.some((m) => m.id === msg.id) ? prev : [...prev.slice(-99), msg],
            );
          } else if (msg.type === 'leaderboard') {
            void fetchLeaderboard(selectedMatchId);
          } else if (msg.type === 'summary') {
            setSummary({
              cycle: msg.cycle,
              innings: msg.innings,
              summary: msg.summary,
              highlights: msg.highlights,
            });
          }
        } catch {
          // ignore malformed WS message
        }
      };
      ws.onclose = () => {
        if (!active) return;
        setWsState('reconnecting');
        const cachedNow = loadLastScorecard<Ball>(selectedMatchId);
        if (cachedNow && !navigator.onLine) {
          setBalls((prev) => (prev.length > 0 ? prev : cachedNow.balls));
          setLastUpdated(cachedNow.updatedAt);
          setUsingCachedScorecard(true);
          setIsOffline(true);
        }
        attempt += 1;
        const base = Math.min(1000 * 2 ** Math.min(attempt, 5), 15000);
        const jitter = Math.random() * 500;
        retryTimer = setTimeout(connect, base + jitter);
      };
      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }, [selectedMatchId, fetchLeaderboard, fetchChat, fetchSummary]);

  const selectedMatch = matches.find((m) => m.id === selectedMatchId) ?? null;

  const scoreboard = useMemo(() => {
    const latestCycle =
      balls.length > 0 ? balls[balls.length - 1].cycle : selectedMatch?.cycle ?? 1;
    const cycleBalls = balls.filter((b) => b.cycle === latestCycle);
    const latestInnings =
      cycleBalls.length > 0 ? cycleBalls[cycleBalls.length - 1].innings : 1;
    const inningsBalls = cycleBalls.filter((b) => b.innings === latestInnings);

    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;
    for (const b of inningsBalls) {
      runs += b.runs + (b.extraRuns ?? b.extras ?? 0);
      if (b.wicket) wickets += 1;
      if (b.legal) legalBalls += 1;
    }

    const completedOvers = Math.floor(legalBalls / 6);
    const ballsInOver = legalBalls % 6;
    const overs = `${completedOvers}.${ballsInOver}`;
    const runRate = legalBalls > 0 ? ((runs * 6) / legalBalls).toFixed(2) : '0.00';

    const currentOverNumber =
      inningsBalls.length > 0 ? inningsBalls[inningsBalls.length - 1].over : 1;
    const currentOverBalls = inningsBalls.filter((b) => b.over === currentOverNumber);

    const nextPredictOver =
      inningsBalls.length === 0
        ? 1
        : legalBalls % 6 === 0 && legalBalls > 0
          ? completedOvers + 1
          : completedOvers + 2;

    return {
      runs,
      wickets,
      overs,
      runRate,
      cycle: latestCycle,
      innings: latestInnings,
      currentOverNumber,
      currentOverBalls,
      nextPredictOver,
      feed: [...inningsBalls].reverse(),
    };
  }, [balls, selectedMatch]);

  const scoreAnnouncement = selectedMatch
    ? `${selectedMatch.teamA} vs ${selectedMatch.teamB}: ${scoreboard.runs} for ${scoreboard.wickets} in ${scoreboard.overs} overs, run rate ${scoreboard.runRate}`
    : '';

  const statusText = isOffline || usingCachedScorecard
    ? 'Offline'
    : wsState === 'reconnecting'
      ? 'Reconnecting...'
      : loadingMatches || wsState === 'connecting'
        ? 'Loading...'
        : 'Live';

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

  async function handleAuthSubmit(e: FormEvent) {
    e.preventDefault();
    setAuthError(null);
    setAuthBusy(true);
    try {
      const endpoint = authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const payload =
        authMode === 'signup'
          ? { email: authEmail, password: authPassword, name: authName }
          : { email: authEmail, password: authPassword };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { token?: string; user?: AuthUser; error?: string };
      if (!res.ok || !data.token || !data.user) {
        setAuthError(data.error || 'Authentication failed');
        return;
      }
      const next = { token: data.token, user: data.user };
      setAuth(next);
      localStorage.setItem(AUTH_KEY, JSON.stringify(next));
      setAuthOpen(false);
      setAuthPassword('');
    } catch {
      setAuthError('Network error');
    } finally {
      setAuthBusy(false);
    }
  }

  function handleLogout() {
    setAuth(null);
    localStorage.removeItem(AUTH_KEY);
  }

  function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const buf = new ArrayBuffer(raw.length);
    const output = new Uint8Array(buf);
    for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
    return output;
  }

  async function handleEnableWicketAlerts() {
    if (!auth) {
      setAuthOpen(true);
      setPushStatus('Sign in to enable alerts.');
      return;
    }
    setPushBusy(true);
    setPushStatus(null);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setPushStatus('Alerts blocked in browser.');
        return;
      }
      const keyRes = await fetch('/api/push/public-key');
      const { publicKey } = (await keyRes.json()) as { publicKey: string | null };
      if (!publicKey) {
        setPushStatus('Push key not configured.');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      const saveRes = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify(sub.toJSON()),
      });
      setPushStatus(saveRes.ok ? 'Wicket alerts on.' : 'Could not save subscription.');
    } catch {
      setPushStatus('Could not enable alerts.');
    } finally {
      setPushBusy(false);
    }
  }

  async function handleLockPrediction() {
    if (!auth || !selectedMatchId) return;
    setPredBusy(true);
    setPredError(null);
    setPredStatus(null);
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(selectedMatchId)}/predictions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          innings: scoreboard.innings,
          over: scoreboard.nextPredictOver,
          bucket,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setPredError(data.error || 'Could not lock prediction');
        return;
      }
      setPredStatus(`Locked ${bucket} for over ${scoreboard.nextPredictOver}.`);
      void fetchLeaderboard(selectedMatchId);
    } catch {
      setPredError('Network error');
    } finally {
      setPredBusy(false);
    }
  }

  async function handleChatSubmit(e: FormEvent) {
    e.preventDefault();
    if (!auth || !selectedMatchId || !chatText.trim()) return;
    setChatBusy(true);
    setChatError(null);
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(selectedMatchId)}/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({ text: chatText.trim() }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setChatError(data.error || 'Message failed');
        return;
      }
      setChatText('');
    } catch {
      setChatError('Network error');
    } finally {
      setChatBusy(false);
    }
  }

  async function submitAsk(q: string) {
    if (!selectedMatchId || !q.trim()) return;
    setAskBusy(true);
    setAskError(null);
    setAnswer(null);
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(selectedMatchId)}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q.trim() }),
      });
      const data = (await res.json()) as { answer?: string; error?: string };
      if (!res.ok) {
        setAskError(data.error || 'Unable to answer');
        return;
      }
      setAnswer(data.answer ?? '');
    } catch {
      setAskError('Network error');
    } finally {
      setAskBusy(false);
    }
  }

  function handleVoiceAsk() {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor || listening) return;
    const rec = new Ctor();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    setListening(true);
    rec.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript?.trim();
      if (transcript) {
        setQuestion(transcript);
        void submitAsk(transcript);
      }
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    rec.start();
  }

  return (
    <div className="app">
      <header className="scoreboard">
        <div className="scoreboard-inner">
          <div className="scoreboard-top">
            <h1 className="match-name">
              {selectedMatch ? `${selectedMatch.teamA} vs ${selectedMatch.teamB}` : 'Krikbuzz Live'}
            </h1>
            <div className="header-actions">
              {statusText && <span className="conn-status">{statusText}</span>}
              {pushSupported && (
                <button
                  type="button"
                  className="link-btn"
                  disabled={pushBusy}
                  onClick={() => void handleEnableWicketAlerts()}
                >
                  Wicket alerts
                </button>
              )}
              {auth ? (
                <button type="button" className="link-btn" onClick={handleLogout}>
                  Sign out
                </button>
              ) : (
                <button type="button" className="link-btn" onClick={() => setAuthOpen((v) => !v)}>
                  Log in
                </button>
              )}
            </div>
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

      {pushStatus && (
        <div role="status" className="offline-banner">
          {pushStatus}
        </div>
      )}

      {authOpen && !auth && (
        <section className="content auth-bar" aria-label="Account">
          <form className="form-stack" onSubmit={handleAuthSubmit}>
            <div className="auth-switch">
              <button
                type="button"
                className="bucket-btn"
                aria-pressed={authMode === 'login'}
                onClick={() => setAuthMode('login')}
              >
                Log in
              </button>
              <button
                type="button"
                className="bucket-btn"
                aria-pressed={authMode === 'signup'}
                onClick={() => setAuthMode('signup')}
              >
                Sign up
              </button>
            </div>
            {authMode === 'signup' && (
              <div>
                <label htmlFor="auth-name" className="field-label">
                  Name
                </label>
                <input
                  id="auth-name"
                  className="text-input"
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                  required
                />
              </div>
            )}
            <div>
              <label htmlFor="auth-email" className="field-label">
                Email
              </label>
              <input
                id="auth-email"
                type="email"
                className="text-input"
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                required
              />
            </div>
            <div>
              <label htmlFor="auth-password" className="field-label">
                Password
              </label>
              <input
                id="auth-password"
                type="password"
                className="text-input"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                minLength={6}
                required
              />
            </div>
            {authError && (
              <p role="alert" className="notice notice--error">
                Error: {authError}
              </p>
            )}
            <button type="submit" className="primary-btn" disabled={authBusy}>
              {authMode === 'signup' ? 'Create account' : 'Log in'}
            </button>
          </form>
        </section>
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
            {summary && (
              <div className="summary-strip" aria-label="Innings summary">
                <h2 className="section-heading">Innings {summary.innings} summary</h2>
                <p className="ball-summary">{summary.summary}</p>
                <ul className="summary-list">
                  {summary.highlights.map((h, i) => (
                    <li key={i}>{h}</li>
                  ))}
                </ul>
              </div>
            )}

            <h2 className="section-heading">Ball feed</h2>
            {loadingMatches && <p className="notice">Loading...</p>}
            {!loadingMatches && !error && matches.length === 0 && (
              <p className="notice">No matches yet</p>
            )}
            {!loadingMatches && !error && matches.length > 0 && scoreboard.feed.length === 0 && (
              <p className="notice">No balls yet</p>
            )}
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
                        {ball.over - 1}.{ball.ball ?? ball.ballInOver ?? 1}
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
            <h2 className="section-heading">Runs in over {scoreboard.nextPredictOver}</h2>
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
              <button
                type="button"
                className="primary-btn"
                disabled={!auth || predBusy}
                onClick={handleLockPrediction}
              >
                Lock prediction
              </button>
              {!auth && <p className="helper">Sign in to lock a prediction.</p>}
              {predStatus && (
                <p role="status" className="helper">
                  {predStatus}
                </p>
              )}
              {predError && (
                <p role="alert" className="notice notice--error">
                  Error: {predError}
                </p>
              )}
            </div>

            <div className="divider-section">
              <h2 className="section-heading">Leaderboard</h2>
              {lbLoading && <p className="notice">Loading...</p>}
              {lbError && (
                <p role="alert" className="notice notice--error">
                  Error: {lbError}
                </p>
              )}
              {!lbLoading && !lbError && (
                <table className="leader-table">
                  <thead>
                    <tr>
                      <th scope="col">Rank</th>
                      <th scope="col">Fan</th>
                      <th scope="col">Pts</th>
                    </tr>
                  </thead>
                  <tbody>
                    {leaderboard.length === 0 ? (
                      <tr>
                        <td colSpan={3}>No scores yet</td>
                      </tr>
                    ) : (
                      leaderboard.map((row) => (
                        <tr key={row.userId}>
                          <td>{row.rank}</td>
                          <td>{row.name}</td>
                          <td>{row.points}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        )}

        {activeTab === 'chat' && (
          <section id="panel-chat" role="tabpanel" aria-labelledby="tab-chat">
            <h2 className="section-heading">Chat</h2>
            {chatLoading && <p className="notice">Loading...</p>}
            {chatLoadError && (
              <p role="alert" className="notice notice--error">
                Error: {chatLoadError}
              </p>
            )}
            {!chatLoading && !chatLoadError && messages.length === 0 && (
              <p className="notice">No messages yet</p>
            )}
            {messages.length > 0 && (
              <ul className="ball-feed">
                {messages.map((m) => (
                  <li key={m.id} className="chat-row">
                    <p className="ball-summary">{m.name}</p>
                    <p className="ball-comm">{m.text}</p>
                  </li>
                ))}
              </ul>
            )}
            <div className="divider-section">
              <form className="form-stack" onSubmit={handleChatSubmit}>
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
                    maxLength={500}
                  />
                </div>
                {chatError && (
                  <p role="alert" className="notice notice--error">
                    Error: {chatError}
                  </p>
                )}
                <button type="submit" className="primary-btn" disabled={!auth || chatBusy}>
                  Send
                </button>
                {!auth && <p className="helper">Sign in to post in chat.</p>}
              </form>
            </div>
          </section>
        )}

        {activeTab === 'ask' && (
          <section id="panel-ask" role="tabpanel" aria-labelledby="tab-ask">
            <h2 className="section-heading">Ask</h2>
            <form
              className="form-stack"
              onSubmit={(e) => {
                e.preventDefault();
                void submitAsk(question);
              }}
            >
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
                  placeholder="Top scorer?"
                />
              </div>
              <div className="ask-actions">
                <button type="submit" className="primary-btn" disabled={askBusy}>
                  Ask
                </button>
                {speechSupported && (
                  <button
                    type="button"
                    className="bucket-btn"
                    onClick={handleVoiceAsk}
                    disabled={askBusy}
                  >
                    {listening ? 'Listening...' : 'Mic'}
                  </button>
                )}
              </div>
              {askError && (
                <p role="alert" className="notice notice--error">
                  Error: {askError}
                </p>
              )}
              {answer && (
                <p role="status" className="ask-answer">
                  {answer}
                </p>
              )}
            </form>
          </section>
        )}
      </main>
    </div>
  );
}
