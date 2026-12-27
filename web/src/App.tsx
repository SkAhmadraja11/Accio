import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import HomePage from './HomePage';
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

interface AskEntry {
  id: number;
  question: string;
  answer: string;
}

type MobileTabId = 'live' | 'predict' | 'chat' | 'ask';
type SideTabId = 'predict' | 'chat' | 'ask';
type Bucket = '0-5' | '6-10' | '11+';

const MOBILE_TABS: Array<{ id: MobileTabId; label: string }> = [
  { id: 'live', label: 'Live' },
  { id: 'predict', label: 'Predict' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
];

const SIDE_TABS: Array<{ id: SideTabId; label: string }> = [
  { id: 'predict', label: 'Predict' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
];

const BUCKETS: Bucket[] = ['0-5', '6-10', '11+'];
const EXAMPLE_QUESTIONS = [
  'What is the score?',
  'Who is the top scorer?',
  'Runs in over 1?',
];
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

function ballCircleClass(ball: Ball, isNew: boolean): string {
  const kind = ballKind(ball);
  const base =
    kind === 'wicket'
      ? 'ball-circle ball-circle--wicket'
      : kind === 'boundary'
        ? 'ball-circle ball-circle--boundary'
        : 'ball-circle';
  return isNew ? `${base} ball-circle--enter` : base;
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

function matchIdFromPath(pathname: string): string | null {
  const m = pathname.match(/^\/match\/([^/]+)\/?$/);
  return m ? decodeURIComponent(m[1]) : null;
}

function formatChatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(d);
}

export default function App() {
  const [pathname, setPathname] = useState<string>(() =>
    typeof window !== 'undefined' ? window.location.pathname : '/',
  );
  const routeMatchId = matchIdFromPath(pathname);
  const isHome = pathname === '/';
  const isNotFound = !isHome && routeMatchId === null;

  const navigate = useCallback((to: string) => {
    window.history.pushState({}, '', to);
    setPathname(to);
  }, []);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [selectedMatchId, setSelectedMatchId] = useState<string>(() => routeMatchId ?? '');
  const [balls, setBalls] = useState<Ball[]>([]);
  const [loadingMatches, setLoadingMatches] = useState(true);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [wsState, setWsState] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [usingCachedScorecard, setUsingCachedScorecard] = useState(false);

  const [activeTab, setActiveTab] = useState<MobileTabId>('live');
  const [sideTab, setSideTab] = useState<SideTabId>('predict');
  const [latestBallSeq, setLatestBallSeq] = useState<number | null>(null);
  const [boardFlash, setBoardFlash] = useState<'wicket' | 'boundary' | null>(null);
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
  const [showPassword, setShowPassword] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [newBallsCount, setNewBallsCount] = useState(0);
  const chatScrollRef = useRef<HTMLUListElement | null>(null);
  const chatStickBottomRef = useRef(true);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // Predict & Leaderboard
  const [bucket, setBucket] = useState<Bucket>('6-10');
  const [lockedPred, setLockedPred] = useState<{
    cycle: number;
    innings: number;
    over: number;
    bucket: Bucket;
  } | null>(null);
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
  const [answers, setAnswers] = useState<AskEntry[]>([]);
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

  const mobileTabRefs = useRef<Record<MobileTabId, HTMLButtonElement | null>>({
    live: null,
    predict: null,
    chat: null,
    ask: null,
  });
  const sideTabRefs = useRef<Record<SideTabId, HTMLButtonElement | null>>({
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
    } catch {
      setLbError('Could not load leaderboard.');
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
    } catch {
      setChatLoadError('Could not load chat.');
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
    if (routeMatchId) setSelectedMatchId(routeMatchId);
  }, [routeMatchId]);

  useEffect(() => {
    if (isHome || isNotFound) return;
    let active = true;
    setLoadingMatches(true);
    setMatchError(null);
    fetch('/api/matches')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { matches: MatchSummary[] };
      })
      .then((data) => {
        if (!active) return;
        saveLastMatches(data.matches, new Date().toISOString());
        setMatches(data.matches);
        setMatchError(null);
        setIsOffline(false);
        if (data.matches.length > 0) {
          setSelectedMatchId((prev) => prev || data.matches[0].id);
        }
      })
      .catch(() => {
        if (!active) return;
        const cached = loadLastMatches<MatchSummary>();
        if (cached && cached.matches.length > 0) {
          setMatches(cached.matches);
          setSelectedMatchId((prev) => prev || cached.matches[0].id);
          setLastUpdated(cached.updatedAt);
          setUsingCachedScorecard(true);
          setIsOffline(true);
          setMatchError(null);
        } else {
          setMatchError('Could not load matches.');
        }
      })
      .finally(() => {
        if (active) setLoadingMatches(false);
      });
    return () => {
      active = false;
    };
  }, [reloadKey]);

  useEffect(() => {
    if (isHome || isNotFound || !selectedMatchId) return;
    let active = true;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let flashTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    lastSeqRef.current = 0;
    prevTopSeqRef.current = null;
    setBalls([]);
    setMessages([]);
    setLeaderboard([]);
    setSummary(null);
    setLockedPred(null);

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
      if (prevTopSeqRef.current !== null && incoming.seq > prevTopSeqRef.current) {
        setLatestBallSeq(incoming.seq);
        if (typeof window !== 'undefined' && window.scrollY > 240) {
          setNewBallsCount((c) => c + 1);
        }
        const kind = ballKind(incoming);
        if (kind === 'wicket' || kind === 'boundary') {
          setBoardFlash(kind);
          if (flashTimer) clearTimeout(flashTimer);
          flashTimer = setTimeout(() => setBoardFlash(null), 650);
        }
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
      if (flashTimer) clearTimeout(flashTimer);
      ws?.close();
    };
  }, [selectedMatchId, reloadKey, fetchLeaderboard, fetchChat, fetchSummary]);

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
    const batterMap = new Map<string, { runs: number; balls: number }>();
    const bowlerMap = new Map<string, { wickets: number; runs: number }>();
    const overGroupsMap = new Map<number, { over: number; totalRuns: number; balls: Ball[] }>();

    for (const b of inningsBalls) {
      const extra = b.extraRuns ?? b.extras ?? 0;
      runs += b.runs + extra;
      if (b.wicket) wickets += 1;
      if (b.legal) legalBalls += 1;

      const bat = batterMap.get(b.batter) ?? { runs: 0, balls: 0 };
      bat.runs += b.runs;
      if (b.legal) bat.balls += 1;
      batterMap.set(b.batter, bat);

      const bowl = bowlerMap.get(b.bowler) ?? { wickets: 0, runs: 0 };
      if (b.wicket) bowl.wickets += 1;
      bowl.runs += b.runs + extra;
      bowlerMap.set(b.bowler, bowl);

      const group = overGroupsMap.get(b.over) ?? { over: b.over, totalRuns: 0, balls: [] };
      group.totalRuns += b.runs + extra;
      group.balls.push(b);
      overGroupsMap.set(b.over, group);
    }

    const completedOvers = Math.floor(legalBalls / 6);
    const ballsInOver = legalBalls % 6;
    const overs = `${completedOvers}.${ballsInOver}`;
    const runRate = legalBalls > 0 ? ((runs * 6) / legalBalls).toFixed(2) : '0.00';

    const lastBall = inningsBalls[inningsBalls.length - 1] ?? null;
    const activeBatter = lastBall
      ? { name: lastBall.batter, ...(batterMap.get(lastBall.batter) ?? { runs: 0, balls: 0 }) }
      : null;
    const activeBowler = lastBall
      ? { name: lastBall.bowler, ...(bowlerMap.get(lastBall.bowler) ?? { wickets: 0, runs: 0 }) }
      : null;

    const currentOverNumber = lastBall ? lastBall.over : 1;
    const currentOverBalls = inningsBalls.filter((b) => b.over === currentOverNumber);

    const overGroups = [...overGroupsMap.values()]
      .sort((a, b) => b.over - a.over)
      .map((g) => ({
        ...g,
        wickets: g.balls.filter((b) => b.wicket).length,
        fours: g.balls.filter((b) => b.runs === 4).length,
        sixes: g.balls.filter((b) => b.runs === 6).length,
        balls: [...g.balls].reverse(),
      }));

    const nextPredictOver =
      inningsBalls.length === 0
        ? 1
        : legalBalls % 6 === 0 && legalBalls > 0
          ? completedOvers + 1
          : completedOvers + 2;

    const ballsUntilLock = inningsBalls.length === 0 ? 0 : (6 - ballsInOver) % 6;

    return {
      runs,
      wickets,
      overs,
      runRate,
      cycle: latestCycle,
      innings: latestInnings,
      activeBatter,
      activeBowler,
      currentOverNumber,
      currentOverBalls,
      overGroups,
      nextPredictOver,
      ballsUntilLock,
      hasBalls: inningsBalls.length > 0,
    };
  }, [balls, selectedMatch]);

  useEffect(() => {
    if (isHome) {
      document.title = 'Krikbuzz Live';
    } else if (isNotFound) {
      document.title = 'Page not found — Krikbuzz Live';
    } else if (selectedMatch) {
      document.title = `${scoreboard.runs}/${scoreboard.wickets} · ${selectedMatch.teamA} v ${selectedMatch.teamB} — Krikbuzz Live`;
    } else {
      document.title = 'Match — Krikbuzz Live';
    }
  }, [isHome, isNotFound, selectedMatch, scoreboard.runs, scoreboard.wickets]);

  useEffect(() => {
    const onScroll = () => {
      if (window.scrollY < 160) setNewBallsCount(0);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    const el = chatScrollRef.current;
    if (el && chatStickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length]);

  const myLbEntry = auth ? leaderboard.find((r) => r.userId === auth.user.id) ?? null : null;
  const lockedIsCurrent =
    lockedPred !== null &&
    lockedPred.cycle === scoreboard.cycle &&
    lockedPred.innings === scoreboard.innings;
  const lockedOverFinished =
    lockedIsCurrent &&
    lockedPred !== null &&
    scoreboard.overGroups.some(
      (g) => g.over === lockedPred.over && g.balls.filter((b) => b.legal).length >= 6,
    );

  const scoreAnnouncement = selectedMatch
    ? `${selectedMatch.teamA} v ${selectedMatch.teamB}: ${scoreboard.runs} for ${scoreboard.wickets}, ${scoreboard.overs} overs, run rate ${scoreboard.runRate}`
    : '';

  const statusText = isOffline || usingCachedScorecard || wsState === 'reconnecting'
    ? 'Reconnecting'
    : loadingMatches || wsState === 'connecting'
      ? 'Loading'
      : 'Live';

  function handleMobileTabKey(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % MOBILE_TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + MOBILE_TABS.length) % MOBILE_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = MOBILE_TABS.length - 1;
    else return;
    e.preventDefault();
    const nextTab = MOBILE_TABS[nextIdx].id;
    setActiveTab(nextTab);
    if (nextTab !== 'live') setSideTab(nextTab);
    mobileTabRefs.current[nextTab]?.focus();
  }

  function handleSideTabKey(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % SIDE_TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + SIDE_TABS.length) % SIDE_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = SIDE_TABS.length - 1;
    else return;
    e.preventDefault();
    const nextTab = SIDE_TABS[nextIdx].id;
    setSideTab(nextTab);
    setActiveTab(nextTab);
    sideTabRefs.current[nextTab]?.focus();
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
        setAuthError(data.error || 'Could not sign in.');
        return;
      }
      const next = { token: data.token, user: data.user };
      setAuth(next);
      localStorage.setItem(AUTH_KEY, JSON.stringify(next));
      setAuthOpen(false);
      setAuthPassword('');
      setShowPassword(false);
      showToast(`Signed in as ${data.user.name}.`);
    } catch {
      setAuthError('Could not reach the server.');
    } finally {
      setAuthBusy(false);
    }
  }

  function handleLogout() {
    setAuth(null);
    setProfileOpen(false);
    localStorage.removeItem(AUTH_KEY);
    showToast('Logged out.');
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
      setPushStatus('Log in to turn on wicket alerts.');
      return;
    }
    setPushBusy(true);
    setPushStatus(null);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setPushStatus('Notifications blocked in browser.');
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
    try {
      const targetOver = scoreboard.nextPredictOver;
      const res = await fetch(`/api/matches/${encodeURIComponent(selectedMatchId)}/predictions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`,
        },
        body: JSON.stringify({
          innings: scoreboard.innings,
          over: targetOver,
          bucket,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        setPredError(data.error || 'Could not lock prediction.');
        return;
      }
      setLockedPred({
        cycle: scoreboard.cycle,
        innings: scoreboard.innings,
        over: targetOver,
        bucket,
      });
      showToast(`Prediction locked: ${bucket} for over ${targetOver}.`);
      void fetchLeaderboard(selectedMatchId);
    } catch {
      setPredError('Could not reach the server.');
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
        if (res.status === 429) {
          setChatError('Too many messages. Wait 10 seconds before sending again.');
        } else if (res.status === 422) {
          setChatError('Message blocked for abusive language.');
        } else {
          setChatError(data.error || 'Message could not be sent.');
        }
        return;
      }
      setChatText('');
    } catch {
      setChatError('Could not reach the server.');
    } finally {
      setChatBusy(false);
    }
  }

  async function submitAsk(q: string) {
    const trimmed = q.trim();
    if (!selectedMatchId || !trimmed) return;
    setAskBusy(true);
    setAskError(null);
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(selectedMatchId)}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: trimmed }),
      });
      const data = (await res.json()) as { answer?: string; error?: string };
      if (!res.ok) {
        setAskError(data.error || 'Could not get an answer.');
        return;
      }
      setAnswers((prev) => [{ id: Date.now(), question: trimmed, answer: data.answer ?? '' }, ...prev]);
      setQuestion('');
    } catch {
      setAskError('Could not reach the server.');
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

  const boardClass =
    boardFlash === 'wicket'
      ? 'board board--flash-wicket'
      : boardFlash === 'boundary'
        ? 'board board--flash-boundary'
        : 'board';

  const currentSideActive: SideTabId = activeTab === 'live' ? sideTab : activeTab;

  const toastEl = toast ? (
    <div role="status" className="toast">
      <span>{toast}</span>
      <button type="button" className="toast-close" onClick={() => setToast(null)}>
        Dismiss
      </button>
    </div>
  ) : null;

  if (isNotFound) {
    return (
      <div className="app">
        <main className="not-found">
          <h1 className="section-title">Page not found</h1>
          <p className="note">That match or page does not exist.</p>
          <button type="button" className="primary-btn" onClick={() => navigate('/')}>
            Go home
          </button>
        </main>
        {toastEl}
      </div>
    );
  }

  if (isHome) {
    return (
      <div className="app">
        {authOpen && !auth && (
          <section className="auth-sheet" aria-label="Account">
            <form className="stack" onSubmit={handleAuthSubmit}>
              <div className="row-wrap">
                <button
                  type="button"
                  className="choice-btn"
                  aria-pressed={authMode === 'login'}
                  onClick={() => setAuthMode('login')}
                >
                  Log in
                </button>
                <button
                  type="button"
                  className="choice-btn"
                  aria-pressed={authMode === 'signup'}
                  onClick={() => setAuthMode('signup')}
                >
                  Sign up
                </button>
                <button type="button" className="secondary-btn" onClick={() => setAuthOpen(false)}>
                  Close
                </button>
              </div>
              {authMode === 'signup' && (
                <div>
                  <label htmlFor="home-auth-name" className="field-label">
                    Name
                  </label>
                  <input
                    id="home-auth-name"
                    className="text-input"
                    value={authName}
                    onChange={(e) => setAuthName(e.target.value)}
                    required
                  />
                </div>
              )}
              <div>
                <label htmlFor="home-auth-email" className="field-label">
                  Email
                </label>
                <input
                  id="home-auth-email"
                  type="email"
                  className="text-input"
                  value={authEmail}
                  onChange={(e) => setAuthEmail(e.target.value)}
                  required
                />
              </div>
              <div>
                <label htmlFor="home-auth-password" className="field-label">
                  Password
                </label>
                <div className="password-row">
                  <input
                    id="home-auth-password"
                    type={showPassword ? 'text' : 'password'}
                    className="text-input"
                    value={authPassword}
                    onChange={(e) => setAuthPassword(e.target.value)}
                    minLength={6}
                    required
                  />
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>
              {authError && (
                <p role="alert" className="error-msg">
                  {authError}
                </p>
              )}
              <button type="submit" className="primary-btn" disabled={authBusy}>
                {authBusy ? 'Sending...' : authMode === 'signup' ? 'Sign up' : 'Log in'}
              </button>
            </form>
          </section>
        )}
        <HomePage
          onWatchLive={(id) => navigate(`/match/${encodeURIComponent(id)}`)}
          onOpenAuth={(mode) => {
            setAuthMode(mode);
            setAuthOpen(true);
            window.scrollTo({ top: 0 });
          }}
        />
        {toastEl}
      </div>
    );
  }

  return (
    <div className="app">
      <header className={boardClass}>
        <div className="board-inner">
          <div className="board-top">
            <div className="row-wrap" style={{ alignItems: 'center' }}>
              <button type="button" className="board-btn" onClick={() => navigate('/')}>
                Home
              </button>
              <h1 className="match-title">
                {selectedMatch ? `${selectedMatch.teamA} v ${selectedMatch.teamB}` : 'Krikbuzz Live'}
              </h1>
            </div>
            <div className="board-top-right">
              <span className="status-label">{statusText}</span>
              {pushSupported && (
                <button
                  type="button"
                  className="board-btn"
                  disabled={pushBusy}
                  onClick={() => void handleEnableWicketAlerts()}
                >
                  Wicket alerts
                </button>
              )}
              {auth ? (
                <div className="profile-wrap">
                  <button
                    type="button"
                    className="board-btn"
                    aria-expanded={profileOpen}
                    onClick={() => setProfileOpen((v) => !v)}
                  >
                    {auth.user.name}
                  </button>
                  {profileOpen && (
                    <div className="profile-menu" role="menu">
                      <p className="profile-name">{auth.user.name}</p>
                      <p className="profile-email">{auth.user.email}</p>
                      <button type="button" className="secondary-btn" onClick={handleLogout}>
                        Log out
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <button type="button" className="board-btn" onClick={() => setAuthOpen((v) => !v)}>
                  Log in
                </button>
              )}
            </div>
          </div>

          <div className="board-score-row" aria-label="Score">
            <span className="score-big">
              {scoreboard.runs}/{scoreboard.wickets}
            </span>
            <span className="score-overs">
              {scoreboard.overs}
              <span className="score-overs-unit">overs</span>
            </span>
          </div>

          <p className="board-meta-line">
            <span>Run rate {scoreboard.runRate}</span>
            {scoreboard.activeBatter && (
              <span>
                {scoreboard.activeBatter.name} {scoreboard.activeBatter.runs} ({scoreboard.activeBatter.balls})
              </span>
            )}
            {scoreboard.activeBowler && (
              <span>
                {scoreboard.activeBowler.name} {scoreboard.activeBowler.wickets}/{scoreboard.activeBowler.runs}
              </span>
            )}
          </p>

          <div className="board-over-row" aria-label="This over">
            <span className="board-over-label">This over</span>
            <div className="board-over-balls">
              {scoreboard.currentOverBalls.length === 0 ? (
                <span className="ball-circle ball-circle--empty" aria-label="No balls yet">
                  .
                </span>
              ) : (
                scoreboard.currentOverBalls.map((ball) => (
                  <span
                    key={ball.seq}
                    className={ballCircleClass(ball, latestBallSeq === ball.seq)}
                    aria-label={formatBallSummary(ball)}
                  >
                    {formatBallLabel(ball)}
                  </span>
                ))
              )}
            </div>
          </div>

          <div className="sr-only" aria-live="polite" aria-atomic="true">
            {scoreAnnouncement}
          </div>

          {matches.length > 1 && (
            <div className="match-select-wrap">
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

      {(isOffline || usingCachedScorecard || wsState === 'reconnecting') && (
        <div role="status" className="banner">
          Reconnecting... score may be out of date
          {lastUpdated ? ` (last updated ${formatLastUpdated(lastUpdated)})` : ''}
        </div>
      )}

      {pushStatus && (
        <div role="status" className="banner">
          {pushStatus}
        </div>
      )}

      {matchError && (
        <div role="alert" className="banner banner--error">
          <span>{matchError}</span>
          <button type="button" className="secondary-btn" onClick={() => setReloadKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      )}

      {authOpen && !auth && (
        <section className="auth-sheet" aria-label="Account">
          <form className="stack" onSubmit={handleAuthSubmit}>
            <div className="row-wrap">
              <button
                type="button"
                className="choice-btn"
                aria-pressed={authMode === 'login'}
                onClick={() => setAuthMode('login')}
              >
                Log in
              </button>
              <button
                type="button"
                className="choice-btn"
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
                <div className="password-row">
                  <input
                    id="auth-password"
                    type={showPassword ? 'text' : 'password'}
                    className="text-input"
                    value={authPassword}
                    onChange={(e) => setAuthPassword(e.target.value)}
                    minLength={6}
                    required
                  />
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>
              {authError && (
                <p role="alert" className="error-msg">
                  {authError}
                </p>
              )}
              <button type="submit" className="primary-btn" disabled={authBusy}>
                {authBusy ? 'Sending...' : authMode === 'signup' ? 'Sign up' : 'Log in'}
              </button>
          </form>
        </section>
      )}

      <nav className="tabs tabs--mobile" role="tablist" aria-label="Match views">
        {MOBILE_TABS.map((tab, idx) => (
          <button
            key={tab.id}
            ref={(el) => {
              mobileTabRefs.current[tab.id] = el;
            }}
            id={`tab-m-${tab.id}`}
            role="tab"
            type="button"
            className="tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`panel-${tab.id}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            onClick={() => {
              setActiveTab(tab.id);
              if (tab.id !== 'live') setSideTab(tab.id);
            }}
            onKeyDown={(e) => handleMobileTabKey(e, idx)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <main className="workspace">
        {/* Left column on desktop / Live tab on phone */}
        <section
          id="panel-live"
          className={activeTab === 'live' ? '' : 'pane-hidden-mobile'}
          aria-label="Ball feed"
        >
          {summary && (
            <div className="summary-block">
              <h2 className="section-title">Innings {summary.innings} summary</h2>
              <p className="ball-main">{summary.summary}</p>
              <ul className="summary-list">
                {summary.highlights.map((h, i) => (
                  <li key={i}>{h}</li>
                ))}
              </ul>
            </div>
          )}

          {loadingMatches && (
            <div className="skel-group" role="status" aria-label="Loading match">
              <div className="skel-line skel-line--short" />
              <div className="skel-row" />
              <div className="skel-row" />
              <div className="skel-row" />
            </div>
          )}

          {!loadingMatches && !matchError && !scoreboard.hasBalls && (
            <p className="note">No balls yet</p>
          )}

          {newBallsCount > 0 && (
            <button
              type="button"
              className="new-balls-btn"
              onClick={() => {
                setNewBallsCount(0);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            >
              {newBallsCount} new ball{newBallsCount === 1 ? '' : 's'}
            </button>
          )}

          {scoreboard.overGroups.map((group) => (
            <div key={group.over} className="over-group">
              <div className="over-group-header">
                <h2 className="over-group-title">Over {group.over}</h2>
                <span className="over-group-total">
                  {group.totalRuns} runs
                  {group.wickets > 0 ? ` · ${group.wickets}w` : ''}
                  {group.fours + group.sixes > 0 ? ` · ${group.fours}x4 ${group.sixes}x6` : ''}
                </span>
              </div>
              <ol className="ball-list">
                {group.balls.map((ball) => (
                  <li key={ball.seq} className="ball-item">
                    <span className="ball-num">
                      {ball.over - 1}.{ball.ball ?? ball.ballInOver ?? 1}
                    </span>
                    <span className={ballCircleClass(ball, false)} aria-hidden="true">
                      {formatBallLabel(ball)}
                    </span>
                    <div className="ball-body">
                      <p className="ball-main">{formatBallSummary(ball)}</p>
                      {ball.commentary && <p className="ball-comm">{ball.commentary}</p>}
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          ))}
        </section>

        {/* Right column on desktop / Predict, Chat, Ask tabs on phone */}
        <aside aria-label="Fan actions">
          <nav className="tabs tabs--desktop" role="tablist" aria-label="Fan tools">
            {SIDE_TABS.map((tab, idx) => (
              <button
                key={tab.id}
                ref={(el) => {
                  sideTabRefs.current[tab.id] = el;
                }}
                id={`tab-d-${tab.id}`}
                role="tab"
                type="button"
                className="tab"
                aria-selected={currentSideActive === tab.id}
                aria-controls={`panel-${tab.id}`}
                tabIndex={currentSideActive === tab.id ? 0 : -1}
                onClick={() => {
                  setSideTab(tab.id);
                  setActiveTab(tab.id);
                }}
                onKeyDown={(e) => handleSideTabKey(e, idx)}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          {currentSideActive === 'predict' && (
            <section
              id="panel-predict"
              className={activeTab === 'predict' ? '' : 'pane-hidden-mobile'}
              aria-label="Predict"
            >
              <div className="stack">
                <h2 className="section-title">Over {scoreboard.nextPredictOver} runs</h2>
                {scoreboard.ballsUntilLock > 0 && (
                  <p className="note">
                    {scoreboard.ballsUntilLock} legal ball{scoreboard.ballsUntilLock === 1 ? '' : 's'} until over {scoreboard.nextPredictOver} starts.
                  </p>
                )}
                <div className="bucket-grid" role="group" aria-label="Run range">
                  {BUCKETS.map((b) => (
                    <button
                      key={b}
                      type="button"
                      className="choice-btn"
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
                  onClick={() => void handleLockPrediction()}
                >
                  {predBusy ? 'Locking...' : 'Lock prediction'}
                </button>
                {!auth && <p className="note">Log in to lock a prediction.</p>}
                {lockedIsCurrent && lockedPred && (
                  <p role="status" className="status-box">
                    {lockedOverFinished
                      ? `Scored over ${lockedPred.over} (${lockedPred.bucket}).${myLbEntry ? ` Total ${myLbEntry.points} pts.` : ''}`
                      : `Locked ${lockedPred.bucket} for over ${lockedPred.over}.`}
                  </p>
                )}
                {predError && (
                  <p role="alert" className="error-msg">
                    {predError}
                  </p>
                )}
              </div>

              <div className="divider-top">
                <h2 className="section-title">Leaderboard</h2>
                {lbLoading && (
                  <div className="skel-group" role="status" aria-label="Loading leaderboard">
                    <div className="skel-row" />
                    <div className="skel-row" />
                  </div>
                )}
                {lbError && (
                  <div role="alert" className="error-msg">
                    <span>{lbError}</span>
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={() => selectedMatchId && void fetchLeaderboard(selectedMatchId)}
                    >
                      Try again
                    </button>
                  </div>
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
                          <tr
                            key={row.userId}
                            className={auth?.user.id === row.userId ? 'leader-row--me' : undefined}
                          >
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

          {currentSideActive === 'chat' && (
            <section
              id="panel-chat"
              className={activeTab === 'chat' ? 'chat-panel' : 'chat-panel pane-hidden-mobile'}
              aria-label="Chat"
            >
              <div>
                <h2 className="section-title">Chat</h2>
                {chatLoading && (
                  <div className="skel-group" role="status" aria-label="Loading chat">
                    <div className="skel-line skel-line--med" />
                    <div className="skel-line skel-line--short" />
                  </div>
                )}
                {chatLoadError && (
                  <div role="alert" className="error-msg">
                    <span>{chatLoadError}</span>
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={() => selectedMatchId && void fetchChat(selectedMatchId)}
                    >
                      Try again
                    </button>
                  </div>
                )}
                {!chatLoading && !chatLoadError && messages.length === 0 && (
                  <p className="note">No messages yet</p>
                )}
                {messages.length > 0 && (
                  <ul
                    ref={chatScrollRef}
                    className="ball-list chat-list-scroll"
                    onScroll={(e) => {
                      const el = e.currentTarget;
                      chatStickBottomRef.current =
                        el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                    }}
                  >
                    {messages.map((m) => {
                      const isOwn = auth?.user.id === m.userId;
                      return (
                        <li
                          key={m.id}
                          className={isOwn ? 'chat-item chat-item--own' : 'chat-item'}
                        >
                          <div className="chat-head">
                            <p className="chat-name">{isOwn ? `${m.name} (You)` : m.name}</p>
                            <span className="chat-time">{formatChatTime(m.createdAt)}</span>
                          </div>
                          <p className="chat-text">{m.text}</p>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <form className="chat-composer" onSubmit={handleChatSubmit}>
                {chatError && (
                  <p role="alert" className="error-msg">
                    {chatError}
                  </p>
                )}
                <div className="chat-composer-row">
                  <label htmlFor="chat-input" className="sr-only">
                    Message
                  </label>
                  <input
                    id="chat-input"
                    type="text"
                    className="text-input"
                    value={chatText}
                    onChange={(e) => setChatText(e.target.value)}
                    placeholder={auth ? 'Write a message' : 'Log in to chat'}
                    maxLength={500}
                    disabled={!auth}
                  />
                  <button type="submit" className="primary-btn" disabled={!auth || chatBusy}>
                    {chatBusy ? 'Sending...' : 'Send'}
                  </button>
                </div>
              </form>
            </section>
          )}

          {currentSideActive === 'ask' && (
            <section
              id="panel-ask"
              className={activeTab === 'ask' ? '' : 'pane-hidden-mobile'}
              aria-label="Ask"
            >
              <div className="stack">
                <h2 className="section-title">Ask</h2>
                <form
                  className="stack"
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
                      placeholder="Ask about this match"
                    />
                  </div>
                  <div className="row-wrap">
                    <button type="submit" className="primary-btn" disabled={askBusy}>
                      Ask
                    </button>
                    {speechSupported && (
                      <button
                        type="button"
                        className="secondary-btn"
                        disabled={askBusy}
                        onClick={handleVoiceAsk}
                      >
                        {listening ? 'Listening' : 'Mic'}
                      </button>
                    )}
                  </div>
                </form>

                <div className="row-wrap" aria-label="Example questions">
                  {EXAMPLE_QUESTIONS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      className="chip-btn"
                      disabled={askBusy}
                      onClick={() => void submitAsk(q)}
                    >
                      {q}
                    </button>
                  ))}
                </div>

                {askBusy && (
                  <div className="skel-group" role="status" aria-label="Loading answer">
                    <div className="skel-line skel-line--med" />
                    <div className="skel-line skel-line--short" />
                  </div>
                )}
                {askError && (
                  <p role="alert" className="error-msg">
                    {askError}
                  </p>
                )}

                {answers.length > 0 && (
                  <ul className="ball-list">
                    {answers.map((item) => (
                      <li key={item.id} className="answer-item">
                        <p className="answer-q">{item.question}</p>
                        <p className="answer-a">{item.answer}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}
        </aside>
      </main>
      {toastEl}
    </div>
  );
}
