# Krikbuzz Live

Real-time mobile-first cricket match centre built with Node 20, TypeScript, Express, `ws`, Postgres, and React + Vite.

## Setup

1. Clone the repo and install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your values (at minimum `DATABASE_URL` and `JWT_SECRET`):
   ```bash
   cp .env.example .env
   ```
3. Build and start the single deployable service (API, WebSocket, and web build):
   ```bash
   npm run build
   npm start
   ```
4. Open `http://localhost:3000` (home) or `http://localhost:3000/match/demo` (live match centre).

### Docker
```bash
docker build -t krikbuzz-live .
docker run -p 3000:3000 --env-file .env krikbuzz-live
```

### Scripts
- `npm run dev` — start server with `tsx watch`
- `npm run dev:web` — start Vite dev server
- `npm run typecheck` — typecheck server and web
- `npm run build` — compile server (`dist/server`) and build web (`dist/web`)
- `npm test` — run Vitest suite (29 tests across 5 files)

## Environment Variables (`.env.example`)

| Variable | Default / Example | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP + WS server port |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/krikbuzz` | Postgres connection string (SSL auto-enabled for Supabase) |
| `JWT_SECRET` | *(required in prod, min 16 chars)* | HMAC-SHA256 signing secret for Bearer tokens |
| `ADMIN_EMAIL` | `admin@krikbuzz.local` | Seeded admin account email |
| `ADMIN_PASSWORD` | `ChangeMeAdmin123!` | Seeded admin account password |
| `ADMIN_NAME` | `Admin` | Seeded admin display name |
| `LLM_PROVIDER` | `gemini` | `gemini` or `groq` |
| `GEMINI_API_KEY` | *(optional)* | Gemini API key |
| `GEMINI_MODEL` | `gemini-2.0-flash` | Gemini model name |
| `GROQ_API_KEY` | *(optional)* | Groq API key |
| `GROQ_MODEL` | `llama-3.1-8b-instant` | Groq model name |
| `LLM_TIMEOUT_MS` | `6000` | Request timeout for LLM calls |
| `LLM_MIN_INTERVAL_MS` | `250` | Minimum interval between LLM calls |
| `SIM_INTERVAL_MS` | `2000` | Delay between simulated deliveries |
| `SIM_OVERS_PER_INNINGS` | `20` | Overs per innings in simulator |
| `ENABLE_SIMULATOR` | `true` | Run demo match simulator on this instance |
| `REDIS_URL` | *(optional)* | Redis pub/sub URL for multi-instance fanout |
| `VAPID_PUBLIC_KEY` | *(optional)* | Web Push VAPID public key |
| `VAPID_PRIVATE_KEY` | *(optional)* | Web Push VAPID private key |
| `VAPID_SUBJECT` | `mailto:admin@krikbuzz.local` | Web Push VAPID contact URI |

## Test Logins

- **Admin (seeded from env):** use `ADMIN_EMAIL` and `ADMIN_PASSWORD` from your `.env` (defaults in `.env.example`: `admin@krikbuzz.local` / `ChangeMeAdmin123!`). Change the password in production.
- **Fan:** sign up via the UI (**Log in → Sign up**) or `POST /api/auth/signup` with `{ "email", "password", "name" }`. Signup always assigns the `fan` role.

## Feature Status

| Feature | Status | Notes |
|---|---|---|
| Health, auth (scrypt + JWT), fan/admin roles | Done | `tests/phase1.test.ts` (9/9) |
| Demo simulator (`seq` monotonic, cycle increment, restart resume, store-before-broadcast) | Done | `tests/krikbuzz.test.ts` |
| Scoreboard (legal balls only, run rate) & ball feed grouped by over | Done | `tests/krikbuzz.test.ts` |
| WebSocket `/ws?matchId&since`, buffer/replay/dedupe, heartbeat, 50-client <1s fanout | Done | `tests/krikbuzz.test.ts` |
| Predictions (next over only, unique DB constraint, 10/3 scoring, live leaderboard) | Done | `tests/krikbuzz.test.ts` |
| Chat (realtime, persisted, 5 msgs / 10s rate limit → 429, blocklist + LLM mod → 422) | Done | `tests/krikbuzz.test.ts` |
| Async commentary (template fallback), grounded Ask Q&A, innings summary | Done | `tests/krikbuzz.test.ts` |
| Redis pub/sub two-instance fanout | Done (mocked) | `tests/redis-two-instance.test.ts` (set `REDIS_URL` for live Redis) |
| PWA manifest, service worker offline shell & cached scorecard with last updated | Done | `tests/pwa.test.ts` (5/5) |
| Web Push wicket alerts (1 per wicket `seq`, deletes 404/410 subs) | Done | `tests/push.test.ts` (3/3); needs `VAPID_*` keys for live push |
| Voice Ask (Web Speech API, hidden when unsupported) | Done | Built in `web/src/App.tsx` |
| Home page (`/`) + match centre (`/match/:id`) + 404 page | Done | Add 4 WebP photos to `web/public/images/` and update credits |
| Vercel REST handler (`/api/index.js`) | Done | Persistent `/ws` + simulator require Docker host (`render.yaml` / `railway.json`) |

## Deployment Notes

- **Vercel:** `vercel.json` builds the frontend (`dist/web`) and routes `/api/*` to the serverless Express handler (`api/index.js`). Set `DATABASE_URL` and `JWT_SECRET` in Vercel Environment Variables. Note that Vercel serverless does not support persistent WebSockets (`/ws`) or the background 2s simulator loop.
- **Render / Railway (full WS + simulator):** deploy using `Dockerfile` (`render.yaml` / `railway.json`).

See [ARCHITECTURE.md](ARCHITECTURE.md) for reconnect ordering, AI grounding, horizontal scaling, and 100k-fan limits.

## AI Usage Log

| Tool / Area | What AI was used for | Human / Automated Verification |
|---|---|---|
| Gemini / Groq runtime wrapper (`src/llm.ts`) | Async single-ball commentary, optional chat abuse classification, open-ended Ask phrasing, and innings summary phrasing | Timeout & rate-limit fallbacks; `verifyGroundedAnswer` rejects numbers/names absent from computed DB facts; deterministic Ask answers work without an API key |
| Coding assistant (Antigravity) | Scaffolded server, schema, simulator, WS reconnect, REST routes, React UI, tests, Docker/Vercel/Render configs, and docs | Verified with `npm run typecheck`, `npm run build`, `npm test` (29/29 passing), and local smoke tests |
