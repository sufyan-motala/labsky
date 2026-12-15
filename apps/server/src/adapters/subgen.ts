// subgen (subtitle generation): liveness + version only.
// Verified against a live container: its API is webhook-in only (/plex /jellyfin /emby /tautulli /asr /batch ...,
// all POST except `GET /status` -> {"version":"..."}). There is no queue, job list or metrics endpoint, so queued/
// active counts and per-file start/finish events are NOT available from the API; don't fake them. For those, have
// the player/automation post a line to labsky's POST /api/events instead.
// One weak service body (keys app:/svc:subgen) so the Docker container stays primary.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl, getJson } from './util.ts';

/** "Subgen 2026.12.2, whisper.cpp (Docker)" -> { version: '2026.12.2', build: 'whisper.cpp (Docker)' } */
export function parseVersion(s: string | undefined): { version?: string; build?: string } {
  const m = /^\s*subgen\s+([^,\s]+)\s*(?:,\s*(.+))?$/i.exec(s ?? '');
  return m ? { version: m[1], build: m[2]?.trim() } : { build: s?.trim() || undefined };
}

export function mapSubgen(status: { version?: string }): Entity {
  const v = parseVersion(status.version);
  return {
    id: 'subgen:subgen',
    kind: 'service',
    label: 'subgen',
    source: 'subgen',
    keys: ['app:subgen', 'svc:subgen'],
    weak: true,
    category: 'ai',
    status: 'ok',
    metrics: { up: 1 },
    detail: v.version ? `up · v${v.version}${v.build ? ` · ${v.build}` : ''}` : 'up',
  };
}

/** One line when the running version changes (a container recreate/upgrade). First poll is silent. */
export function subgenEvents(prev: string | undefined, cur: string | undefined): NewEvent[] {
  if (prev === undefined || cur === undefined || prev === cur) return [];
  const v = parseVersion(cur).version;
  return [
    {
      source: 'subgen',
      level: 'info',
      text: v ? `subgen now running v${v}` : 'subgen version changed',
      target: 'subgen:subgen',
    },
  ];
}

export function subgenAdapter(cfg: Config['subgen']): Adapter {
  let emit: ((e: NewEvent) => void) | null = null;
  let version: string | undefined;
  return {
    id: 'subgen',
    label: 'Subgen',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const status = await getJson<{ version?: string }>(`${baseUrl(cfg.url)}/status`, signal, 'subgen');
      for (const e of subgenEvents(version, status.version ?? '')) emit?.(e);
      version = status.version ?? '';
      return { entities: [mapSubgen(status)] };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
