import type pg from 'pg';
import * as webpush from 'web-push';
import { config } from './config.js';
import type { SimBallEvent } from './simulator.js';

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushSender {
  send(sub: PushSubscriptionInput, payload: string): Promise<void>;
}

let vapidConfigured = false;

function ensureVapidConfigured(): boolean {
  if (vapidConfigured) return true;
  if (!config.vapidPublicKey || !config.vapidPrivateKey) return false;
  webpush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
  vapidConfigured = true;
  return true;
}

const defaultSender: PushSender = {
  async send(sub, payload) {
    await webpush.sendNotification(sub, payload);
  },
};

export async function saveSubscription(
  db: pg.Pool,
  userId: string,
  sub: PushSubscriptionInput,
): Promise<void> {
  await db.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint)
     DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    [userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth],
  );
}

export async function deleteSubscription(db: pg.Pool, endpoint: string): Promise<void> {
  await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
}

export interface WicketPushResult {
  sent: number;
  deleted: number;
  skipped: boolean;
}

export async function sendWicketPush(
  db: pg.Pool,
  event: SimBallEvent,
  sender?: PushSender,
): Promise<WicketPushResult> {
  if (!event.wicket) return { sent: 0, deleted: 0, skipped: true };

  const activeSender = sender ?? (ensureVapidConfigured() ? defaultSender : null);
  if (!activeSender) return { sent: 0, deleted: 0, skipped: true };

  // Guarantee exactly one push alert per wicket seq across all restarts/instances
  const claim = await db.query(
    `INSERT INTO wicket_push_log (seq, match_id)
     VALUES ($1, $2)
     ON CONFLICT (seq) DO NOTHING
     RETURNING seq`,
    [event.seq, event.matchId],
  );
  if (claim.rowCount === 0) {
    return { sent: 0, deleted: 0, skipped: true };
  }

  const subsRes = await db.query<{
    endpoint: string;
    p256dh: string;
    auth: string;
  }>('SELECT endpoint, p256dh, auth FROM push_subscriptions');

  const payload = JSON.stringify({
    title: 'Wicket!',
    body: `${event.bowler} removes ${event.batter} (${event.score.runs}/${event.score.wickets}, ${event.score.overs} ov)`,
    seq: event.seq,
    matchId: event.matchId,
  });

  let sent = 0;
  let deleted = 0;

  await Promise.all(
    subsRes.rows.map(async (row) => {
      try {
        await activeSender.send(
          { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
          payload,
        );
        sent += 1;
      } catch (err: unknown) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await deleteSubscription(db, row.endpoint);
          deleted += 1;
        }
      }
    }),
  );

  return { sent, deleted, skipped: false };
}
