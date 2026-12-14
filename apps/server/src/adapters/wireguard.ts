// wg-easy (WireGuard VPN): peer count, who is connected, aggregate rx/tx rates, connect/disconnect lines.
// Read-only GETs. One weak service body (keys app:/svc:wg-easy) so the Docker container stays primary.
//
// Two ways in, because wg-easy v15 has no API keys (only a session cookie or HTTP Basic with a user's password):
//   1. WIREGUARD_USER + WIREGUARD_PASSWORD -> `GET /api/client` with Basic auth.
//   2. No user/password -> `GET /metrics/json` (Admin > General: enable metrics). If a Bearer Password is set
//      there, put it in WIREGUARD_API_KEY. This is the safer choice: that endpoint can only read.
// Peer endpoints (IP:port) are in both payloads and are deliberately dropped here, never stored or shown.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl, fmtBitRate, fmtBytes } from './util.ts';

/** A peer reduced to what we use. `key` identifies it across polls; it is never displayed. */
export interface WgPeer {
  key: string;
  name: string;
  /** ms epoch of the latest handshake, undefined = never */
  handshakeAt?: number;
  rx: number;
  tx: number;
}

/** A peer counts as connected when it completed a handshake within this window. */
export const CONNECTED_MS = 3 * 60_000;

interface RawClient {
  id?: number | string;
  name?: string;
  publicKey?: string;
  latestHandshakeAt?: string | number | null;
  transferRx?: number | null;
  transferTx?: number | null;
}

/**
 * Normalise `/api/client` (a bare array in v15.x, `{ clients: [...] }` in newer paged builds) or the
 * `/metrics/json` object (`{ wireguard_*_peers, clients: [...] }`). Anything else is an error, not "no peers".
 */
export function parsePeers(body: unknown): WgPeer[] {
  const list = Array.isArray(body) ? body : (body as { clients?: unknown } | null)?.clients;
  if (!Array.isArray(list)) throw new Error('wireguard: unexpected response shape');
  return (list as RawClient[]).map((c, i) => {
    const hs = c.latestHandshakeAt == null ? undefined : typeof c.latestHandshakeAt === 'number' ? c.latestHandshakeAt : Date.parse(c.latestHandshakeAt);
    const name = typeof c.name === 'string' && c.name ? c.name : `peer ${i + 1}`;
    return {
      key: String(c.publicKey ?? c.id ?? name),
      name,
      handshakeAt: hs !== undefined && Number.isFinite(hs) ? hs : undefined,
      rx: Math.max(0, Number(c.transferRx) || 0),
      tx: Math.max(0, Number(c.transferTx) || 0),
    };
  });
}

export const isConnected = (p: WgPeer, now: number) => p.handshakeAt !== undefined && now - p.handshakeAt < CONNECTED_MS;

export interface WgPrev {
  at: number;
  totals: Map<string, { rx: number; tx: number }>;
  connected: Set<string>;
}

export function snapshotOf(peers: WgPeer[], now: number): WgPrev {
  return {
    at: now,
    totals: new Map(peers.map((p) => [p.key, { rx: p.rx, tx: p.tx }])),
    connected: new Set(peers.filter((p) => isConnected(p, now)).map((p) => p.key)),
  };
}

/**
 * Rates come from per-peer counter deltas: per peer so adding/removing one does not look like a burst, and clamped
 * at 0 because the counters reset when the interface restarts. rx/tx are the server's view (rx = from peers).
 */
export function mapWireguard(peers: WgPeer[], now: number, prev?: WgPrev): Entity {
  const connected = peers.filter((p) => isConnected(p, now)).length;
  const metrics: Record<string, number> = { peers: peers.length, connected };
  let detail = `${connected}/${peers.length} peers connected`;
  if (prev && now > prev.at) {
    const secs = (now - prev.at) / 1000;
    let drx = 0;
    let dtx = 0;
    for (const p of peers) {
      const was = prev.totals.get(p.key);
      if (!was) continue;
      drx += Math.max(0, p.rx - was.rx);
      dtx += Math.max(0, p.tx - was.tx);
    }
    metrics.rx = Math.round(drx / secs);
    metrics.tx = Math.round(dtx / secs);
    if (metrics.rx || metrics.tx) detail += ` · ↓${fmtBitRate(metrics.rx)} ↑${fmtBitRate(metrics.tx)}`;
  }
  return {
    id: 'wireguard:wg-easy',
    kind: 'service',
    label: 'wg-easy',
    source: 'wireguard',
    keys: ['app:wg-easy', 'svc:wg-easy'],
    weak: true,
    category: 'network',
    status: 'ok',
    metrics,
    detail,
  };
}

/** Lines for peers whose connected state flipped. First poll (no `prev`) is silent. Never mentions endpoints. */
export function wireguardEvents(peers: WgPeer[], now: number, prev: WgPrev | undefined, showNames: boolean): NewEvent[] {
  if (!prev) return [];
  const out: NewEvent[] = [];
  const mk = (p: WgPeer, what: string): NewEvent => ({
    source: 'wireguard',
    level: 'info',
    text: `${showNames ? p.name : 'a peer'} ${what}`,
    target: 'wireguard:wg-easy',
  });
  for (const p of peers) {
    const isNow = isConnected(p, now);
    const was = prev.connected.has(p.key);
    if (isNow && !was) out.push(mk(p, 'connected'));
    else if (!isNow && was) out.push(mk(p, 'disconnected'));
  }
  return out;
}

export function wireguardAdapter(cfg: Config['wireguard']): Adapter {
  let prev: WgPrev | undefined;
  let emit: ((e: NewEvent) => void) | null = null;
  const base = baseUrl(cfg.url);
  const useBasic = !!(cfg.user && cfg.password);

  async function fetchBody(signal: AbortSignal): Promise<unknown> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (useBasic) headers.authorization = `Basic ${Buffer.from(`${cfg.user}:${cfg.password}`).toString('base64')}`;
    else if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    let res: Response;
    try {
      res = await fetch(`${base}${useBasic ? '/api/client' : '/metrics/json'}`, { signal, headers });
    } catch (err) {
      if (signal.aborted) throw new Error('wireguard: timed out');
      const e = err as Error & { cause?: { code?: string } };
      throw new Error(`wireguard: ${e.cause?.code ?? e.message}`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      // never the URL or credentials; 400 on /metrics/json = metrics not enabled in the admin UI
      const hint =
        res.status === 401 || res.status === 403
          ? ' (check WIREGUARD_USER/PASSWORD or the metrics password)'
          : !useBasic && res.status === 400
            ? ' (enable metrics in wg-easy admin, or set WIREGUARD_USER/PASSWORD)'
            : '';
      throw new Error(`wireguard: HTTP ${res.status}${hint}`);
    }
    try {
      return await res.json();
    } catch {
      throw new Error('wireguard: response is not JSON');
    }
  }

  return {
    id: 'wireguard',
    label: 'WireGuard',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const now = Date.now();
      const peers = parsePeers(await fetchBody(signal));
      const entity = mapWireguard(peers, now, prev);
      for (const e of wireguardEvents(peers, now, prev, cfg.showNames)) emit?.(e);
      prev = snapshotOf(peers, now);
      return { entities: [entity] };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
