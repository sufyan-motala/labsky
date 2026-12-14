// Unraid (GraphQL API, Viewer-role key): the server as a weak host, its array/parity/cache drives as disks, VMs as stacks.
// Read-only: only `query` documents are ever sent.
import type { Entity, Status } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter, PollResult } from './types.ts';
import { hostKey } from './keys.ts';
import { baseUrl, fmtBytes } from './util.ts';
import { newestOf, toMs } from './digest.ts';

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
    parityCheckStatus?: { status?: string; running?: boolean | null; paused?: boolean | null; progress?: number | null; errors?: number | null } | null;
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
  return tail && tail.includes('_') ? tail.slice(0, tail.lastIndexOf('_')) : undefined;
}

/** Pure: GraphQL data -> entities. Tested with a fixture. */
export function mapUnraid(data: UnraidArrayData, vms: UnraidVm[] = []): PollResult {
  const arr = data.array;
  if (!arr) throw new Error('unraid: no array in response');
  const name = data.server?.name || data.info?.os?.hostname;
  if (!name) throw new Error('unraid: server has no name');
  const hostId = `unraid:host/${name.toLowerCase()}`;
  const parent = `key:${hostKey(name)}`;

  const entities: Entity[] = [];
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
      detail: [role === 'parity' ? 'parity' : role === 'cache' ? 'cache' : undefined, modelOf(d), d.size ? fmtBytes(d.size * KIB, 1000) : undefined, why]
        .filter(Boolean)
        .join(' · '),
    });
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
    if (notes.length) parts.push(notes.slice(0, 2).join(', '));
    detail = parts.join(' · ');
  }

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
    const status: Status = s === 'RUNNING' || s === 'IDLE' ? 'ok' : s === 'CRASHED' ? 'crit' : s === 'PAUSED' || s === 'PMSUSPENDED' ? 'warn' : s === 'SHUTOFF' || s === 'SHUTDOWN' ? 'down' : 'unknown';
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
  return { entities };
}

async function gql<T>(url: string, key: string, query: string, signal: AbortSignal): Promise<{ data?: T; errors?: { message: string }[] }> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify({ query }) });
  } catch (err) {
    if (signal.aborted) throw new Error('unraid: timed out');
    const e = err as Error & { cause?: { code?: string; message?: string } };
    throw new Error(`unraid: ${e.cause?.code ?? e.cause?.message ?? e.message}`); // never the URL or key
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`unraid: HTTP ${res.status}`);
  }
  try {
    return (await res.json()) as { data?: T; errors?: { message: string }[] };
  } catch {
    throw new Error('unraid: response is not JSON');
  }
}

export interface UnraidParityRun {
  date?: string; // when the check started
  duration?: number; // seconds
  status?: string; // COMPLETED | CANCELLED | FAILED | ...
  errors?: number | null;
}

const PARITY_HISTORY_QUERY = '{ parityHistory { date duration speed status errors } }';

const hm = (sec: number) => (sec >= 3600 ? `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m` : `${Math.max(1, Math.round(sec / 60))}m`);

function parityText(status: string | undefined, errors: number | null | undefined, secs?: number): { text: string; level: 'info' | 'warn' } {
  const n = errors ?? 0;
  const bits = [secs ? hm(secs) : '', n ? `${n} errors` : status === 'COMPLETED' ? '0 errors' : ''].filter(Boolean).join(', ');
  const tail = bits ? ` (${bits})` : '';
  if (status === 'COMPLETED') return { text: `parity check finished${tail}`, level: n ? 'warn' : 'info' };
  if (status === 'FAILED') return { text: `parity check failed${tail}`, level: 'warn' };
  if (status === 'CANCELLED') return { text: 'parity check cancelled', level: 'info' };
  return { text: `parity check ended${tail}`, level: 'info' };
}

/** First-poll seed: the newest few parity runs, stamped when they ended. */
export function parityHistoryEvents(rows: UnraidParityRun[] = [], hostId: string): NewEvent[] {
  const lines = rows.map((r): NewEvent => {
    const start = toMs(r.date);
    const p = parityText(r.status, r.errors, r.duration);
    return { source: 'unraid', level: p.level, text: p.text, target: hostId, ...(start ? { ts: start + (r.duration ?? 0) * 1000 } : {}) };
  });
  return newestOf(lines);
}

/** What the last poll saw, to spot changes. Held inside the adapter. */
export interface UnraidState {
  array: string;
  parityRunning: boolean;
  disks: Map<string, { status: string; hot: boolean }>;
}

/**
 * State-transition lines: array started/stopped, parity check started/finished, a disk crossing its temperature limit
 * (with hysteresis) or changing status. `prev` undefined = first poll: baseline only. At most a handful per poll.
 */
export function unraidEvents(prev: UnraidState | undefined, data: UnraidArrayData): { events: NewEvent[]; state: UnraidState } {
  const arr = data.array;
  const hostId = `unraid:host/${(data.server?.name || data.info?.os?.hostname || '').toLowerCase()}`;
  const pc = arr?.parityCheckStatus;
  const state: UnraidState = {
    array: arr?.state ?? '',
    parityRunning: Boolean(pc?.running || pc?.status === 'RUNNING' || pc?.status === 'PAUSED'),
    disks: new Map(),
  };
  const out: NewEvent[] = [];
  const ev = (level: 'info' | 'warn' | 'crit', text: string, target = hostId) => out.push({ source: 'unraid', level, text, target });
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
      if (state.array === 'STARTED') ev('info', 'array started');
      else ev('warn', `array ${state.array.toLowerCase().replace(/_/g, ' ')}`);
    }
    if (state.parityRunning && !prev.parityRunning) ev('info', 'parity check started');
    else if (!state.parityRunning && prev.parityRunning) {
      const p = parityText(pc?.status, pc?.errors);
      ev(p.level, p.text);
    }
  }
  return { events: out.slice(0, MAX_EVENTS_PER_POLL), state };
}

export function unraidAdapter(cfg: Config['unraid']): Adapter {
  const url = `${baseUrl(cfg.url)}/graphql`;
  let emit: ((e: NewEvent) => void) | null = null;
  let prev: UnraidState | undefined;
  return {
    id: 'unraid',
    label: 'Unraid',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const main = await gql<UnraidArrayData>(url, cfg.apiKey, QUERY, signal);
      if (!main.data?.array) throw new Error(`unraid: ${main.errors?.[0]?.message ?? 'empty response'}`);
      // VMs are optional (the service may be disabled, which the API reports as an error): never fail the poll for them.
      let vms: UnraidVm[] = [];
      try {
        const r = await gql<{ vms?: { domains?: UnraidVm[] | null } }>(url, cfg.apiKey, VM_QUERY, signal);
        vms = r.data?.vms?.domains ?? [];
      } catch {
        if (signal.aborted) throw new Error('unraid: timed out');
      }
      const mapped = mapUnraid(main.data, vms);
      const r = unraidEvents(prev, main.data);
      if (!prev) {
        // Seed the log from the parity-check history once. Optional (older API versions lack it): never fails the poll.
        try {
          const h = await gql<{ parityHistory?: UnraidParityRun[] | null }>(url, cfg.apiKey, PARITY_HISTORY_QUERY, signal);
          for (const e of parityHistoryEvents(h.data?.parityHistory ?? [], mapped.entities[0].id)) emit?.(e);
        } catch {
          if (signal.aborted) throw new Error('unraid: timed out');
        }
      }
      for (const e of r.events) emit?.(e);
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
