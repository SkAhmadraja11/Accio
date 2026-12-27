import type pg from 'pg';
import { callLlm, hasLlmKey } from './llm.js';
import type { EventBus } from './pubsub.js';

export class ChatError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const BLOCKLIST_PATTERNS = [
  /\b(fuck|shit|bitch|asshole|bastard|cunt|slut|whore)\b/i,
  /\b(idiot|moron|stupid|dumbass)\b/i,
  /\b(kill yourself|kys|die\s+loser)\b/i,
  /\b(match\s*fix|scam\s*link|free\s*money|crypto\s*giveaway)\b/i,
];

export function isBlockedByBlocklist(text: string): boolean {
  const normalized = text.replace(/[@$!*_.]+/g, '').trim();
  return BLOCKLIST_PATTERNS.some((re) => re.test(text) || re.test(normalized));
}

export async function isAbusive(text: string): Promise<boolean> {
  if (isBlockedByBlocklist(text)) return true;
  if (!hasLlmKey()) return false;

  const res = await callLlm({
    system:
      'You are a strict cricket chat moderator. Reply ONLY with "ALLOW" or "BLOCK". Block hate speech, harassment, slurs, profanity, spam, or threats.',
    prompt: `Message: ${JSON.stringify(text)}`,
    maxTokens: 5,
    timeoutMs: 2500,
  });
  if (!res) return false; // LLM down -> blocklist already applied
  return /\bBLOCK\b/i.test(res.text);
}

export class SlidingWindowRateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private maxRequests: number = 5,
    private windowMs: number = 10_000,
  ) {}

  allow(key: string, now: number = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length >= this.maxRequests) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    return true;
  }
}

export interface ChatMessageDTO {
  id: string;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}

export async function postChatMessage(
  db: pg.Pool,
  bus: EventBus,
  limiter: SlidingWindowRateLimiter,
  input: {
    matchId: string;
    userId: string;
    userName: string;
    text: string;
  },
): Promise<ChatMessageDTO> {
  const matchCheck = await db.query('SELECT id FROM matches WHERE id = $1', [input.matchId]);
  if (matchCheck.rowCount === 0) {
    throw new ChatError(404, 'Match not found');
  }

  if (!limiter.allow(input.userId)) {
    throw new ChatError(429, 'Rate limit exceeded (max 5 messages per 10 seconds)');
  }

  const trimmed = input.text.trim();
  if (!trimmed || trimmed.length > 500) {
    throw new ChatError(400, 'Message must be 1 to 500 characters');
  }

  if (await isAbusive(trimmed)) {
    throw new ChatError(422, 'Message blocked by moderation');
  }

  const res = await db.query<{ id: string; created_at: Date }>(
    `INSERT INTO chat_messages (match_id, user_id, user_name, text)
     VALUES ($1, $2, $3, $4)
     RETURNING id, created_at`,
    [input.matchId, input.userId, input.userName, trimmed],
  );

  const dto: ChatMessageDTO = {
    id: res.rows[0].id,
    matchId: input.matchId,
    userId: input.userId,
    name: input.userName,
    text: trimmed,
    createdAt: res.rows[0].created_at.toISOString(),
  };

  void bus.publish(input.matchId, {
    type: 'chat',
    matchId: dto.matchId,
    id: dto.id,
    userId: dto.userId,
    name: dto.name,
    text: dto.text,
    createdAt: dto.createdAt,
  });

  return dto;
}

export async function getRecentChat(
  db: pg.Pool,
  matchId: string,
  limit = 50,
): Promise<ChatMessageDTO[]> {
  const res = await db.query<{
    id: string;
    match_id: string;
    user_id: string;
    user_name: string;
    text: string;
    created_at: Date;
  }>(
    `SELECT id, match_id, user_id, user_name, text, created_at
     FROM chat_messages
     WHERE match_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [matchId, limit],
  );
  return res.rows.reverse().map((r) => ({
    id: r.id,
    matchId: r.match_id,
    userId: r.user_id,
    name: r.user_name,
    text: r.text,
    createdAt: r.created_at.toISOString(),
  }));
}
