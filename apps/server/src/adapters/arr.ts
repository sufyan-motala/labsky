// *arr family + Seerr: Radarr, Sonarr, Prowlarr, Bazarr, Seerr in one adapter. Read-only GETs only.
// Each active app (url + key both set) becomes a weak service entity; one dead app never wipes the others.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl } from './util.ts';
import { HourlyGate, digestEvent, digestText } from './digest.ts';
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

export const arrEnabled = (c: Cfg): boolean => [c.radarr, c.sonarr, c.prowlarr, c.bazarr, c.seerr].some((a) => a.url && a.apiKey);

// The key goes in a header, never the URL, and errors never name the URL.
async function get<T>(app: ArrApp, a: AppCfg, path: string, signal: AbortSignal): Promise<T> {
  const header = app === 'bazarr' ? 'X-API-KEY' : 'X-Api-Key';
  let res: Response;
  try {
    res = await fetch(`${baseUrl(a.url)}${path}`, { signal, headers: { accept: 'application/json', [header]: a.apiKey } });
  } catch (err) {
    if (signal.aborted) throw new Error(`${app}: timed out`);
    const e = err as Error & { cause?: { code?: string; message?: string } };
    throw new Error(`${app}: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`${app}: HTTP ${res.status}`);
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`${app}: response is not JSON`);
  }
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
  const last = new Map<ArrApp, Entity>();
  const gates = new Map<ArrApp, HourlyGate>(); // one digest line per app per hour, only with something to say

  async function pollApp(app: ArrApp, signal: AbortSignal): Promise<Polled> {
    const a = c[app];
    const g = <T>(path: string) => get<T>(app, a, path, signal);
    switch (app) {
      case 'radarr':
      case 'sonarr': {
        const v3 = '/api/v3';
        const [queue, health, missing, lib, hist] = await Promise.all([
          g<Paged>(`${v3}/queue?pageSize=1`),
          g<HealthItem[]>(`${v3}/health`),
          g<Paged>(`${v3}/wanted/missing?pageSize=1`),
          g<unknown[]>(`${v3}/${app === 'radarr' ? 'movie' : 'series'}`),
          g<Paged<HistoryRecord>>(
            `${v3}/history?pageSize=20&sortKey=date&sortDirection=descending${c.showTitles ? (app === 'radarr' ? '&includeMovie=true' : '&includeSeries=true&includeEpisode=true') : ''}`,
          ),
        ]);
        const rows = hist.records ?? [];
        const events = historyEvents(app, since[app], rows, c.showTitles);
        since[app] = Math.max(since[app] ?? 0, maxId(rows));
        const gate = gates.get(app) ?? gates.set(app, new HourlyGate()).get(app)!;
        if (gate.due()) {
          const n = historyCounts(rows, Date.now());
          const text = digestText(app, [[n.imported, 'imported'], [n.grabbed, 'grabbed']]);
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
        const [badges, mh, eh] = await Promise.all([
          g<{ episodes?: number; movies?: number; status?: number }>('/api/badges'),
          g<{ data?: BazarrHistoryRow[] }>('/api/movies/history?start=0&length=10'),
          g<{ data?: BazarrHistoryRow[] }>('/api/episodes/history?start=0&length=10'),
        ]);
        const r = bazarrEvents(bazarrSeen, [...(mh.data ?? []), ...(eh.data ?? [])], c.showTitles);
        bazarrSeen = r.seen;
        return { entity: mapBazarr(badges), events: r.events };
      }
      case 'seerr': {
        const [count, reqs] = await Promise.all([
          g<SeerrCount>('/api/v1/request/count'),
          g<{ results?: SeerrRequest[] }>('/api/v1/request?take=10&sort=added'),
        ]);
        const rows = reqs.results ?? [];
        const events = seerrEvents(since.seerr, rows, c.showTitles);
        since.seerr = Math.max(since.seerr ?? 0, maxId(rows));
        return { entity: mapSeerr(count), events };
      }
    }
  }

  return {
    id: 'arr',
    label: 'Media apps',
    intervalMs: c.intervalMs,
    async poll(signal) {
      const results = await Promise.allSettled(apps.map((n) => pollApp(n, signal)));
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
      if (apps.length && results.every((r) => r.status === 'rejected')) throw failure instanceof Error ? failure : new Error('arr: all apps failed');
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
