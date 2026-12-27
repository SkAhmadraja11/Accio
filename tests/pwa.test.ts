import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  formatLastUpdated,
  loadLastMatches,
  loadLastScorecard,
  saveLastMatches,
  saveLastScorecard,
  type StorageLike,
} from '../web/src/offlineCache.js';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('P9 PWA manifest', () => {
  const publicDir = path.resolve(process.cwd(), 'web/public');

  it('has valid webmanifest with theme colors and existing icons', () => {
    const raw = fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw) as {
      name: string;
      short_name: string;
      start_url: string;
      display: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; type: string }>;
    };

    expect(manifest.name).toBe('Krikbuzz Live');
    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#0f3d2e');
    expect(manifest.background_color).toBe('#f7f8f5');
    expect(manifest.icons.length).toBeGreaterThan(0);

    for (const icon of manifest.icons) {
      const iconPath = path.join(publicDir, icon.src.replace(/^\//, ''));
      expect(fs.existsSync(iconPath)).toBe(true);
    }
  });
});

describe('P9 offline scorecard cache', () => {
  it('saves and loads matches and scorecards with updatedAt timestamp', () => {
    const storage = createMemoryStorage();
    const ts = '2026-12-27T17:30:00.000Z';

    saveLastMatches([{ id: 'demo', title: 'IND vs AUS' }], ts, storage);
    saveLastScorecard('demo', [{ seq: 1, runs: 4 }], ts, storage);

    expect(loadLastMatches(storage)).toEqual({
      matches: [{ id: 'demo', title: 'IND vs AUS' }],
      updatedAt: ts,
    });
    expect(loadLastScorecard('demo', storage)).toEqual({
      matchId: 'demo',
      balls: [{ seq: 1, runs: 4 }],
      updatedAt: ts,
    });
    expect(loadLastScorecard('other', storage)).toBeNull();
    expect(formatLastUpdated(ts).length).toBeGreaterThan(0);
  });

  it('handles missing or corrupt cache safely', () => {
    const storage = createMemoryStorage();
    expect(loadLastMatches(storage)).toBeNull();
    expect(loadLastScorecard('demo', storage)).toBeNull();

    storage.setItem('krikbuzz:matches:v1', '{not-json');
    storage.setItem('krikbuzz:scorecard:v1:demo', JSON.stringify({ matchId: 'wrong', balls: [] }));

    expect(loadLastMatches(storage)).toBeNull();
    expect(loadLastScorecard('demo', storage)).toBeNull();
  });
});

describe('P9 service worker offline behavior', () => {
  function loadSw(options: { online: boolean; cached?: Map<string, Response> }) {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const store = options.cached ?? new Map<string, Response>();
    const cacheObj = {
      addAll: async (urls: string[]) => {
        for (const u of urls) {
          store.set(u, new Response(`shell:${u}`, { status: 200 }));
        }
      },
      put: async (key: string | Request, res: Response) => {
        const k = typeof key === 'string' ? key : new URL(key.url).pathname;
        store.set(k, res);
      },
    };
    const caches = {
      open: async () => cacheObj,
      keys: async () => ['krikbuzz-shell-v0', 'krikbuzz-shell-v1'],
      delete: async () => true,
      match: async (req: string | Request) => {
        const k = typeof req === 'string' ? req : new URL(req.url).pathname;
        return store.get(k);
      },
    };

    const swCode = fs.readFileSync(path.resolve(process.cwd(), 'web/public/sw.js'), 'utf8');
    const context = {
      URL,
      Response,
      caches,
      fetch: async (req: Request) => {
        if (!options.online) throw new Error('network offline');
        return new Response(`live:${new URL(req.url).pathname}`, { status: 200 });
      },
      self: {
        location: { origin: 'https://krikbuzz.example' },
        skipWaiting: async () => {},
        clients: { claim: async () => {} },
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
      },
    };
    vm.runInNewContext(swCode, context);

    async function dispatchFetch(reqUrl: string, mode = 'cors'): Promise<Response | undefined> {
      let responded: Promise<Response> | undefined;
      const event = {
        request: { url: reqUrl, method: 'GET', mode },
        respondWith: (p: Promise<Response>) => {
          responded = p;
        },
      };
      for (const fn of listeners.get('fetch') ?? []) fn(event);
      return responded ? await responded : undefined;
    }

    async function dispatchInstall(): Promise<void> {
      const waits: Array<Promise<unknown>> = [];
      for (const fn of listeners.get('install') ?? []) {
        fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
      }
      await Promise.all(waits);
    }

    return { dispatchInstall, dispatchFetch, store };
  }

  it('caches app shell on install and serves it offline on navigation', async () => {
    const sw = loadSw({ online: false });
    await sw.dispatchInstall();
    expect(sw.store.has('/')).toBe(true);
    expect(sw.store.has('/manifest.webmanifest')).toBe(true);
    expect(sw.store.has('/icon.svg')).toBe(true);

    const navRes = await sw.dispatchFetch('https://krikbuzz.example/', 'navigate');
    expect(navRes?.status).toBe(200);
    expect(await navRes?.text()).toBe('shell:/');
  });

  it('never serves stale API data as live when offline', async () => {
    const preCached = new Map<string, Response>([
      ['/api/matches', new Response(JSON.stringify({ matches: [{ id: 'stale' }] }), { status: 200 })],
    ]);
    const sw = loadSw({ online: false, cached: preCached });
    const apiRes = await sw.dispatchFetch('https://krikbuzz.example/api/matches', 'cors');
    expect(apiRes?.status).toBe(503);
    expect(apiRes?.headers.get('X-Krikbuzz-Offline')).toBe('1');
    expect(await apiRes?.json()).toEqual({ error: 'Offline' });
  });
});
