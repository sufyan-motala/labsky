// Pure mapping for the Komodo adapter: ListStacks / ListServers / ListUpdates / ListAlerts responses -> entities
// and terminal lines. No network here, so it is all testable with fixtures.
import type { Entity, Level, Status } from '@labsky/model';
import type { NewEvent } from '../store.ts';
import { hostKey } from './keys.ts';

export interface KomodoStackItem {
  id: string;
  name: string;
  info?: {
    server_name?: string;
    state?: string;
    status?: string;
    project_missing?: boolean;
    /** An entry can be null: it says nothing about an update, and must not cost the stack its state or lines. */
    services?: Array<{ service?: string; update_available?: boolean } | null>;
  };
}

export interface KomodoServerItem {
  id: string;
  name: string;
  info?: {
    state?: string;
    stats?: {
      cpu_perc?: number;
      mem_used_gb?: number;
      mem_total_gb?: number;
      disk_used_gb?: number;
      disk_total_gb?: number;
      load_average?: { one?: number };
    };
  };
}

export interface KomodoUpdateItem {
  id: string;
  operation: string;
  start_ts: number;
  success?: boolean;
  status?: string; // Queued | InProgress | Complete
  target?: { type: string; id?: string };
}

export interface KomodoAlertItem {
  _id?: { $oid?: string };
  ts: number;
  resolved?: boolean;
  level?: string; // OK | WARNING | CRITICAL
  target?: { type: string; id?: string };
  data?: { type?: string; data?: { name?: string } };
}

const stackId = (name: string) => `komodo:stack/${name}`;
const serverId = (name: string) => `komodo:server/${name}`;

/** Komodo stack states: running, deploying, paused, stopped, created, restarting, dead, removing, unhealthy, down, unknown. */
export function stackStatus(state: string | undefined): Status {
  switch (state) {
    case 'running':
    case 'deploying':
    case 'restarting':
      return 'ok';
    case 'unhealthy':
      return 'warn';
    case 'dead':
      return 'crit';
    case 'paused':
    case 'stopped':
    case 'created':
    case 'removing':
    case 'down':
      return 'down';
    default:
      return 'unknown';
  }
}

export function mapStacks(stacks: KomodoStackItem[]): Entity[] {
  return stacks.map((s) => {
    const info = s.info ?? {};
    const state = info.state ?? 'unknown';
    const updates = (info.services ?? []).filter((x) => x?.update_available).length;
    let status = stackStatus(state);
    if (status === 'ok' && info.project_missing) status = 'warn';
    let detail = info.status && info.status !== state ? `${state} · ${info.status}` : state;
    if (info.project_missing) detail = 'project files missing';
    else if (updates && status === 'ok') detail = 'update available';
    else if (updates) detail += ' · update available';
    return {
      id: stackId(s.name),
      kind: 'stack',
      label: s.name,
      status,
      source: 'komodo',
      // Docker already reports this compose project: the container-side body stays primary, this adds state
      keys: [`stack:${s.name.toLowerCase()}`],
      weak: true,
      category: 'infra',
      // Komodo's server name is only a hint: it resolves when some source reports that host, else the body floats
      ...(info.server_name ? { parent: `key:${hostKey(info.server_name)}` } : {}),
      ...(updates ? { metrics: { updates } } : {}),
      detail,
    };
  });
}

/** Open (unresolved) alerts per server id, worst level wins. */
export function openAlertLevels(alerts: KomodoAlertItem[]): Map<string, 'warn' | 'crit'> {
  const out = new Map<string, 'warn' | 'crit'>();
  for (const a of alerts) {
    if (a.resolved || a.target?.type !== 'Server' || !a.target.id) continue;
    const lvl = a.level === 'CRITICAL' ? 'crit' : a.level === 'WARNING' ? 'warn' : undefined;
    if (!lvl) continue;
    if (lvl === 'crit' || !out.has(a.target.id)) out.set(a.target.id, lvl);
  }
  return out;
}

const frac = (v: number | undefined, total: number | undefined) =>
  v !== undefined && total ? Math.min(1, Math.max(0, v / total)) : undefined;

export function mapServers(servers: KomodoServerItem[], alerts: Map<string, 'warn' | 'crit'> = new Map()): Entity[] {
  return servers.map((s) => {
    const info = s.info ?? {};
    const st = info.stats ?? {};
    const metrics: Record<string, number> = {};
    if (st.cpu_perc !== undefined) metrics.cpu = Math.min(1, Math.max(0, st.cpu_perc / 100));
    const mem = frac(st.mem_used_gb, st.mem_total_gb);
    if (mem !== undefined) metrics.mem = mem;
    const disk = frac(st.disk_used_gb, st.disk_total_gb);
    if (disk !== undefined) metrics.disk = disk;
    if (st.load_average?.one !== undefined) metrics.load = st.load_average.one;
    let status: Status = 'ok';
    let detail = 'connected';
    if (info.state === 'NotOk') {
      status = 'warn';
      detail = 'Komodo cannot reach it';
    } else if (info.state === 'Disabled') {
      status = 'unknown';
      detail = 'disabled in Komodo';
    } else if (alerts.has(s.id)) {
      status = alerts.get(s.id) as 'warn' | 'crit';
      detail = 'open alert';
    }
    return {
      id: serverId(s.name),
      kind: 'host',
      label: s.name,
      status,
      source: 'komodo',
      keys: [hostKey(s.name)],
      weak: true,
      category: 'infra',
      ...(Object.keys(metrics).length ? { metrics } : {}),
      detail,
    };
  });
}

/** Operations worth a terminal line, as a verb. Config edits (Update*, Create*, Write*) are not news. */
const OP_VERB: Array<[RegExp, string]> = [
  [/^Deploy/, 'deploy'],
  [/^Destroy/, 'destroy'],
  [/^Pull/, 'pull'],
  [/^Restart/, 'restart'],
  [/^Start/, 'start'],
  [/^Stop/, 'stop'],
  [/^Pause/, 'pause'],
  [/^Unpause/, 'unpause'],
];

export const opVerb = (op: string): string | undefined => OP_VERB.find(([re]) => re.test(op))?.[1];

/** Who triggered an update is deliberately not read: lines say what happened to which stack, never who. */
export interface UpdateLine extends NewEvent {
  /** Update id the line is about */
  updateId: string;
}

const PAST: Record<string, string> = {
  deploy: 'deployed',
  destroy: 'destroyed',
  pull: 'pulled',
  restart: 'restarted',
  start: 'started',
  stop: 'stopped',
  pause: 'paused',
  unpause: 'unpaused',
};

/**
 * How long after its start a run first met now still counts as news now. Covers the wait for the next answer (a failed
 * request or two, a long poll interval) without letting an old run pass for the latest thing that happened.
 */
const FIRST_SEEN_MS = 2 * 60_000;

/**
 * When a live line was news. Komodo lists only when a run started, and `ts` must stay that: a restarted server seeds
 * the same line from the same list, and open pages recognise it by its time. A run seen running that is now complete
 * finished just now; one met for the first time is dated by its start, since nobody knows when it finished.
 */
const newsAt = (u: KomodoUpdateItem, seen: SeenUpdates, now: number): number =>
  seen.get(u.id) === 'running' ? now : Math.min(now, u.start_ts + FIRST_SEEN_MS);

/** Oldest start first. A run is never older news than one on the same body that started before it. */
function inOrder<T extends NewEvent>(events: T[]): T[] {
  events.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  const newest = new Map<string | undefined, number>();
  for (const e of events) {
    if (e.seenTs === undefined) continue; // seeded history
    e.seenTs = Math.max(e.seenTs, newest.get(e.target) ?? 0);
    newest.set(e.target, e.seenTs);
  }
  return events;
}

function lineFor(u: KomodoUpdateItem, name: string, phase: 'started' | 'done'): UpdateLine | undefined {
  const verb = opVerb(u.operation);
  if (!verb) return undefined;
  const base = { source: 'komodo', target: stackId(name), ts: u.start_ts, updateId: u.id };
  if (phase === 'started') return { ...base, level: 'info', text: `${name}: ${verb} started` };
  // A deploy that lands is a golden comet from Komodo to the stack; one that fails is a supernova on it.
  if (u.success === false)
    return { ...base, level: verb === 'deploy' ? 'crit' : 'warn', text: `${name}: ${verb} failed` };
  return verb === 'deploy'
    ? { ...base, level: 'info', text: `${name}: ${PAST[verb]}`, actor: '~komodo', fx: 'deploy' }
    : { ...base, level: 'info', text: `${name}: ${PAST[verb]}` };
}

export interface KomodoProcedureItem {
  id: string;
  name: string;
}

/**
 * Lines for Komodo procedures (backups, cleanups, key rotation). The `poll-*` procedures that redeploy a stack every
 * minute are left out: they are plumbing, and their results show up as the deploys themselves. Same seen-map memory as
 * `updateEvents`; the first poll seeds the newest few with their real times.
 */
export function procedureEvents(
  seen: SeenUpdates | undefined,
  updates: KomodoUpdateItem[],
  procedures: Map<string, string>,
  seed = 3,
  now = Date.now(),
): { events: NewEvent[]; seen: SeenUpdates } {
  const next: SeenUpdates = new Map();
  const events: NewEvent[] = [];
  for (const u of updates) {
    if (u.target?.type !== 'Procedure' || !/^RunProcedure/.test(u.operation)) continue;
    const name = u.target.id ? procedures.get(u.target.id) : undefined;
    if (!name || /^poll-/i.test(name)) continue;
    const complete = u.status === 'Complete';
    const prev = seen?.get(u.id);
    next.set(u.id, complete ? 'done' : 'running');
    if (prev === 'done' || (prev === 'running' && !complete)) continue;
    const base = { source: 'komodo', target: '~komodo', ts: u.start_ts, ...(seen && { seenTs: newsAt(u, seen, now) }) };
    if (!complete) events.push({ ...base, level: 'info', text: `${name}: started` });
    else
      events.push(
        u.success === false
          ? { ...base, level: 'warn', text: `${name}: failed` }
          : { ...base, level: 'info', text: `${name}: finished` },
      );
  }
  if (!seen) events.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)).splice(seed);
  return { events: inOrder(events), seen: next };
}

export type SeenUpdates = Map<string, 'running' | 'done'>;

/**
 * Terminal lines for stack updates. `seen` is the adapter's memory (update id -> last phase reported); undefined = first
 * poll, which seeds at most `seed` of the most recent lines with their real timestamps. Nothing is ever repeated.
 */
export function updateEvents(
  seen: SeenUpdates | undefined,
  updates: KomodoUpdateItem[],
  stackNames: Map<string, string>,
  seed = 3,
  now = Date.now(),
): { events: UpdateLine[]; seen: SeenUpdates } {
  const next: SeenUpdates = new Map();
  const events: UpdateLine[] = [];
  for (const u of updates) {
    if (u.target?.type !== 'Stack') continue;
    const name = u.target.id ? stackNames.get(u.target.id) : undefined;
    if (!name) continue;
    const complete = u.status === 'Complete';
    const prev = seen?.get(u.id);
    next.set(u.id, complete ? 'done' : 'running');
    if (prev === 'done' || (prev === 'running' && !complete)) continue;
    const l = lineFor(u, name, complete ? 'done' : 'started');
    if (l) events.push({ ...l, ...(seen && { seenTs: newsAt(u, seen, now) }) });
  }
  if (!seen) events.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)).splice(seed);
  return { events: inOrder(events), seen: next };
}

/** Stacks whose first poll had null service entries, and no full answer since -> the services read so far. */
export type UnreadStacks = Map<string, Set<string>>;

/**
 * Lines for stack/service image updates that just appeared. `prev` undefined = first poll: say nothing. A service that
 * was null on the first poll (`unread`) stays silent the first time it is read.
 */
export function updateAvailableEvents(
  prev: Set<string> | undefined,
  stacks: KomodoStackItem[],
  unread?: UnreadStacks,
): { events: NewEvent[]; keys: Set<string>; unread: UnreadStacks } {
  const keys = new Set<string>();
  const nextUnread: UnreadStacks = new Map();
  const events: NewEvent[] = [];
  for (const s of stacks) {
    const services = s.info?.services ?? [];
    const read = prev ? unread?.get(s.name) : new Set<string>();
    const hit = services.filter((x) => x?.update_available).map((x) => x?.service ?? 'service');
    for (const svc of hit) {
      const k = `${s.name}/${svc}`;
      keys.add(k);
      if (prev && !prev.has(k) && (!read || read.has(svc)))
        events.push({
          source: 'komodo',
          level: 'info',
          text: `${s.name}: update available for ${svc}`,
          target: stackId(s.name),
        });
    }
    // A null entry may be any service this answer does not name: keep what was known, or its line repeats next time.
    if (services.includes(null)) {
      const named = services.flatMap((x) => (x ? [x.service ?? 'service'] : []));
      const namedKeys = new Set(named.map((n) => `${s.name}/${n}`));
      for (const k of prev ?? []) if (k.startsWith(`${s.name}/`) && !namedKeys.has(k)) keys.add(k);
      if (read) nextUnread.set(s.name, new Set([...read, ...named]));
    }
  }
  return { events, keys, unread: nextUnread };
}

const ALERT_LEVEL: Record<string, Level> = { WARNING: 'warn', CRITICAL: 'crit' };

/** Lines for alerts opened since the previous poll. `seen` undefined = first poll: say nothing (the status already shows it). */
export function alertEvents(
  seen: Set<string> | undefined,
  alerts: KomodoAlertItem[],
): { events: NewEvent[]; seen: Set<string> } {
  const next = new Set<string>();
  const events: NewEvent[] = [];
  for (const a of alerts) {
    const id = a._id?.$oid;
    if (!id || a.resolved) continue;
    next.add(id);
    const level = a.level ? ALERT_LEVEL[a.level] : undefined;
    if (!seen || seen.has(id) || !level || a.target?.type !== 'Server') continue;
    const name = a.data?.data?.name;
    if (!name) continue;
    const what = (a.data?.type ?? 'alert')
      .replace(/^Server/, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase();
    events.push({ source: 'komodo', level, text: `${name}: ${what} alert`, target: serverId(name), ts: a.ts });
  }
  return { events, seen: next };
}
