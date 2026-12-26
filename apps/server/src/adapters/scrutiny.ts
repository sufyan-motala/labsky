// Scrutiny (S.M.A.R.T. dashboard): every drive becomes a disk in its host's asteroid belt. Read-only GET, no auth.
import type { Entity, Status } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { hostKey } from './keys.ts';
import { baseUrl, fmtBytes, getJson } from './util.ts';

export interface ScrutinyDevice {
  scrutiny_uuid?: string; // since 0.9: made from model + serial + WWN, the only thing Scrutiny keeps unique
  wwn: string; // '' for many NVMe, SCSI and virtual drives; a few models share one
  serial_number?: string;
  device_name?: string;
  model_name?: string;
  label?: string;
  friendly_name?: string; // since 0.10: set by the user in the Scrutiny UI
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

export const diskId = (key: string) => `scrutiny:disk/${key.toLowerCase()}`;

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

const NO_UUID = '00000000-0000-0000-0000-000000000000'; // readings whose drive was deleted from Scrutiny's database

const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '');

type Entry = ReturnType<typeof summaryEntries>[number];

/**
 * The drives to show, each with its id and stitching keys. Neither WWNs nor serials (USB docks) are unique, and two
 * drives given the same id or key would become one body, hiding a failing drive behind a healthy one.
 * `aka` holds the names that stay with a drive when its id changes because another one with its WWN came or went.
 */
function identify(entries: Entry[]): { entry: Entry; id: string; keys: string[]; aka: string[]; serial: string }[] {
  const at = (e: Entry) => Date.parse(e.smart?.collector_date ?? '') || 0;
  // Of two readings equally old, a failure is the one to show.
  const newer = (a: Entry, b: Entry) =>
    at(a) === at(b) ? failure(a.device.device_status) !== undefined : at(a) > at(b);
  const drives = new Map<string, { entry: Entry; wwn: string; serial: string; uuid: string; same: string }>();
  for (const [i, entry] of entries.entries()) {
    const d = entry.device;
    if (d.archived) continue;
    const [wwn, serial, uuid] = [lower(d.wwn), lower(d.serial_number), lower(d.scrutiny_uuid)];
    // The same WWN, serial, size and host twice is one drive (its uuid also changes with the model name): the newest wins.
    const same = wwn && serial ? `${wwn} ${serial} ${d.capacity} ${lower(d.host_id)}` : '';
    const twin = drives.get(same || `#${i}`);
    if (twin && !newer(entry, twin.entry)) continue;
    drives.set(same || `#${i}`, { entry, wwn, serial, uuid: uuid === NO_UUID ? '' : uuid, same });
  }
  const all = [...drives.values()];
  return all.flatMap(({ entry, wwn, serial, uuid, same }) => {
    const ownWwn = wwn && all.filter((o) => o.wwn === wwn).length === 1;
    // Another listing without a WWN may be this drive seen through a USB adapter, so it doesn't take the serial away.
    const rivals = all.filter((o) => o.serial === serial);
    const ownSerial = serial && (rivals.length === 1 || (wwn && rivals.filter((o) => o.wwn).length === 1));
    const id = ownWwn ? wwn : uuid || [wwn, serial].filter(Boolean).join('/');
    const keys = [ownWwn && wwn, ownSerial && serial].filter(Boolean).map((k) => `disk:${k}`); // Unraid: serials only
    return id ? [{ entry, id, keys, aka: [uuid, same].filter(Boolean), serial }] : [];
  });
}

/** `defaultHost` (SCRUTINY_HOST) places drives whose collector sent no host id; empty = they float free. */
export function mapScrutiny(summary: ScrutinySummary, defaultHost: string): Entity[] {
  return mapDrives(summary, defaultHost).map((d) => d.disk);
}

function mapDrives(summary: ScrutinySummary, defaultHost: string): { disk: Entity; aka: string[]; serial: string }[] {
  const out: { disk: Entity; aka: string[]; serial: string }[] = [];
  for (const { entry, id, keys, aka, serial } of identify(summaryEntries(summary))) {
    const { device: d, smart } = entry;
    const host = d.host_id || defaultHost;
    const metrics: Record<string, number> = {};
    if (typeof smart?.temp === 'number' && smart.temp > 0) metrics.temp = smart.temp;
    if (d.capacity) metrics.size = d.capacity;
    if (typeof smart?.power_on_hours === 'number') metrics.uptime = smart.power_on_hours * 3600;
    const kind = d.device_protocol === 'NVMe' ? 'NVMe' : d.rotational_speed ? `${d.rotational_speed} rpm` : 'SSD';
    const why = failure(d.device_status);
    const e: Entity = {
      id: diskId(id),
      kind: 'disk',
      label: d.friendly_name || d.label || d.device_name || d.model_name || id,
      // never collected yet: we cannot call it healthy
      status: smart?.collector_date ? scrutinyStatus(d.device_status) : why ? 'crit' : 'unknown',
      source: 'scrutiny',
      keys,
      category: 'storage',
      metrics,
      detail: [d.model_name, d.capacity && fmtBytes(d.capacity, 1000), kind, why].filter(Boolean).join(' · '),
    };
    if (host) e.parent = `key:${hostKey(host)}`;
    out.push({ disk: e, aka, serial });
  }
  return out.sort((a, b) => a.disk.id.localeCompare(b.disk.id));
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
  let prev: Map<string, { status: Status; serial: string }> | undefined; // by id and by every `aka`
  return {
    id: 'scrutiny',
    label: 'Scrutiny',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const drives = mapDrives(await getJson<ScrutinySummary>(url, signal, 'scrutiny'), cfg.host);
      const entities = drives.map((d) => d.disk);
      if (prev) {
        const was = new Map<string, Status>(); // the last statuses, by the ids of this poll
        for (const { disk, aka, serial } of drives) {
          // An id can pass to another drive (same WWN): it does not "pass again" because the one before it was failing.
          // After a healthy one, though, a failing replacement is news.
          const last = [...aka, disk.id]
            .map((k) => prev!.get(k))
            .find((p) => p && (p.status !== 'crit' || !p.serial || !serial || p.serial === serial));
          if (last) was.set(disk.id, last.status);
        }
        for (const e of diskEvents(was, entities)) emit?.(e);
      }
      prev = new Map(
        drives.flatMap(({ disk, aka, serial }) =>
          [disk.id, ...aka].map((k) => [k, { status: disk.status, serial }] as const),
        ),
      );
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
