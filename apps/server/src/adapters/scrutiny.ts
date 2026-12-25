// Scrutiny (S.M.A.R.T. dashboard): every drive becomes a disk in its host's asteroid belt. Read-only GET, no auth.
import type { Entity, Status } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { hostKey } from './keys.ts';
import { baseUrl, fmtBytes, getJson } from './util.ts';

export interface ScrutinyDevice {
  wwn: string;
  serial_number?: string;
  device_name?: string;
  model_name?: string;
  label?: string; // set by the user in the Scrutiny UI
  host_id?: string; // the collector's --host-id, often empty
  capacity?: number;
  rotational_speed?: number;
  device_protocol?: string; // ATA | SCSI | NVMe
  device_status?: number;
  archived?: boolean;
}

export interface ScrutinySummary {
  success?: boolean;
  data?: {
    summary?: Record<
      string,
      { device: ScrutinyDevice; smart?: { temp?: number; power_on_hours?: number; collector_date?: string } }
    >;
  };
}

// Scrutiny's DeviceStatus is a bit field (webapp/backend/pkg/constants.go): 1 = failed SMART, 2 = failed Scrutiny's
// failure-rate thresholds, 8 = passed only because of a user override. Either failure is worth walking over for.
const FAILED_SMART = 1;
const FAILED_SCRUTINY = 2;

export function scrutinyStatus(flags: number | undefined): Status {
  return (flags ?? 0) & (FAILED_SMART | FAILED_SCRUTINY) ? 'crit' : 'ok';
}

function failure(flags: number | undefined): string | undefined {
  const f = flags ?? 0;
  if (f & FAILED_SMART) return 'failed SMART';
  if (f & FAILED_SCRUTINY) return 'failed Scrutiny thresholds';
  return undefined;
}

export const diskId = (wwn: string) => `scrutiny:disk/${wwn.toLowerCase()}`;

/**
 * The drives in an answer. Since 0.4 Scrutiny always sends a `summary` object (`{}` without drives) whose entries all
 * carry a `device.wwn` string (maybe ''). An answer with none of that is not Scrutiny's summary, and must not read as
 * "no drives, all fine"; a single bad entry costs only itself, so it cannot hide another drive failing.
 */
function summaryEntries(answer: ScrutinySummary | null) {
  if (answer?.success === false) throw new Error('scrutiny: API returned success=false');
  const summary = answer?.data?.summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    throw new Error('scrutiny: unexpected response shape');
  }
  const all = Object.values(summary);
  const entries = all.filter((e) => typeof e?.device?.wwn === 'string');
  if (all.length && !entries.length) throw new Error('scrutiny: unexpected response shape');
  return entries;
}

/** `defaultHost` (SCRUTINY_HOST) places drives whose collector sent no host id; empty = they float free. */
export function mapScrutiny(summary: ScrutinySummary, defaultHost: string): Entity[] {
  const out: Entity[] = [];
  for (const { device: d, smart } of summaryEntries(summary)) {
    if (!d.wwn || d.archived) continue;
    const host = d.host_id || defaultHost;
    const metrics: Record<string, number> = {};
    if (typeof smart?.temp === 'number' && smart.temp > 0) metrics.temp = smart.temp;
    if (d.capacity) metrics.size = d.capacity;
    if (typeof smart?.power_on_hours === 'number') metrics.uptime = smart.power_on_hours * 3600;
    const kind = d.device_protocol === 'NVMe' ? 'NVMe' : d.rotational_speed ? `${d.rotational_speed} rpm` : 'SSD';
    const why = failure(d.device_status);
    const e: Entity = {
      id: diskId(d.wwn),
      kind: 'disk',
      label: d.label || d.device_name || d.model_name || d.wwn,
      // never collected yet: we cannot call it healthy
      status: smart?.collector_date ? scrutinyStatus(d.device_status) : why ? 'crit' : 'unknown',
      source: 'scrutiny',
      keys: [`disk:${d.wwn.toLowerCase()}`, ...(d.serial_number ? [`disk:${d.serial_number.toLowerCase()}`] : [])], // Unraid exposes serials, not WWNs
      category: 'storage',
      metrics,
      detail: [d.model_name, d.capacity && fmtBytes(d.capacity, 1000), kind, why].filter(Boolean).join(' · '),
    };
    if (host) e.parent = `key:${hostKey(host)}`;
    out.push(e);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Lines for drives that started or stopped failing since the last poll. `prev` undefined = first poll. */
export function diskEvents(prev: Map<string, Status> | undefined, disks: Entity[]): NewEvent[] {
  if (!prev) return [];
  const out: NewEvent[] = [];
  for (const d of disks) {
    const was = prev.get(d.id);
    if (was === undefined) continue;
    if (d.status === 'crit' && was !== 'crit') {
      const why = d.detail?.split(' · ').at(-1) ?? 'failing';
      out.push({ source: 'scrutiny', level: 'crit', text: `disk ${d.label} ${why}`, target: d.id });
    } else if (was === 'crit' && d.status === 'ok') {
      out.push({ source: 'scrutiny', level: 'info', text: `disk ${d.label} passes again`, target: d.id });
    }
  }
  return out;
}

export function scrutinyAdapter(cfg: Config['scrutiny']): Adapter {
  const url = `${baseUrl(cfg.url)}/api/summary`;
  let emit: ((e: NewEvent) => void) | null = null;
  let prev: Map<string, Status> | undefined;
  return {
    id: 'scrutiny',
    label: 'Scrutiny',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const entities = mapScrutiny(await getJson<ScrutinySummary>(url, signal, 'scrutiny'), cfg.host);
      for (const e of diskEvents(prev, entities)) emit?.(e);
      prev = new Map(entities.map((e) => [e.id, e.status]));
      return { entities };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
