# Krikbuzz Live

Real-time mobile-first cricket match centre (Node 20, TypeScript, Express, ws, Postgres, React + Vite).

## Quickstart
1. Copy `.env.example` to `.env` and set `DATABASE_URL` and `JWT_SECRET`.
2. `npm install && npm run build && npm start`
3. Open `http://localhost:3000`.

## Scripts
- `npm run typecheck` — check server and web TypeScript.
- `npm run build` — build server (`dist/server`) and web (`dist/web`).
- `npm test` — run Vitest suite (unit, contract, 50-client WS load/reconnect, PWA, Redis bus).

## Docker
```bash
docker build -t krikbuzz-live .
docker run -p 3000:3000 --env-file .env krikbuzz-live
```
See [ARCHITECTURE.md](ARCHITECTURE.md) for reconnect, AI grounding, scaling, and 100k-fan limits.
