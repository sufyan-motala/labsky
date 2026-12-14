// Unraid (GraphQL API, Viewer-role key): the server as a weak host, its array/parity/cache drives as disks, VMs as stacks.
// Read-only: only `query` documents are ever sent.
import type { Entity, Status } from '@labsky/model';
import type { Config } from '../config.ts';
import type { Adapter, PollResult } from './types.ts';
import { hostKey } from './keys.ts';
import { baseUrl, fmtBytes } from './util.ts';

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

export function unraidAdapter(cfg: Config['unraid']): Adapter {
  const url = `${baseUrl(cfg.url)}/graphql`;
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
      return mapUnraid(main.data, vms);
    },
  };
}
