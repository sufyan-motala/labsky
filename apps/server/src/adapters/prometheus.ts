// Generic Prometheus adapter: a handful of instant queries per poll, turned into hosts, the gateway, network devices,
// clients, probes and container metrics by built-in presets (see prometheus-map.ts and docs/prometheus.md).
// Read-only: POST /api/v1/query only (POST so long batched expressions never hit URL length limits).
import type { NewEvent } from '../store.ts';
import { newSignalState, signals } from './prometheus-signals.ts';
import type { Adapter, PollResult } from './types.ts';
import {
  type PromData,
  type PromSeries,
  type QueryName,
  buildQueries,
  mapPrometheus,
  newTransitionState,
  transitions,
} from './prometheus-map.ts';
import { request } from './util.ts';

/** Prometheus answered, but rejected this one expression (e.g. a function an old server lacks). */
export class QueryError extends Error {}

/** URL userinfo is percent-encoded; a stray `%` that is not an escape is taken literally rather than thrown. */
function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export async function instantQuery(base: URL, expr: string, signal: AbortSignal): Promise<PromSeries[]> {
  const url = new URL('api/v1/query', base);
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  // Prometheus behind basic auth (web.yml) is configured as http://user:pass@host:9090, but fetch refuses any URL
  // with credentials in it. Send them as an Authorization header instead. request() (not bare fetch) so the header
  // follows the same redirect rule as every other adapter: kept on the configured origin and on a same-host https
  // upgrade (a reverse proxy's http -> https redirect; bare fetch drops it there and Prometheus answers 401), never sent
  // to another host. Its errors carry no URL, which may hold user:pass@.
  if (url.username || url.password) {
    const creds = `${decode(url.username)}:${decode(url.password)}`;
    headers.authorization = `Basic ${Buffer.from(creds).toString('base64')}`;
    url.username = '';
    url.password = '';
  }
  const res = await request(url.href, signal, 'prometheus', {
    method: 'POST',
    headers,
    body: new URLSearchParams({ query: expr }).toString(),
  });
  const body = (await res.json().catch(() => null)) as {
    status?: string;
    error?: string;
    data?: { resultType?: string; result?: PromSeries[] };
  } | null;
  if (body?.status === 'error') throw new QueryError(body.error ?? `HTTP ${res.status}`);
  if (!res.ok || !body) throw new Error(`prometheus: HTTP ${res.status}`);
  return body.data?.resultType === 'vector' ? (body.data.result ?? []) : [];
}

export function createPrometheusAdapter(opts: {
  url: string;
  intervalMs: number;
  hostLabel?: string;
  clientNames?: boolean;
  maxClients?: number;
}): Adapter {
  const base = new URL(opts.url.endsWith('/') ? opts.url : `${opts.url}/`); // keep any path prefix (/prometheus/)
  const queries = Object.entries(buildQueries({ hostLabel: opts.hostLabel })) as [QueryName, string][];
  const state = newTransitionState();
  const sig = newSignalState();
  let emit: ((e: NewEvent) => void) | null = null;

  async function poll(signal: AbortSignal): Promise<PollResult> {
    const settled = await Promise.allSettled(queries.map(([, q]) => instantQuery(base, q, signal)));
    const data: PromData = {};
    let rejected = 0;
    for (let i = 0; i < settled.length; i++) {
      const r = settled[i];
      if (r.status === 'fulfilled') data[queries[i][0]] = r.value;
      else if (r.reason instanceof QueryError)
        rejected++; // that preset sits this poll out
      else throw r.reason; // unreachable / timed out: let the poller keep the last good picture
    }
    if (rejected === queries.length) throw new Error('prometheus rejected every query');
    const { entities, edges, clientIds } = mapPrometheus(data, {
      hostLabel: opts.hostLabel,
      clientNames: opts.clientNames,
      maxClients: opts.maxClients,
    });
    for (const e of transitions(state, entities, 5, clientIds)) emit?.(e);
    for (const e of signals(sig, entities)) emit?.(e);
    return { entities, edges };
  }

  return {
    id: 'prometheus',
    label: 'prometheus',
    intervalMs: opts.intervalMs,
    poll,
    start(fn) {
      emit = fn;
    },
    stop() {
      emit = null;
    },
  };
}
