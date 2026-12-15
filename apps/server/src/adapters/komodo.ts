// Komodo (deploy tool): stack and server state plus deploy lines. Read API only: POST {url}/read with
// {type, params}; never /execute. Stacks are weak bodies keyed `stack:<name>` so they merge with Docker's compose
// projects; servers are weak `host:<name>`.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import { hostKey } from './keys.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl } from './util.ts';
import {
  type KomodoAlertItem,
  type KomodoProcedureItem,
  type KomodoServerItem,
  type KomodoStackItem,
  type KomodoUpdateItem,
  type SeenUpdates,
  alertEvents,
  mapServers,
  mapStacks,
  openAlertLevels,
  procedureEvents,
  updateAvailableEvents,
  updateEvents,
} from './komodo-map.ts';

/** `Local=the-ark,x=y` -> Komodo server name (lower-cased) -> host name. */
export function parseHostAliases(spec: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of spec.split(',')) {
    const [from, to] = part.split('=').map((x) => x.trim());
    if (from && to) m.set(from.toLowerCase(), to);
  }
  return m;
}

/** Make Komodo's server/stack bodies point at the real host key, so they merge into that host instead of floating. */
export function applyHostAliases(entities: Entity[], aliases: Map<string, string>): Entity[] {
  if (!aliases.size) return entities;
  const key = (name: string) => hostKey(aliases.get(name.toLowerCase()) ?? name);
  return entities.map((e) => {
    if (e.kind === 'host') return { ...e, label: aliases.get(e.label.toLowerCase()) ?? e.label, keys: [key(e.label)] };
    const m = /^key:host:(.+)$/.exec(e.parent ?? '');
    const real = m && [...aliases].find(([from]) => hostKey(from) === `host:${m[1]}`);
    return real ? { ...e, parent: `key:${hostKey(real[1])}` } : e;
  });
}

export function komodoAdapter(cfg: Config['komodo']): Adapter {
  const aliases = parseHostAliases(cfg.hosts ?? '');
  const base = baseUrl(cfg.url);
  let emit: ((e: NewEvent) => void) | null = null;
  let seenUpdates: SeenUpdates | undefined;
  let seenProcs: SeenUpdates | undefined;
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

      // Procedures (backup, cleanup, key rotation) are garnish too; the poll-* plumbing is excluded in the query.
      const procs = await read<KomodoProcedureItem[]>('ListProcedures', {}, signal).catch(() => undefined);
      const procUpdates = procs
        ? await read<{ updates?: KomodoUpdateItem[] }>('ListUpdates', { query: { 'target.type': 'Procedure', 'target.id': { $nin: procs.filter((p) => /^poll-/i.test(p.name)).map((p) => p.id) } } }, signal).then((r) => r.updates, () => undefined)
        : undefined;

      const out: NewEvent[] = [];
      if (procs && procUpdates) {
        const r = procedureEvents(seenProcs, procUpdates, new Map(procs.map((p) => [p.id, p.name])));
        seenProcs = r.seen;
        out.push(...r.events);
      }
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

      return { entities: applyHostAliases([...mapServers(servers, openAlertLevels(alerts ?? [])), ...mapStacks(stacks)], aliases) };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
