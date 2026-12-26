// Unraid (GraphQL API, Viewer-role key): the server as a weak host, its array/parity/cache drives as disks, VMs as stacks.
// Read-only: only `query` documents are ever sent.
import type { Edge, Entity, Status } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter, PollResult } from './types.ts';
import { hostKey } from './keys.ts';
import { baseUrl, fmtBytes, getJson, objects, softSignal } from './util.ts';
import { ROW_WAIT_MS, newestOf, toMs } from './digest.ts';

export interface UnraidDisk {
  name?: string;
  device?: string;
  status?: string;
  temp?: number | null;
  size?: number | null; // KiB
  fsSize?: number | null; // KiB
  fsUsed?: number | null; // KiB
  type?: string;
  id?: string; // "<flash guid>:<MODEL>_<SERIAL>"
  numErrors?: number | null;
  rotational?: boolean | null;
}

export interface UnraidArrayData {
  server?: { name?: string; status?: string } | null;
  info?: { os?: { hostname?: string } } | null;
  array?: {
    state?: string;
    capacity?: { kilobytes?: { free?: string; used?: string; total?: string } };
    parityCheckStatus?: {
      status?: string;
      running?: boolean | null;
      paused?: boolean | null;
      progress?: number | null;
      errors?: number | null;
    } | null;
    parities?: UnraidDisk[];
    disks?: UnraidDisk[];
    caches?: UnraidDisk[];
  } | null;
}

export interface UnraidVm {
  id?: string;
  name?: string;
  state?: string;
}

const QUERY = `{ server { name status } info { os { hostname } } array { state
  capacity { kilobytes { used total } }
  parityCheckStatus { status running paused progress errors }
  parities { name device status temp size numErrors id }
  disks { name device status temp size fsSize fsUsed type id numErrors rotational }
  caches { name device status temp size fsSize fsUsed type id numErrors rotational } } }`;
const VM_QUERY = '{ vms { domains { id name state } } }';

/** What else the API knows that is worth a line: Unraid's own notifications, the mover, and share fill. All optional. */
export interface UnraidNotification {
  id?: string;
  title?: string;
  subject?: string;
  importance?: string; // INFO | WARNING | ALERT
  timestamp?: string;
}

export interface UnraidExtras {
  vars?: { shareMoverActive?: boolean | null } | null;
  shares?: { name?: string; free?: number | null; used?: number | null }[] | null; // KiB; shares on one pool report the pool's numbers
  notifications?: {
    overview?: { unread?: { info?: number; warning?: number; alert?: number; total?: number } | null } | null;
    list?: UnraidNotification[] | null;
  } | null;
}

/** The list is a window on the newest unread notifications: reading one lets an older one move up into it. */
const NOTIFICATION_ROWS = 10;
const EXTRAS_QUERY = `{ vars { shareMoverActive } shares { name free used }
  notifications { overview { unread { info warning alert total } } list(filter: { type: UNREAD, offset: 0, limit: ${NOTIFICATION_ROWS} }) { id title subject importance timestamp } } }`;

const KIB = 1024;
const HDD_WARN_C = 50;
const SSD_WARN_C = 65; // NVMe runs hotter by design
const FULL_WARN = 0.95;
const TEMP_HYSTERESIS_C = 3; // a hot disk is "cooled down" only this far below its limit, so one at the line cannot flap
const MAX_EVENTS_PER_POLL = 5;

/** Unraid's ArrayDiskStatus: DISK_OK / DISK_NEW are fine; empty slots are skipped by the caller; the rest need a person. */
function diskStatus(d: UnraidDisk): { status: Status; why?: string } {
  const s = d.status ?? '';
  if (s === 'DISK_OK') {
    // fall through to temp/errors/fill below
  } else if (s === 'DISK_NP' || s === 'DISK_NP_DSBL' || s === 'DISK_NP_MISSING') {
    return s === 'DISK_NP' ? { status: 'unknown' } : { status: 'crit', why: 'missing' };
  } else if (s === 'DISK_NEW') {
    return { status: 'warn', why: 'new disk' };
  } else if (s) {
    return { status: 'crit', why: s === 'DISK_DSBL' ? 'disabled' : s.replace(/^DISK_/, '').toLowerCase() };
  } else return { status: 'unknown' };
  const limit = d.rotational === false ? SSD_WARN_C : HDD_WARN_C;
  if (typeof d.temp === 'number' && d.temp >= limit) return { status: 'warn', why: `hot ${d.temp}°C` };
  if (d.numErrors && d.numErrors > 0) return { status: 'warn', why: `${d.numErrors} errors` };
  if (d.fsSize && d.fsUsed && d.fsUsed / d.fsSize >= FULL_WARN) return { status: 'warn', why: 'nearly full' };
  return { status: 'ok' };
}

const worst = (a: Status, b: Status): Status => {
  const rank: Record<Status, number> = { ok: 0, unknown: 1, down: 2, warn: 3, crit: 4 };
  return rank[b] > rank[a] ? b : a;
};

/** Serial = the part of the id after the last "_" (model names may contain "-" but not our separator of interest). */
function serialOf(d: UnraidDisk): string | undefined {
  const tail = d.id?.split(':').at(-1);
  if (!tail) return undefined;
  const s = tail.includes('_') ? tail.slice(tail.lastIndexOf('_') + 1) : tail;
  return s || undefined;
}

function modelOf(d: UnraidDisk): string | undefined {
  const tail = d.id?.split(':').at(-1);
  return tail?.includes('_') ? tail.slice(0, tail.lastIndexOf('_')) : undefined;
}

/** Pure: GraphQL data -> entities. Tested with a fixture. */
export function mapUnraid(data: UnraidArrayData, vms: UnraidVm[] = [], extras?: UnraidExtras): PollResult {
  const arr = data.array;
  if (!arr) throw new Error('unraid: no array in response');
  const name = data.server?.name || data.info?.os?.hostname;
  if (!name) throw new Error('unraid: server has no name');
  const hostId = `unraid:host/${name.toLowerCase()}`;
  const _parent = `key:${hostKey(name)}`;

  const entities: Entity[] = [];
  const cacheIds: string[] = [];
  const dataIds: string[] = [];
  let hostStatus: Status = 'ok';
  const notes: string[] = [];
  const pools = { array: [0, 0], cache: [0, 0] }; // [used, total] KiB

  const addDisk = (d: UnraidDisk, role: 'parity' | 'data' | 'cache') => {
    if (!d.name || d.status === 'DISK_NP') return; // unassigned slot
    const { status, why } = diskStatus(d);
    const serial = serialOf(d);
    const metrics: Record<string, number> = {};
    if (typeof d.temp === 'number') metrics.temp = d.temp; // null = spun down: omit
    if (d.size) metrics.size = d.size * KIB;
    if (d.fsUsed != null && d.fsSize) {
      metrics.used = d.fsUsed * KIB;
      metrics.disk = d.fsUsed / d.fsSize;
      const pool = role === 'cache' ? pools.cache : role === 'data' ? pools.array : null;
      if (pool) {
        pool[0] += d.fsUsed;
        pool[1] += d.fsSize;
      }
    }
    entities.push({
      id: `unraid:disk/${d.name.toLowerCase()}`,
      kind: 'disk',
      label: d.name,
      status,
      source: 'unraid',
      parent: hostId,
      // Scrutiny keys by WWN, which Unraid does not expose; the serial key lets a source that knows both stitch.
      keys: serial ? [`disk:${serial.toLowerCase()}`] : undefined,
      category: 'storage',
      metrics,
      detail: [
        role === 'parity' ? 'parity' : role === 'cache' ? 'cache' : undefined,
        modelOf(d),
        d.size ? fmtBytes(d.size * KIB, 1000) : undefined,
        why,
      ]
        .filter(Boolean)
        .join(' · '),
    });
    if (role === 'cache') cacheIds.push(`unraid:disk/${d.name.toLowerCase()}`);
    else if (role === 'data') dataIds.push(`unraid:disk/${d.name.toLowerCase()}`);
    if (status === 'crit' || status === 'warn') {
      hostStatus = worst(hostStatus, status === 'crit' ? 'warn' : status); // a bad drive flags the disk; the host only warns
      notes.push(`${d.name} ${why ?? status}`);
    }
  };
  for (const d of arr.parities ?? []) addDisk(d, 'parity');
  for (const d of arr.disks ?? []) addDisk(d, 'data');
  for (const d of arr.caches ?? []) addDisk(d, 'cache');

  const metrics: Record<string, number> = {};
  const kb = arr.capacity?.kilobytes;
  const aUsed = Number(kb?.used);
  const aTotal = Number(kb?.total);
  if (aTotal > 0 && Number.isFinite(aUsed)) {
    metrics.arrayUsedPct = (aUsed / aTotal) * 100;
    metrics.disk = aUsed / aTotal;
  } else if (pools.array[1] > 0) {
    metrics.arrayUsedPct = (pools.array[0] / pools.array[1]) * 100;
    metrics.disk = pools.array[0] / pools.array[1];
  }
  if (pools.cache[1] > 0) metrics.cacheUsedPct = (pools.cache[0] / pools.cache[1]) * 100;

  const pc = arr.parityCheckStatus;
  let detail: string;
  if (arr.state && arr.state !== 'STARTED') {
    hostStatus = worst(hostStatus, 'warn');
    detail = `array ${arr.state.toLowerCase().replace(/_/g, ' ')}`;
  } else {
    const parts: string[] = [];
    if (metrics.arrayUsedPct !== undefined) parts.push(`array ${metrics.arrayUsedPct.toFixed(0)}% full`);
    if (pc?.running || pc?.status === 'RUNNING' || pc?.status === 'PAUSED') {
      const pct = Math.round(pc.progress ?? 0);
      metrics.parityProgress = pct / 100;
      parts.push(`parity check ${pc.status === 'PAUSED' || pc.paused ? 'paused' : 'running'} ${pct}%`);
    } else if (pc?.status === 'FAILED') {
      hostStatus = worst(hostStatus, 'warn');
      parts.push('last parity check failed');
    }
    if (pc?.errors) {
      hostStatus = worst(hostStatus, 'warn');
      parts.push(`${pc.errors} parity errors`);
    }
    if (extras?.vars?.shareMoverActive) parts.push('mover running');
    if (notes.length) parts.push(notes.slice(0, 2).join(', '));
    detail = parts.join(' · ');
  }

  const unread = extras?.notifications?.overview?.unread;
  if (extras?.vars) metrics.moverActive = extras.vars.shareMoverActive ? 1 : 0;
  if (unread) metrics.unreadAlerts = (unread.alert ?? 0) + (unread.warning ?? 0);
  if ((unread?.alert ?? 0) > 0) hostStatus = worst(hostStatus, 'warn'); // an unread ALERT is on the host until someone reads it

  entities.unshift({
    id: hostId,
    kind: 'host',
    label: name,
    status: hostStatus,
    source: 'unraid',
    keys: [hostKey(name)],
    weak: true, // docker/node_exporter describe the same box better; we add array fill and parity
    category: 'storage',
    metrics,
    detail,
  });

  for (const v of vms) {
    if (!v.name) continue;
    const s = (v.state ?? '').toUpperCase();
    const status: Status =
      s === 'RUNNING' || s === 'IDLE'
        ? 'ok'
        : s === 'CRASHED'
          ? 'crit'
          : s === 'PAUSED' || s === 'PMSUSPENDED'
            ? 'warn'
            : s === 'SHUTOFF' || s === 'SHUTDOWN'
              ? 'down'
              : 'unknown';
    entities.push({
      id: `unraid:vm/${v.id ?? v.name}`,
      kind: 'stack',
      label: v.name,
      status,
      source: 'unraid',
      parent: hostId,
      category: 'infra',
      detail: `VM ${s.toLowerCase() || 'unknown'}`,
    });
  }
  // While the mover runs, data flows from the cache pool to the array: a beam from each cache drive to each data drive.
  const edges: Edge[] = [];
  if (extras?.vars?.shareMoverActive) {
    for (const from of cacheIds)
      for (const to of dataIds)
        if (edges.length < 6) edges.push({ id: `unraid:mover/${from}>${to}`, from, to, kind: 'flow' });
  }
  return edges.length ? { entities, edges } : { entities };
}

const gql = <T>(
  url: string,
  key: string,
  query: string,
  signal: AbortSignal,
): Promise<{ data?: T; errors?: { message: string }[] }> =>
  getJson(url, signal, 'unraid', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ query }),
  });

export interface UnraidParityRun {
  date?: string; // when the check ended
  duration?: number; // seconds, without pauses
  status?: string; // COMPLETED | CANCELLED | FAILED | ...
  errors?: number | null;
}

const PARITY_HISTORY_QUERY = '{ parityHistory { date duration speed status errors } }';
/** The latest check. Unlike in the history, `date` is its start and `duration` runs to its end, pauses included. */
const PARITY_SPAN_QUERY = '{ array { parityCheckStatus { date duration } } }';

const hm = (sec: number) => {
  const mins = Math.max(1, Math.round(sec / 60)); // rounded before splitting, or 1:59:50 reads "1h 60m"
  return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
};

function parityText(
  status: string | undefined,
  errors: number | null | undefined,
  secs?: number,
): { text: string; level: 'info' | 'warn' | 'crit' } {
  const n = errors ?? 0;
  const bits = [secs ? hm(secs) : '', n ? `${n} errors` : status === 'COMPLETED' ? '0 errors' : '']
    .filter(Boolean)
    .join(', ');
  const tail = bits ? ` (${bits})` : '';
  if (status === 'COMPLETED') return { text: `parity check finished${tail}`, level: n ? 'warn' : 'info' };
  if (status === 'FAILED') return { text: `parity check failed${tail}`, level: 'crit' };
  if (status === 'CANCELLED') return { text: 'parity check cancelled', level: 'info' };
  return { text: `parity check ended${tail}`, level: 'info' };
}

/** First-poll seed: the newest few parity runs, stamped when they ended. */
export function parityHistoryEvents(rows: UnraidParityRun[] = [], hostId: string): NewEvent[] {
  const lines = rows.map((r): NewEvent => {
    const ts = toMs(r.date);
    const p = parityText(r.status, r.errors, r.duration);
    return {
      source: 'unraid',
      level: p.level,
      text: p.text,
      target: hostId,
      ...(ts ? { ts } : {}),
    };
  });
  return newestOf(lines);
}

interface UnraidArraySpan {
  array?: { parityCheckStatus?: { date?: string; duration?: number } | null } | null;
}

/** What the last poll saw, to spot changes. Held inside the adapter. */
export interface UnraidState {
  array: string;
  parityRunning: boolean;
  disks: Map<string, { status: string; hot: boolean }>;
  moverActive?: boolean;
  moverSince?: number;
  notifications?: Set<string>; // ids already listed, kept until the list shows all unread ones again
  notificationsFrom?: number; // unread ones up to this time were already waiting behind the list on the first poll
  fullPools?: Map<string, number>; // share group -> 90 or 95 once flagged (hysteresis)
}

const POOL_WARN = 0.9;
const POOL_CRIT = 0.95;
const POOL_HYST = 0.02;

/** Shares on one pool report that pool's numbers; fold them into one group so a pool is judged (and named) once. */
export function shareGroups(shares: UnraidExtras['shares']): { names: string[]; pct: number }[] {
  const groups = new Map<string, { names: string[]; pct: number }>();
  for (const s of shares ?? []) {
    if (!s.name || s.used == null || s.free == null || s.used + s.free <= 0) continue;
    const k = `${s.used}/${s.free}`;
    const g = groups.get(k) ?? { names: [], pct: s.used / (s.used + s.free) };
    g.names.push(s.name);
    groups.set(k, g);
  }
  return [...groups.values()];
}

/**
 * State-transition lines: array started/stopped, parity check started/finished, a disk crossing its temperature limit
 * (with hysteresis) or changing status. `prev` undefined = first poll: baseline only. At most a handful per poll.
 */
export function unraidEvents(
  prev: UnraidState | undefined,
  data: UnraidArrayData,
  extras?: UnraidExtras,
  now = Date.now(),
): { events: NewEvent[]; state: UnraidState; parityEnd?: NewEvent } {
  const arr = data.array;
  const hostId = `unraid:host/${(data.server?.name || data.info?.os?.hostname || '').toLowerCase()}`;
  const pc = arr?.parityCheckStatus;
  const state: UnraidState = {
    array: arr?.state ?? '',
    parityRunning: Boolean(pc?.running || pc?.status === 'RUNNING' || pc?.status === 'PAUSED'),
    disks: new Map(),
    // An optional part that did not answer keeps its last verdict instead of reading as "stopped" or "all clear".
    moverActive: extras?.vars ? Boolean(extras.vars.shareMoverActive) : prev?.moverActive,
    moverSince: prev?.moverSince,
    notifications: prev?.notifications ? new Set(prev.notifications) : undefined,
    notificationsFrom: prev?.notificationsFrom,
    fullPools: new Map(prev?.fullPools ?? []),
  };
  const out: NewEvent[] = [];
  let parityEnd: NewEvent | undefined; // the one of `events` that says a check ended
  const ev = (level: 'info' | 'warn' | 'crit', text: string, target = hostId) =>
    out.push({ source: 'unraid', level, text, target });
  for (const d of [...(arr?.parities ?? []), ...(arr?.disks ?? []), ...(arr?.caches ?? [])]) {
    if (!d.name || d.status === 'DISK_NP') continue;
    const limit = d.rotational === false ? SSD_WARN_C : HDD_WARN_C;
    const was = prev?.disks.get(d.name);
    let hot = was?.hot ?? false; // spun down (null temp): keep the last verdict
    if (typeof d.temp === 'number') hot = d.temp >= limit || (hot && d.temp >= limit - TEMP_HYSTERESIS_C);
    state.disks.set(d.name, { status: d.status ?? '', hot });
    if (!was) continue;
    const id = `unraid:disk/${d.name.toLowerCase()}`;
    if (hot && !was.hot) ev('warn', `disk ${d.name} running hot (${d.temp}°C)`, id);
    else if (!hot && was.hot) ev('info', `disk ${d.name} cooled down (${d.temp}°C)`, id);
    if (d.status !== was.status) {
      const now = diskStatus(d);
      if (d.status === 'DISK_OK') ev('info', `disk ${d.name} is healthy again`, id);
      else if (now.status === 'crit') ev('crit', `disk ${d.name} ${now.why ?? 'needs attention'}`, id);
    }
  }
  if (prev) {
    if (state.array !== prev.array && state.array) {
      const word = state.array.toLowerCase().replace(/_/g, ' ');
      // A stopped array takes every container with it: that is a supernova. Transitions (starting, stopping) just warn.
      if (state.array === 'STARTED') ev('info', 'array started');
      else if (state.array === 'STOPPED') ev('crit', 'array stopped');
      else if (/^(STARTING|STOPPING)/.test(state.array)) ev('warn', `array ${word}`);
      else ev('crit', `array ${word}`);
    }
    if (state.parityRunning && !prev.parityRunning) ev('info', 'parity check started');
    else if (!state.parityRunning && prev.parityRunning) {
      const p = parityText(pc?.status, pc?.errors);
      parityEnd = { source: 'unraid', level: p.level, text: p.text, target: hostId };
      out.push(parityEnd);
    }
  }

  // Mover: lines when it starts and ends. (The flow beam between cache and array is drawn from the entities.)
  if (extras?.vars && prev?.moverActive !== undefined) {
    if (state.moverActive && !prev.moverActive) {
      state.moverSince = now;
      ev('info', 'mover started: cache to array');
    } else if (!state.moverActive && prev.moverActive) {
      const mins = prev.moverSince ? Math.max(1, Math.round((now - prev.moverSince) / 60000)) : 0;
      ev('info', `mover finished${mins ? ` (${mins}m)` : ''}`);
      state.moverSince = undefined;
    }
  } else if (extras?.vars && state.moverActive && state.moverSince === undefined) state.moverSince = now;

  // Unraid's own notifications: whatever Fix Common Problems, the array or the flash drive raise. ALERT is critical.
  const list = extras?.notifications?.list;
  if (list) {
    // The count also has the ones Unraid could not read and left out of the list.
    const unread = extras.notifications?.overview?.unread?.total ?? 0;
    const full = list.length >= NOTIFICATION_ROWS || unread >= NOTIFICATION_ROWS;
    // While others may be waiting behind the list, one pushed out of it can come back: remember it was shown.
    const ids = new Set(full ? prev?.notifications : undefined);
    for (const n of list) {
      if (!n.id) continue;
      ids.add(n.id);
      if (!prev?.notifications || prev.notifications.has(n.id)) continue;
      const ts = toMs(n.timestamp);
      // From before the first poll: it moved up because newer ones were read. (One that came in a burst too big for the
      // list is newer than that, and prints when it gets in.)
      if (ts && prev.notificationsFrom && ts <= prev.notificationsFrom) continue;
      const level = n.importance === 'ALERT' ? 'crit' : n.importance === 'WARNING' ? 'warn' : 'info';
      const text = [n.title, n.subject].filter(Boolean).join(': ').replace(/\s+/g, ' ').slice(0, 160) || 'notification';
      out.push({ source: 'unraid', level, text, target: hostId, ...(ts ? { ts } : {}) });
    }
    state.notifications = ids;
    const times = list.map((n) => toMs(n.timestamp)).filter((t) => t !== undefined);
    if (!full) state.notificationsFrom = undefined;
    else if (!prev?.notifications && times.length) state.notificationsFrom = Math.min(...times);
  }

  // Pools filling up: 90% warns, 95% is critical, and it takes two points of slack to clear (no flapping).
  if (extras?.shares) {
    for (const g of shareGroups(extras.shares)) {
      const key = g.names.join(',');
      const flagged = state.fullPools?.get(key) ?? 0;
      let now_ = 0;
      if (g.pct >= POOL_CRIT || (flagged === 95 && g.pct >= POOL_CRIT - POOL_HYST)) now_ = 95;
      else if (g.pct >= POOL_WARN || (flagged >= 90 && g.pct >= POOL_WARN - POOL_HYST)) now_ = 90;
      state.fullPools?.set(key, now_);
      if (prev && now_ !== flagged) {
        const label = `${g.names.join(', ')} ${g.names.length === 1 ? 'share' : 'shares'}`;
        if (now_ > flagged) ev(now_ === 95 ? 'crit' : 'warn', `${label} ${Math.round(g.pct * 100)}% full`);
        else if (now_ === 0) ev('info', `${label} back under ${Math.round(POOL_WARN * 100)}% full`);
      }
    }
  }
  // Over the cap, drop the least severe lines, not the last ones: a dropped line never comes back.
  const rank = { info: 0, warn: 1, crit: 2 };
  const keep = new Set(
    [...out].sort((a, b) => rank[b.level ?? 'info'] - rank[a.level ?? 'info']).slice(0, MAX_EVENTS_PER_POLL),
  );
  return { events: out.filter((e) => keep.has(e)), state, parityEnd };
}

/** A parity check that ended, until its line is printed. */
interface ParityEnd {
  line: NewEvent; // what there is to say without the history
  at: number; // when a poll noticed
  status?: string;
  errors?: number | null;
  endedAt?: number; // when it really ended, once known
}

/** How long a failing optional request keeps its last answer; after that it may be long out of date. */
export const OPTIONAL_KEEP_MS = 60 * 60_000;

export function unraidAdapter(cfg: Config['unraid']): Adapter {
  const url = `${baseUrl(cfg.url)}/graphql`;
  let emit: ((e: NewEvent) => void) | null = null;
  let prev: UnraidState | undefined;
  let ending: ParityEnd | undefined;
  let lastVms: { value: UnraidVm[]; at: number } | undefined;
  let lastNotes: { value: UnraidExtras['notifications']; at: number } | undefined;
  /** A query the poll can do without: undefined when the request failed. */
  const optional = <T>(query: string, signal: AbortSignal) =>
    gql<T>(url, cfg.apiKey, query, signal).catch(() => undefined);
  /** The line for `end`: the one its history row gives, or undefined while that may still turn up. */
  async function parityLine(end: ParityEnd, running: boolean, signal: AbortSignal): Promise<NewEvent | undefined> {
    const [span, history] = await Promise.all([
      end.endedAt || running // running = the next check already: these are not its times
        ? undefined
        : optional<UnraidArraySpan>(PARITY_SPAN_QUERY, signal),
      optional<{ parityHistory?: UnraidParityRun[] | null }>(PARITY_HISTORY_QUERY, signal),
    ]);
    const s = span?.data?.array?.parityCheckStatus;
    const start = toMs(s?.date);
    if (start && s?.duration) {
      end.endedAt = start + s.duration * 1000;
      end.line = { ...end.line, ...parityText(end.status, end.errors, s.duration), ts: end.endedAt };
    }
    const ts = end.endedAt;
    const row = ts && objects(history?.data?.parityHistory)?.find((r) => Math.abs((toMs(r.date) ?? 0) - ts) < 2000);
    if (row) return parityHistoryEvents([row], end.line.target ?? '')[0];
    // Unraid may write the row much later (its web page does it): then say what it will most likely say.
    return Date.now() - end.at < ROW_WAIT_MS ? undefined : end.line;
  }
  return {
    id: 'unraid',
    label: 'Unraid',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const soft = softSignal(signal, cfg.intervalMs);
      const main = await gql<UnraidArrayData>(url, cfg.apiKey, QUERY, signal);
      if (!main.data?.array) throw new Error(`unraid: ${main.errors?.[0]?.message ?? 'empty response'}`);
      // VMs are optional (the service may be disabled, which the API answers with an error: no VMs then). Notifications,
      // mover and shares are garnish. A failed or hanging request never fails the poll and keeps the last answer for a
      // while: VMs must not vanish, nor an unread alert clear, because one request got lost.
      const [vmData, extraData] = await Promise.all([
        optional<{ vms?: { domains?: UnraidVm[] | null } | null }>(VM_QUERY, soft),
        optional<UnraidExtras>(EXTRAS_QUERY, soft),
      ]);
      if (signal.aborted) throw new Error('unraid: timed out');
      const now = Date.now();
      if (vmData) lastVms = { value: objects(vmData.data?.vms?.domains) ?? [], at: now };
      const x = extraData?.data;
      const notes = x?.notifications && { ...x.notifications, list: objects(x.notifications.list) };
      // Only the unread count outlives a failure: a kept mover flag would draw a flow that may have ended.
      if (notes?.overview?.unread) lastNotes = { value: notes, at: now };
      const extras: UnraidExtras | undefined = x
        ? { ...x, shares: objects(x.shares), notifications: notes }
        : undefined;
      const recent = <T>(last: { value: T; at: number } | undefined) =>
        last && now - last.at < OPTIONAL_KEEP_MS ? last.value : undefined;
      const mapped = mapUnraid(main.data, recent(lastVms), { ...extras, notifications: recent(lastNotes) });
      const r = unraidEvents(prev, main.data, extras);
      const pc = main.data.array.parityCheckStatus;
      const ended: ParityEnd | undefined = r.parityEnd
        ? { line: { ...r.parityEnd, ts: now }, at: now, status: pc?.status, errors: pc?.errors }
        : ending;
      const endLine = ended && (await parityLine(ended, r.state.parityRunning, soft));
      if (signal.aborted) throw new Error('unraid: timed out');
      if (!prev) {
        // Seed the log from the parity-check history once. Optional: older API versions lack it.
        const h = await optional<{ parityHistory?: UnraidParityRun[] | null }>(PARITY_HISTORY_QUERY, soft);
        if (signal.aborted) throw new Error('unraid: timed out');
        for (const e of parityHistoryEvents(objects(h?.data?.parityHistory), mapped.entities[0].id)) emit?.(e);
      }
      if (ending && ended !== ending) emit?.(ending.line); // two ends in a row: the first has waited long enough
      if (endLine) emit?.(endLine);
      ending = endLine ? undefined : ended;
      for (const e of r.events) if (e !== r.parityEnd) emit?.(e);
      prev = r.state;
      return mapped;
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
