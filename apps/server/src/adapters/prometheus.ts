// Generic Prometheus adapter: a handful of instant queries per poll, turned into hosts, the gateway, network devices,
// clients, probes and container metrics by built-in presets (see prometheus-map.ts and docs/prometheus.md).
// Read-only: POST /api/v1/query only (POST so long batched expressions never hit URL length limits).
import type { NewEvent } from '../store.ts';
import { newSignalState, signals } from './prometheus-signals.ts';
import type { Adapter, PollResult } from './types.ts';
import {
  MAX_CLIENT_MEMORY,
  type PromData,
  type PromSeries,
  type QueryName,
  buildQueries,
  mapPrometheus,
  newTransitionState,
  transitions,
} from './prometheus-map.ts';
import { request } from './util.ts';

/** Prometheus answered this one query with an error. */
export class QueryError extends Error {
  /** The HTTP status when the server failed to answer (overloaded, query timeout, shutting down), which says nothing
   *  about the data; undefined when it rejected the expression itself (e.g. a function an old server lacks). */
  serverStatus?: number;
}

/** How long, at least, a query the server fails to answer keeps its last answer; older ones would pass for current. */
export const KEEP_MS = 5 * 60_000;
const UNIFI: QueryName[] = ['unifiDevices', 'unifi', 'unifiClients'];
/** Without these, other presets' bodies stay but report news: hosts as up, the internet as back, every client as gone. */
const FALSE_NEWS: QueryName[] = ['down', 'unifi', 'unifiClients'];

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
  if (body?.status === 'error') {
    const err = new QueryError(body.error ?? `HTTP ${res.status}`);
    if (res.status === 429 || res.status >= 500) err.serverStatus = res.status;
    throw err;
  }
  if (!res.ok || !body) throw new Error(`prometheus: HTTP ${res.status}`);
  return body.data?.resultType === 'vector' ? (body.data.result ?? []) : [];
}

export function createPrometheusAdapter(opts: {
  url: string;
  intervalMs: number;
  hostLabel?: string;
  clientNames?: boolean;
  maxClients?: number;
  rateWindow?: string;
  /** how many times slower the poller polls while nobody watches */
  idleFactor?: number;
  now?: () => number;
}): Adapter {
  // Idle polls can be further apart than KEEP_MS. Two of them bridge one failed idle poll.
  const keepMs = Math.max(KEEP_MS, 2 * opts.intervalMs * (opts.idleFactor ?? 1));
  const base = new URL(opts.url.endsWith('/') ? opts.url : `${opts.url}/`); // keep any path prefix (/prometheus/)
  const queries = Object.entries(buildQueries({ hostLabel: opts.hostLabel, rateWindow: opts.rateWindow })) as [
    QueryName,
    string,
  ][];
  const state = newTransitionState();
  const sig = newSignalState();
  const now = opts.now ?? Date.now;
  const last = new Map<QueryName, { series: PromSeries[]; at: number; poll: number }>();
  let polls = 0;
  const failing = new Set<QueryName>(); // already logged: one line per stretch of server-side failures
  let clientsLate = false; // the first poll had no client list, so there is no baseline to judge joins by yet
  let emit: ((e: NewEvent) => void) | null = null;

  async function poll(signal: AbortSignal): Promise<PollResult> {
    const nr = ++polls;
    const settled = await Promise.allSettled(queries.map(([, q]) => instantQuery(base, q, signal)));
    const data: PromData = {};
    const at = now();
    let failed = 0;
    const missing = new Set<QueryName>(); // no answer and nothing recent enough kept, where that must not read as empty
    for (let i = 0; i < settled.length; i++) {
      const name = queries[i][0];
      const r = settled[i];
      if (r.status === 'fulfilled') {
        data[name] = r.value;
        last.set(name, { series: r.value, at, poll: nr });
        failing.delete(name);
      } else if (r.reason instanceof QueryError) {
        failed++;
        const status = r.reason.serverStatus;
        const kept = last.get(name);
        // Rejected: that preset sits this poll out. Not one whose absence reads as news, if it was answered before (a 422
        // can be a one-off, such as series that briefly overlap): that would print "is back up" or "2 clients left".
        if (status === undefined && !(kept && FALSE_NEWS.includes(name))) continue;
        // Not "nothing there": hosts must not vanish, nor a down one turn healthy, because the server was busy.
        // The longer limit is only for an answer from the previous poll. After more failures in a row, whole polls that
        // failed included, KEEP_MS holds.
        if (kept && at - kept.at < (kept.poll === nr - 1 ? keepMs : KEEP_MS)) data[name] = kept.series;
        // A rejection can last for good. The gateway can do without its clients (it then reports no count), so they alone
        // sit out: taking it along would hide an internet outage.
        else if (status !== undefined || name !== 'unifiClients') missing.add(name);
        if (!failing.has(name))
          console.warn(`[prometheus] query ${name} failed: ${status === undefined ? 'rejected' : `HTTP ${status}`}`);
        failing.add(name);
      } else throw r.reason; // unreachable / timed out: let the poller keep the last good picture
    }
    if (failed === queries.length) throw new Error('prometheus: every query failed');
    // No `down` answer reads as "every host is up": rather keep the last good picture, dimmed, than turn a dead host green.
    if (missing.has('down')) throw new Error('prometheus: no answer on which targets are down');
    // The gateway's body is built from all three; with one missing it could report "internet back".
    if (UNIFI.some((q) => missing.has(q))) for (const q of UNIFI) delete data[q];
    const { entities, edges, clientIds } = mapPrometheus(data, {
      hostLabel: opts.hostLabel,
      clientNames: opts.clientNames,
      maxClients: opts.maxClients,
    });
    if (!data.unifiClients) clientsLate ||= !state.primed;
    else if (clientsLate) {
      // The first client list came after the first poll: these clients are the baseline, they did not just join.
      for (const id of clientIds.slice(0, MAX_CLIENT_MEMORY)) state.clients.add(id);
      clientsLate = false;
    }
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
