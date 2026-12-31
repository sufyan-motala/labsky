// Komodo (deploy tool): stack and server state plus deploy lines. Read API only: POST {url}/read with
// {type, params}; never /execute. Stacks are weak bodies keyed `stack:<name>` so they merge with Docker's compose
// projects; servers are weak `host:<name>`.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import { hostKey } from './keys.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl, getJson, objects, softSignal } from './util.ts';
import {
  type KomodoAlertItem,
  type KomodoProcedureItem,
  type KomodoServerItem,
  type KomodoStackItem,
  type KomodoUpdateItem,
  type SeenUpdates,
  type UnreadStacks,
  alertEvents,
  mapServers,
  mapStacks,
  openAlertLevels,
  procedureEvents,
  updateAvailableEvents,
  updateEvents,
} from './komodo-map.ts';

/** `Local=orion,x=y` -> Komodo server name (lower-cased) -> host name. */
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

/** How long a failing ListAlerts keeps the last answer. After that an alert may be long resolved, so it stops counting. */
export const ALERTS_KEEP_MS = 60 * 60_000;

export function komodoAdapter(cfg: Config['komodo']): Adapter {
  const aliases = parseHostAliases(cfg.hosts ?? '');
  const base = baseUrl(cfg.url);
  let emit: ((e: NewEvent) => void) | null = null;
  let seenUpdates: SeenUpdates | undefined;
  let seenProcs: SeenUpdates | undefined;
  let seenAvail: Set<string> | undefined;
  let unreadStacks: UnreadStacks | undefined;
  let seenAlerts: Set<string> | undefined;
  let openAlerts: { levels: ReturnType<typeof openAlertLevels>; at: number } | undefined;

  /** One read request. Errors name the reason, never the URL or the key pair. */
  const read = <T>(type: string, params: object, signal: AbortSignal): Promise<T> =>
    getJson<T>(`${base}/read`, signal, 'komodo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'x-api-secret': cfg.apiSecret },
      body: JSON.stringify({ type, params }),
      hint: (st) => (st === 401 ? ' (check API key and secret)' : ''),
    });

  /** A read the poll can do without: undefined when it fails or the answer (or its `field`) is not a list. */
  const optional = async <T>(type: string, params: object, signal: AbortSignal, field?: string) => {
    const r = await read<Record<string, unknown> | null>(type, params, signal).catch(() => undefined);
    return objects((field ? r?.[field] : r) as T[] | undefined);
  };

  /** Procedures (backup, cleanup, key rotation) and their runs; the poll-* plumbing is excluded in the query. */
  const procedures = async (signal: AbortSignal) => {
    const procs = await optional<KomodoProcedureItem>('ListProcedures', {}, signal);
    if (!procs) return [undefined, undefined] as const;
    const skip = procs.filter((p) => /^poll-/i.test(p.name)).map((p) => p.id);
    const query = { 'target.type': 'Procedure', 'target.id': { $nin: skip } };
    return [procs, await optional<KomodoUpdateItem>('ListUpdates', { query }, signal, 'updates')] as const;
  };

  return {
    id: 'komodo',
    label: 'Komodo',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const soft = softSignal(signal, cfg.intervalMs);
      const [stacks, servers] = await Promise.all([
        read<KomodoStackItem[]>('ListStacks', {}, signal),
        read<KomodoServerItem[]>('ListServers', {}, signal),
      ]);
      // Before anything is marked as seen: a poll that fails on a bad row later would repeat old news when it recovers.
      if ([...stacks, ...servers].some((r) => typeof r?.name !== 'string'))
        throw new Error('komodo: unexpected response shape');
      // The rest is garnish: if it fails or hangs the bodies still show, and the next poll catches up. Open alerts keep
      // their last answer meanwhile: one failed request must not turn an alerting server green.
      const [updates, alerts, [procs, procUpdates]] = await Promise.all([
        optional<KomodoUpdateItem>('ListUpdates', { query: { 'target.type': 'Stack' } }, soft, 'updates'),
        optional<KomodoAlertItem>('ListAlerts', { query: { resolved: false } }, soft, 'alerts'),
        procedures(soft),
      ]);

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
      const av = updateAvailableEvents(seenAvail, stacks, unreadStacks);
      seenAvail = av.keys;
      unreadStacks = av.unread;
      out.push(...av.events);
      if (alerts) {
        const r = alertEvents(seenAlerts, alerts);
        seenAlerts = r.seen;
        out.push(...r.events);
        openAlerts = { levels: openAlertLevels(alerts), at: Date.now() };
      } else if (openAlerts && Date.now() - openAlerts.at >= ALERTS_KEEP_MS) openAlerts = undefined;
      for (const ev of out) emit?.(ev);

      return {
        entities: applyHostAliases([...mapServers(servers, openAlerts?.levels), ...mapStacks(stacks)], aliases),
      };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
