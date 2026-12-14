// Komodo (deploy tool): stack and server state plus deploy lines. Read API only: POST {url}/read with
// {type, params}; never /execute. Stacks are weak bodies keyed `stack:<name>` so they merge with Docker's compose
// projects; servers are weak `host:<name>`.
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl } from './util.ts';
import {
  type KomodoAlertItem,
  type KomodoServerItem,
  type KomodoStackItem,
  type KomodoUpdateItem,
  type SeenUpdates,
  alertEvents,
  mapServers,
  mapStacks,
  openAlertLevels,
  updateAvailableEvents,
  updateEvents,
} from './komodo-map.ts';

export function komodoAdapter(cfg: Config['komodo']): Adapter {
  const base = baseUrl(cfg.url);
  let emit: ((e: NewEvent) => void) | null = null;
  let seenUpdates: SeenUpdates | undefined;
  let seenAvail: Set<string> | undefined;
  let seenAlerts: Set<string> | undefined;

  /** One read request. Errors name the reason, never the URL or the key pair. */
  async function read<T>(type: string, params: object, signal: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${base}/read`, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'x-api-secret': cfg.apiSecret },
        body: JSON.stringify({ type, params }),
      });
    } catch (err) {
      if (signal.aborted) throw new Error('komodo: timed out');
      const e = err as Error & { cause?: { code?: string; message?: string } };
      throw new Error(`komodo: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`komodo: HTTP ${res.status}${res.status === 401 ? ' (check API key and secret)' : ''}`);
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new Error('komodo: response is not JSON');
    }
  }

  return {
    id: 'komodo',
    label: 'Komodo',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const [stacks, servers] = await Promise.all([
        read<KomodoStackItem[]>('ListStacks', {}, signal),
        read<KomodoServerItem[]>('ListServers', {}, signal),
      ]);
      // Updates and alerts are garnish: if they fail the bodies still show, and the next poll catches up
      const [updates, alerts] = await Promise.all([
        read<{ updates?: KomodoUpdateItem[] }>('ListUpdates', { query: { 'target.type': 'Stack' } }, signal).then((r) => r.updates, () => undefined),
        read<{ alerts?: KomodoAlertItem[] }>('ListAlerts', { query: { resolved: false } }, signal).then((r) => r.alerts, () => undefined),
      ]);

      const out: NewEvent[] = [];
      if (updates) {
        const r = updateEvents(seenUpdates, updates, new Map(stacks.map((s) => [s.id, s.name])));
        seenUpdates = r.seen;
        for (const { updateId: _id, ...ev } of r.events) out.push(ev);
      }
      const av = updateAvailableEvents(seenAvail, stacks);
      seenAvail = av.keys;
      out.push(...av.events);
      if (alerts) {
        const r = alertEvents(seenAlerts, alerts);
        seenAlerts = r.seen;
        out.push(...r.events);
      }
      for (const ev of out) emit?.(ev);

      return { entities: [...mapServers(servers, openAlertLevels(alerts ?? [])), ...mapStacks(stacks)] };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
