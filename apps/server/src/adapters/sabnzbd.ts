// SABnzbd (Usenet downloader): download speed and queue on its body, a line when a download finishes.
// Read-only API modes only (queue, history). Names stay off the wall unless SABNZBD_SHOW_NAMES=1.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl, fmtBytes, getJson, softSignal } from './util.ts';
import {
  CATCH_UP_ROWS,
  HourlyGate,
  LastHour,
  NewestRows,
  belowUntil,
  digestEvent,
  digestText,
  newestOf,
  newestTime,
  notAfter,
  oldestFirst,
  toMs,
} from './digest.ts';

export interface SabQueue {
  status?: string; // Downloading | Idle | Paused | ...
  paused?: boolean;
  kbpersec?: string; // KiB/s as a string
  noofslots?: number;
  noofslots_total?: number;
}

export interface SabHistorySlot {
  nzo_id: string;
  name?: string;
  status?: string; // Completed | Failed | Queued | Verifying | Repairing | Extracting | Running | ...
  bytes?: number;
  completed?: number; // unix seconds
}

export interface SabHistory {
  slots?: SabHistorySlot[];
}

export const SAB_ID = 'sabnzbd:sabnzbd';

export function mapSab(q: SabQueue): Entity {
  const dl = Math.round((Number(q.kbpersec) || 0) * 1024);
  const queue = Number(q.noofslots_total ?? q.noofslots ?? 0) || 0;
  let detail = 'idle';
  if (q.paused || q.status === 'Paused') detail = queue ? `paused · ${queue} queued` : 'paused';
  else if (queue) detail = dl ? `downloading ${queue} · ${fmtBytes(dl)}/s` : `${queue} queued`;
  return {
    id: SAB_ID,
    kind: 'service',
    label: 'sabnzbd',
    status: 'ok',
    source: 'sabnzbd',
    keys: ['app:sabnzbd', 'svc:sabnzbd'],
    weak: true, // the SABnzbd container (if Docker sees one) stays the primary body
    category: 'media',
    metrics: { dl, queue },
    detail,
  };
}

const FINAL: Record<string, true> = { Completed: true, Failed: true };

/** Completed downloads in the hour before `now` (for the hourly digest). */
export const completedLastHour = (slots: SabHistorySlot[] = [], now = Date.now()): number =>
  slots.filter((s) => s.status === 'Completed' && (toMs(s.completed, 's') ?? 0) > now - 3600 * 1000).length;

/** Job ids remembered between polls: well over one catch-up page, or removed jobs bring back lines already printed. */
const SEEN_MAX = 4 * CATCH_UP_ROWS;

/**
 * Lines for history items that reached Completed/Failed since the last poll. `seen` undefined = first poll: seed the
 * log with the newest few (real completion times). Items still post-processing are not "seen" until they finish.
 */
export function historyEvents(
  seen: Set<string> | undefined,
  slots: SabHistorySlot[] = [],
  showNames: boolean,
): { events: NewEvent[]; seen: Set<string> } {
  const next = new Set<string>();
  const events: NewEvent[] = [];
  for (const s of slots) {
    if (!FINAL[s.status ?? '']) continue;
    next.add(s.nzo_id);
    if (seen?.has(s.nzo_id)) continue;
    const ok = s.status === 'Completed';
    const size = s.bytes ? fmtBytes(s.bytes) : '';
    const name = showNames && s.name ? `: ${s.name}` : '';
    events.push({
      source: 'sabnzbd',
      level: ok ? 'info' : 'warn',
      text: `download ${ok ? 'finished' : 'failed'}${name}${size ? ` (${size})` : ''}`,
      target: SAB_ID,
      ...(toMs(s.completed, 's') ? { ts: toMs(s.completed, 's') } : {}),
    });
  }
  // keep ids that are no longer listed too: when newer jobs are removed, older ones move back onto the page
  if (seen) for (const id of seen) if (next.size < SEEN_MAX) next.add(id);
  return { events: seen ? events : newestOf(events), seen: next }; // first poll: seed with the newest few, real times
}

const PAGE = 20; // history rows per poll

interface SabError {
  status?: boolean;
  error?: string;
}

export function sabnzbdAdapter(cfg: Config['sabnzbd']): Adapter {
  const api = (mode: string) =>
    `${baseUrl(cfg.url)}/api?mode=${mode}&output=json&apikey=${encodeURIComponent(cfg.apiKey)}`;
  let emit: ((e: NewEvent) => void) | null = null;
  let seen: Set<string> | undefined;
  let read: number | undefined; // newest completion time read so far
  const history = new NewestRows<SabHistorySlot>(
    (s) => s.nzo_id,
    // A retried job may keep its id, and one that is still being unpacked has yet to print.
    (s) => (FINAL[s.status ?? ''] && s.completed ? `${s.nzo_id}@${s.completed} ${s.status}` : undefined),
  );
  let gate: HourlyGate | undefined; // from the first good poll: the digest needs an hour of them
  const hour = new LastHour<SabHistorySlot>(
    (s) => s.nzo_id,
    (s) => toMs(s.completed, 's'),
  );
  // SABnzbd answers a bad key with HTTP 200 and {status:false, error:"API Key Incorrect"}
  const check = <T extends object>(r: T & SabError): T => {
    if (r.status === false || r.error) throw new Error(`sabnzbd: ${(r.error ?? 'error').slice(0, 80)}`);
    return r;
  };
  return {
    id: 'sabnzbd',
    label: 'SABnzbd',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const soft = softSignal(signal, cfg.intervalMs);
      const until = belowUntil(cfg.intervalMs);
      const known = seen;
      const mark = read;
      const [q, h] = await Promise.all([
        getJson<{ queue?: SabQueue } & SabError>(api('queue'), signal, 'sabnzbd'),
        history.read(
          // Only the catch-up page may be given up on early; without the first one there is no poll.
          async (n) =>
            check(
              await getJson<{ history?: SabHistory } & SabError>(
                api(`history&limit=${n}`),
                n === PAGE ? signal : soft,
                'sabnzbd',
              ),
            ).history?.slots ?? undefined,
          PAGE,
          // An unfinished job says nothing about the ones listed after it.
          known && ((s) => FINAL[s.status ?? ''] && (known.has(s.nzo_id) || notAfter(toMs(s.completed, 's'), mark))),
          signal,
          until,
        ),
      ]);
      const queue = check(q).queue;
      if (!queue) throw new Error('sabnzbd: no queue in response');
      h?.commit();
      const slots = h?.rows;
      const r = historyEvents(seen, h?.fresh, cfg.showNames);
      if (slots) {
        // SABnzbd dates a job that is still being unpacked as "now": good enough to start from when a first page holds
        // nothing else, but later it would hide the jobs that finished just before.
        const finished = slots.filter((s) => FINAL[s.status ?? '']);
        read = newestTime(
          read,
          (mark === undefined && !finished.length ? slots : finished).map((s) => toMs(s.completed, 's')),
        );
      }
      for (const e of oldestFirst(r.events)) emit?.(e);
      const lastHour = slots && hour.add(slots);
      if (lastHour) gate ??= new HourlyGate();
      if (lastHour && gate?.due()) {
        const text = digestText('sabnzbd', [[completedLastHour(lastHour), 'downloaded']]);
        if (text) emit?.(digestEvent('sabnzbd', text, SAB_ID));
      }
      seen = r.seen;
      return { entities: [mapSab(queue)] };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
