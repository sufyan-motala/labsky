// *arr family + Seerr: Radarr, Sonarr, Prowlarr, Bazarr, Seerr in one adapter. Read-only GETs only.
// Each active app (url + key both set) becomes a weak service entity; one dead app never wipes the others.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl, getJson, softSignal } from './util.ts';
import {
  HourlyGate,
  LastHour,
  NewestRows,
  belowUntil,
  digestEvent,
  digestText,
  newestTime,
  notAfter,
  oldestFirst,
  toMs,
} from './digest.ts';
import {
  type ArrApp,
  type BazarrHistoryRow,
  type HealthItem,
  type HistoryRecord,
  type IndexerRow,
  type IndexerStatusRow,
  type Paged,
  type SeerrCount,
  type SeerrRequest,
  appId,
  bazarrEvents,
  bazarrKey,
  bazarrTs,
  bazarrVersion,
  historyCounts,
  historyEvents,
  mapBazarr,
  mapProwlarr,
  mapRadarrSonarr,
  mapSeerr,
  maxId,
  seerrEvents,
} from './arr-map.ts';

type Cfg = Config['arr'];
type AppCfg = { url: string; apiKey: string };

export const arrEnabled = (c: Cfg): boolean =>
  [c.radarr, c.sonarr, c.prowlarr, c.bazarr, c.seerr].some((a) => a.url && a.apiKey);

// The key goes in a header, never the URL, and errors never name the URL.
function get<T>(app: ArrApp, a: AppCfg, path: string, signal: AbortSignal): Promise<T> {
  const header = app === 'bazarr' ? 'X-API-KEY' : 'X-Api-Key';
  return getJson<T>(`${baseUrl(a.url)}${path}`, signal, app, { headers: { [header]: a.apiKey } });
}

interface Polled {
  entity: Entity;
  events: NewEvent[];
}

export function createArrAdapter(c: Cfg): Adapter {
  const apps = (['radarr', 'sonarr', 'prowlarr', 'bazarr', 'seerr'] as const).filter((n) => c[n].url && c[n].apiKey);
  let emit: ((e: NewEvent) => void) | null = null;
  // per-app "what exists" markers; undefined = first poll for that app (remember, say nothing)
  const since: Partial<Record<ArrApp, number>> = {};
  let bazarrSeen: Set<string> | undefined;
  const bazarrRead: { movies?: number; episodes?: number } = {}; // newest history time read, per list
  const histories = {
    radarr: new NewestRows<HistoryRecord>((r) => r.id),
    sonarr: new NewestRows<HistoryRecord>((r) => r.id),
    seerr: new NewestRows<SeerrRequest>((r) => r.id),
  };
  const hours = {
    radarr: new LastHour<HistoryRecord>(
      (r) => r.id,
      (r) => toMs(r.date),
    ),
    sonarr: new LastHour<HistoryRecord>(
      (r) => r.id,
      (r) => toMs(r.date),
    ),
  };
  const bazarrLists = {
    movies: new NewestRows(bazarrKey, bazarrVersion),
    episodes: new NewestRows(bazarrKey, bazarrVersion),
  };
  const last = new Map<ArrApp, Entity>();
  const gates = new Map<ArrApp, HourlyGate>(); // one digest line per app per hour, only with something to say

  // `signal` is the soft one (see poll()); `cut` is the poller's own, which means the whole poll is thrown away.
  async function pollApp(app: ArrApp, signal: AbortSignal, cut: AbortSignal): Promise<Polled> {
    const a = c[app];
    const g = <T>(path: string) => get<T>(app, a, path, signal);
    switch (app) {
      case 'radarr':
      case 'sonarr': {
        const v3 = '/api/v3';
        const from = since[app];
        const titles = !c.showTitles
          ? ''
          : app === 'radarr'
            ? '&includeMovie=true'
            : '&includeSeries=true&includeEpisode=true';
        const [queue, health, missing, lib, hist] = await Promise.all([
          g<Paged>(`${v3}/queue?pageSize=1`),
          g<HealthItem[]>(`${v3}/health`),
          g<Paged>(`${v3}/wanted/missing?pageSize=1`),
          g<unknown[]>(`${v3}/${app === 'radarr' ? 'movie' : 'series'}`),
          histories[app].read(
            async (n) =>
              (
                await g<Paged<HistoryRecord>>(
                  `${v3}/history?pageSize=${n}&sortKey=date&sortDirection=descending${titles}`,
                )
              ).records ?? [],
            20,
            from === undefined ? undefined : (r) => r.id <= from,
            cut,
          ),
        ]);
        hist?.commit();
        const rows = hist?.rows ?? [];
        const events = historyEvents(app, from, rows, c.showTitles);
        since[app] = Math.max(from ?? 0, maxId(rows));
        const lastHour = hours[app].add(rows);
        const gate = gates.get(app) ?? gates.set(app, new HourlyGate()).get(app)!;
        if (hist && gate.due()) {
          const n = historyCounts(lastHour, Date.now());
          const text = digestText(app, [
            [n.imported, 'imported'],
            [n.grabbed, 'grabbed'],
          ]);
          if (text) events.push(digestEvent('arr', text, appId(app)));
        }
        return { entity: mapRadarrSonarr(app, { queue, health, missing, library: lib.length }), events };
      }
      case 'prowlarr': {
        const [indexers, statuses, health] = await Promise.all([
          g<IndexerRow[]>('/api/v1/indexer'),
          g<IndexerStatusRow[]>('/api/v1/indexerstatus'),
          g<HealthItem[]>('/api/v1/health'),
        ]);
        return { entity: mapProwlarr(indexers, statuses, health), events: [] };
      }
      case 'bazarr': {
        const list = (kind: 'movies' | 'episodes') => {
          const seen = bazarrSeen;
          const read = bazarrRead[kind];
          return bazarrLists[kind].read(
            async (n) =>
              (await g<{ data?: BazarrHistoryRow[] }>(`/api/${kind}/history?start=0&length=${n}`)).data ?? [],
            10,
            seen && ((r) => seen.has(bazarrKey(r)) || notAfter(bazarrTs(r), read)),
            cut,
            belowUntil(c.intervalMs),
          );
        };
        const [badges, mh, eh] = await Promise.all([
          g<{ episodes?: number; movies?: number; status?: number }>('/api/badges'),
          list('movies'),
          list('episodes'),
        ]);
        mh?.commit();
        eh?.commit();
        const r = bazarrEvents(bazarrSeen, [...(mh?.fresh ?? []), ...(eh?.fresh ?? [])], c.showTitles);
        bazarrSeen = r.seen;
        if (mh) bazarrRead.movies = newestTime(bazarrRead.movies, mh.rows.map(bazarrTs));
        if (eh) bazarrRead.episodes = newestTime(bazarrRead.episodes, eh.rows.map(bazarrTs));
        return { entity: mapBazarr(badges), events: oldestFirst(r.events) };
      }
      case 'seerr': {
        const from = since.seerr;
        const [count, reqs] = await Promise.all([
          g<SeerrCount>('/api/v1/request/count'),
          histories.seerr.read(
            async (n) => (await g<{ results?: SeerrRequest[] }>(`/api/v1/request?take=${n}&sort=added`)).results ?? [],
            10,
            from === undefined ? undefined : (r) => r.id <= from,
            cut,
          ),
        ]);
        reqs?.commit();
        const rows = reqs?.rows ?? [];
        const events = seerrEvents(from, rows, c.showTitles);
        since.seerr = Math.max(from ?? 0, maxId(rows));
        return { entity: mapSeerr(count), events };
      }
    }
  }

  return {
    id: 'arr',
    label: 'Media apps',
    intervalMs: c.intervalMs,
    async poll(signal) {
      // A hanging app must fail before the poller's cut-off, which would discard the other apps' answers too.
      const soft = softSignal(signal, c.intervalMs);
      const results = await Promise.allSettled(apps.map((n) => pollApp(n, soft, signal)));
      const entities: Entity[] = [];
      let failure: unknown;
      results.forEach((r, i) => {
        const app = apps[i];
        if (r.status === 'fulfilled') {
          last.set(app, r.value.entity);
          entities.push(r.value.entity);
          for (const ev of r.value.events) emit?.(ev);
        } else {
          failure = r.reason;
          // keep the body in the sky but dim it; a weak `down` never overrides the container's own status
          const prev = last.get(app);
          if (prev) entities.push({ ...prev, status: 'down' });
        }
      });
      if (apps.length && results.every((r) => r.status === 'rejected'))
        throw failure instanceof Error ? failure : new Error('arr: all apps failed');
      return { entities };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
