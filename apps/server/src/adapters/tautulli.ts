// Tautulli (Plex monitoring): stream counts and bandwidth on the Plex body, a terminal line per stream start/stop.
// The wall screen is public in the house: lines never name titles or viewers unless TAUTULLI_SHOW_TITLES=1.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl, getJson } from './util.ts';
import { newestOf, toMs } from './digest.ts';

export interface TautulliSession {
  session_key?: string;
  session_id?: string;
  media_type?: string; // movie | episode | track | photo | clip
  transcode_decision?: string; // direct play | copy | transcode
  full_title?: string;
  friendly_name?: string; // the viewer; only shown with showTitles
  video_full_resolution?: string; // source, e.g. 4k, 1080p
  stream_video_full_resolution?: string; // what is sent
}

export interface TautulliActivity {
  stream_count?: string | number;
  stream_count_transcode?: number;
  total_bandwidth?: number; // kbit/s
  sessions?: TautulliSession[];
}

interface Envelope {
  response?: { result?: string; message?: string | null; data?: TautulliActivity };
}

export interface TautulliHistoryRow {
  stopped?: number; // unix seconds
  full_title?: string;
  friendly_name?: string;
}

/** First-poll seed from get_history: the newest few finished streams, with their real stop times. Viewer names only with showTitles. */
export function historySeed(rows: TautulliHistoryRow[] = [], showTitles: boolean): NewEvent[] {
  const lines = rows.map((r): NewEvent & { ts?: number } => {
    const ts = toMs(r.stopped, 's');
    return { source: 'tautulli', level: 'info', text: showTitles && r.full_title ? `stream ended: ${r.full_title}${r.friendly_name ? ` (${r.friendly_name})` : ''}` : 'stream ended', target: PLEX_ID, ...(ts ? { ts } : {}) };
  });
  return newestOf(lines);
}

export const PLEX_ID = 'tautulli:plex';
const DECISION: Record<string, string> = { 'direct play': 'direct play', copy: 'direct stream', transcode: 'transcode' };

/** What the terminal may say about one session, worked out once per poll. */
export interface SessionInfo {
  how: string; // "direct play, 1080p"
  title: string;
  user: string;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function mapTautulli(a: TautulliActivity): { entity: Entity; sessions: Map<string, SessionInfo> } {
  const streams = Number(a.stream_count ?? a.sessions?.length ?? 0) || 0;
  const transcodes = Number(a.stream_count_transcode ?? 0) || 0;
  const sessions = new Map<string, SessionInfo>();
  for (const s of a.sessions ?? []) {
    const key = s.session_key ?? s.session_id;
    if (!key) continue;
    const decision = DECISION[s.transcode_decision ?? ''] ?? s.transcode_decision ?? 'stream';
    let quality: string;
    if (s.media_type === 'track') quality = 'music';
    else {
      const src = s.video_full_resolution ?? '';
      const out = s.stream_video_full_resolution || src;
      quality = src && out && src !== out ? `${src} → ${out}` : out;
    }
    sessions.set(String(key), { how: [decision, quality].filter(Boolean).join(', '), title: s.full_title ?? '', user: s.friendly_name ?? '' });
  }
  const entity: Entity = {
    id: PLEX_ID,
    kind: 'service',
    label: 'plex',
    status: 'ok',
    source: 'tautulli',
    keys: ['app:plex', 'svc:plex'],
    weak: true, // a Plex container (if Docker sees one) stays the primary body; this adds streams to it
    category: 'media',
    metrics: { streams, transcodes, tx: Math.round(((a.total_bandwidth ?? 0) * 1000) / 8) },
    detail: streams ? [plural(streams, 'stream'), transcodes && plural(transcodes, 'transcode')].filter(Boolean).join(' · ') : 'idle',
  };
  return { entity, sessions };
}

/** Lines for sessions that appeared or ended since the last poll. `prev` undefined = first poll (no lines). */
export function sessionEvents(prev: Map<string, SessionInfo> | undefined, next: Map<string, SessionInfo>, showTitles: boolean): NewEvent[] {
  if (!prev) return [];
  const out: NewEvent[] = [];
  const line = (text: string): NewEvent => ({ source: 'tautulli', level: 'info', text, target: PLEX_ID });
  for (const [k, s] of next) {
    if (prev.has(k)) continue;
    out.push(line(showTitles && s.title ? `stream started: ${s.title} (${s.how})${s.user ? ` · ${s.user}` : ''}` : `stream started (${s.how})`));
  }
  for (const [k, s] of prev) {
    if (next.has(k)) continue;
    out.push(line(showTitles && s.title ? `stream ended: ${s.title}${s.user ? ` (${s.user})` : ''}` : 'stream ended'));
  }
  return out;
}

export function tautulliAdapter(cfg: Config['tautulli']): Adapter {
  const url = `${baseUrl(cfg.url)}/api/v2?apikey=${encodeURIComponent(cfg.apiKey)}&cmd=get_activity`;
  let emit: ((e: NewEvent) => void) | null = null;
  let prev: Map<string, SessionInfo> | undefined;
  const historyUrl = `${baseUrl(cfg.url)}/api/v2?apikey=${encodeURIComponent(cfg.apiKey)}&cmd=get_history&length=5`;
  return {
    id: 'tautulli',
    label: 'Tautulli',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const r = (await getJson<Envelope>(url, signal, 'tautulli')).response;
      if (r?.result !== 'success' || !r.data) throw new Error(`tautulli: ${(r?.message ?? 'bad response').slice(0, 80)}`);
      const { entity, sessions } = mapTautulli(r.data);
      if (!prev) {
        // First successful poll: replay the latest finished streams. History is optional; failing here never fails the poll.
        try {
          const h = (await getJson<{ response?: { data?: { data?: TautulliHistoryRow[] } } }>(historyUrl, signal, 'tautulli')).response?.data?.data;
          for (const e of historySeed(h, cfg.showTitles)) emit?.(e);
        } catch {
          if (signal.aborted) throw new Error('tautulli: timed out');
        }
      }
      for (const e of sessionEvents(prev, sessions, cfg.showTitles)) emit?.(e);
      prev = sessions;
      return { entities: [entity] };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
