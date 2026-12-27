# Architecture

## Overview
One deployable Node 20 + TypeScript service serves the Express REST API, `ws` WebSocket endpoint (`/ws`), and Vite-built React frontend (`dist/web`). Postgres stores users, matches, balls, predictions, chat messages, and innings summaries.

## Reconnect & Ordering
1. On `WS /ws?matchId=<id>&since=<seq>`, the server subscribes to the match `EventBus` **first** and buffers incoming events.
2. It replays persisted balls from Postgres with `seq > since` in ascending order, computing running scores.
3. Buffered live balls are merged with replayed balls, deduped by `seq`, and sorted ascending before flushing.
4. Dead sockets are dropped via 30s `ping`/`pong` heartbeat.
5. The React client tracks `lastSeqRef`, auto-reconnects with exponential backoff + jitter, and dedupes by `seq`.

## Delivery & Never-Blocking LLM
- Simulator stores every ball in Postgres (`BIGSERIAL seq`, never reset) before publishing to `EventBus`.
- Commentary, prediction scoring, and innings summaries run asynchronously after broadcast.
- `src/llm.ts` wraps Gemini/Groq with timeout, minimum-interval rate limiting, and template/null fallbacks.

## AI Grounding
- `computeMatchFacts` aggregates exact score, wickets, overs, run rate, top scorer, best bowler, extras, fours, sixes, and per-over runs from Postgres.
- Common questions are answered deterministically with zero LLM call.
- Open-ended LLM responses pass `verifyGroundedAnswer`, which rejects any number or `X. Surname` player name not present in computed facts. Unanswerable questions return a refusal message.

## Horizontal Scaling (Phase 8)
- `src/pubsub.ts` defines `EventBus` with `InMemoryEventBus` (default) and `RedisEventBus` (two Redis clients: pub + sub).
- Only one instance runs the simulator (`ENABLE_SIMULATOR=true` on primary, `false` on replicas).

## Limits at 100,000 Fans
- Single Node event loop handles ~5k–15k concurrent WS connections before memory/TLS limits; 100k needs horizontal replicas behind a WS-capable load balancer + Redis pub/sub fanout.
- Postgres read path for replay (`SELECT ... FROM balls WHERE match_id = $1 ORDER BY seq`) should be bounded by `cycle_id` / snapshot caching at 100k reconnect storms.
- Chat rate limiting (`SlidingWindowRateLimiter`) is in-memory per process; multi-instance deployments should move counters to Redis.
