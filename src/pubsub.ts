export type PubSubMessage =
  | {
      type: 'ball';
      seq: number;
      matchId: string;
      cycle: number;
      innings: number;
      over: number;
      ball: number;
      batter: string;
      bowler: string;
      runs: number;
      extraType: string | null;
      extraRuns: number;
      wicket: boolean;
      legal: boolean;
      score: {
        runs: number;
        wickets: number;
        overs: string;
        runRate: number;
      };
      wicketType?: string | null;
      createdAt?: string;
    }
  | {
      type: 'commentary';
      matchId: string;
      seq: number;
      text: string;
    }
  | {
      type: 'chat';
      matchId: string;
      id: string;
      userId: string;
      name: string;
      text: string;
      createdAt: string;
    }
  | {
      type: 'leaderboard';
      matchId: string;
    }
  | {
      type: 'summary';
      matchId: string;
      cycle: number;
      innings: number;
      summary: string;
      highlights: string[];
    };

export type MessageHandler = (msg: PubSubMessage) => void;

export interface EventBus {
  publish(matchId: string, msg: PubSubMessage): Promise<void> | void;
  subscribe(matchId: string, handler: MessageHandler): () => void;
  close(): Promise<void>;
}

export class InMemoryEventBus implements EventBus {
  private channels = new Map<string, Set<MessageHandler>>();

  publish(matchId: string, msg: PubSubMessage): void {
    const handlers = this.channels.get(matchId);
    if (!handlers) return;
    for (const h of handlers) {
      h(msg);
    }
  }

  subscribe(matchId: string, handler: MessageHandler): () => void {
    let set = this.channels.get(matchId);
    if (!set) {
      set = new Set();
      this.channels.set(matchId, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.channels.delete(matchId);
    };
  }

  async close(): Promise<void> {
    this.channels.clear();
  }
}

export interface RedisClientLike {
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(channel: string, listener: (message: string, channel: string) => void): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  quit(): Promise<unknown>;
}

export class RedisEventBus implements EventBus {
  private handlers = new Map<string, Set<MessageHandler>>();
  private subscribedChannels = new Set<string>();
  private readonly channelPrefix = 'krikbuzz:match:';

  constructor(
    private pub: RedisClientLike,
    private sub: RedisClientLike,
  ) {}

  private key(matchId: string): string {
    return `${this.channelPrefix}${matchId}`;
  }

  async publish(matchId: string, msg: PubSubMessage): Promise<void> {
    await this.pub.publish(this.key(matchId), JSON.stringify(msg));
  }

  subscribe(matchId: string, handler: MessageHandler): () => void {
    let set = this.handlers.get(matchId);
    if (!set) {
      set = new Set();
      this.handlers.set(matchId, set);
    }
    set.add(handler);

    const channel = this.key(matchId);
    if (!this.subscribedChannels.has(channel)) {
      this.subscribedChannels.add(channel);
      void this.sub.subscribe(channel, (raw) => {
        try {
          const parsed = JSON.parse(raw) as PubSubMessage;
          const hs = this.handlers.get(matchId);
          if (!hs) return;
          for (const h of hs) h(parsed);
        } catch {
          // Ignore malformed pubsub payload
        }
      });
    }

    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.handlers.delete(matchId);
        this.subscribedChannels.delete(channel);
        void this.sub.unsubscribe(channel);
      }
    };
  }

  async close(): Promise<void> {
    this.handlers.clear();
    this.subscribedChannels.clear();
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
  }
}
