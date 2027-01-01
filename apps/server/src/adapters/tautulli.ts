// Tautulli (Plex monitoring): stream counts and bandwidth on the Plex body, a terminal line per stream start/stop.
// The wall screen is public in the house: lines never name titles or viewers unless TAUTULLI_SHOW_TITLES=1.
import type { Edge, Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { hostKey } from './keys.ts';
import { baseUrl, getJson, objects, softSignal } from './util.ts';
import { NewestRows, ROW_WAIT_MS, belowUntil, newestOf, newestTime, notAfter, toMs } from './digest.ts';

export interface TautulliSession {
  session_key?: string;
  session_id?: string;
  media_type?: string; // movie | episode | track | photo | clip
  transcode_decision?: string; // direct play | copy | transcode
  full_title?: string;
  friendly_name?: string; // the viewer; only shown with showTitles
  video_full_resolution?: string; // source, e.g. 4k, 1080p
  stream_video_full_resolution?: string; // what is sent
  state?: string; // playing | paused | buffering
  location?: string; // lan | wan
  bandwidth?: string | number; // kbit/s for this stream
  transcode_hw_decoding?: string | number | boolean | null;
  transcode_hw_encoding?: string | number | boolean | null;
  transcode_hw_full_pipeline?: string | number | boolean | null;
}

export interface TautulliActivity {
  stream_count?: string | number;
  stream_count_transcode?: string | number;
  total_bandwidth?: number; // kbit/s
  wan_bandwidth?: number; // kbit/s
  sessions?: TautulliSession[];
}

interface Envelope {
  response?: { result?: string; message?: string | null; data?: TautulliActivity };
}

export interface TautulliHistoryRow {
  row_id?: number;
  stopped?: number; // unix seconds
  full_title?: string;
  friendly_name?: string;
}

/** The line for a finished stream. Viewer and title only with showTitles. */
const endedLine = (
  title: string | undefined,
  user: string | undefined,
  showTitles: boolean,
  ts?: number,
): NewEvent => ({
  source: 'tautulli',
  level: 'info',
  text: showTitles && title ? `stream ended: ${title}${user ? ` (${user})` : ''}` : 'stream ended',
  target: PLEX_ID,
  ...(ts ? { ts } : {}),
});

/** First-poll seed from get_history: the newest few finished streams, with their real stop times. Viewer names only with showTitles. */
export function historySeed(rows: TautulliHistoryRow[] = [], showTitles: boolean): NewEvent[] {
  return newestOf(rows.map((r) => endedLine(r.full_title, r.friendly_name, showTitles, toMs(r.stopped, 's'))));
}

/** A stream that ended, until its line is printed. */
interface Ended {
  title: string;
  user: string;
  seenAt: number; // the last poll that saw it
  at: number; // the poll that did not
}

/** Plex can list a stream for a moment after Tautulli logged its end. */
const LINGER_MS = 30_000;
const rowKey = (r: TautulliHistoryRow) => `${r.row_id}@${r.stopped}`;

/**
 * Lines for streams that ended, worded and timed by their history rows (newest first). One without a row is `waiting`
 * for ROW_WAIT_MS; then it was too short for Tautulli to log, and the line has the time a poll noticed. `taken` = keys
 * of rows used before: somebody can play the same title twice. `seeded` = keys of rows the first poll printed: a stream
 * that only has one of those was already over when the first poll still saw it, so there is nothing left to say.
 * `seenTs` = the poll that noticed: starts and pauses are dated by their poll, which can be after the row's stop time.
 */
export function endedEvents(
  ended: Ended[],
  rows: TautulliHistoryRow[],
  taken: string[],
  seeded: string[],
  showTitles: boolean,
  now: number,
): { events: NewEvent[]; waiting: Ended[]; taken: string[] } {
  const events: NewEvent[] = [];
  const waiting: Ended[] = [];
  const used = [...taken];
  for (const e of ended) {
    const own = rows.filter((r) => {
      const ts = toMs(r.stopped, 's') ?? 0;
      return (
        (r.full_title ?? '') === e.title &&
        (r.friendly_name ?? '') === e.user &&
        ts >= e.seenAt - LINGER_MS &&
        ts <= e.at + LINGER_MS
      );
    });
    const row = own.find((r) => !used.includes(rowKey(r)) && !seeded.includes(rowKey(r)));
    if (row) {
      used.push(rowKey(row));
      events.push({
        ...endedLine(row.full_title, row.friendly_name, showTitles, toMs(row.stopped, 's')),
        seenTs: e.at,
      });
    } else if (now - e.at < ROW_WAIT_MS) waiting.push(e);
    else if (!own.some((r) => seeded.includes(rowKey(r))))
      events.push({ ...endedLine(e.title, e.user, showTitles, e.at), seenTs: e.at });
  }
  return { events, waiting, taken: used.slice(-ENDED_ROWS) };
}

export const PLEX_ID = 'tautulli:plex';
const DECISION: Record<string, string> = {
  'direct play': 'direct play',
  copy: 'direct stream',
  transcode: 'transcode',
};

/** What the terminal may say about one session, worked out once per poll. */
export interface SessionInfo {
  how: string; // "direct play, 1080p"
  title: string;
  user: string;
  decision: string; // direct play | direct stream | transcode (as worded in `how`)
  state: string; // playing | paused | buffering
  wan: boolean; // the viewer is outside the LAN: the stream arrives through the internet
  hw: boolean; // the transcode runs on the GPU
  bytesPerSec: number;
  mediaType: string;
}

/** Options that tie the Plex body to the rest of the lab (all optional; defaults keep the old behaviour). */
export interface MapOpts {
  /** Name of the Plex container in Docker, when it is not `plex` (e.g. `binhex-plex`): adds the merge keys that join the two. */
  container?: string;
  /** Host name Plex runs on (as the other sources report it): orbit parent, and the target of hardware-transcode beams. */
  host?: string;
  showTitles?: boolean;
  /** From get_history: plays started today and the watch time Tautulli words for it. */
  playsToday?: number;
}

const MAX_STREAM_BODIES = 12;
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';

/** Number(v) when finite and >= 0, else 0. `Number(x) || 0` is not enough: Number('Infinity') is truthy and would reach a metric; a negative count/rate is junk too. */
const finiteOr0 = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** kbit/s -> bytes/s; anything non-finite (NaN, Infinity, junk strings) is 0 so it never reaches a metric. */
const kbitToBytes = (v: unknown): number => Math.round((finiteOr0(v) * 1000) / 8);

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function mapTautulli(
  a: TautulliActivity,
  opts: MapOpts = {},
): { entity: Entity; sessions: Map<string, SessionInfo>; streams: Entity[]; edges: Edge[] } {
  const streams = finiteOr0(a.stream_count ?? a.sessions?.length ?? 0);
  const transcodes = finiteOr0(a.stream_count_transcode ?? 0);
  const sessions = new Map<string, SessionInfo>();
  const bodies: Entity[] = [];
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
    const info: SessionInfo = {
      how: [decision, quality].filter(Boolean).join(', '),
      title: s.full_title ?? '',
      user: s.friendly_name ?? '',
      decision,
      state: s.state ?? 'playing',
      wan: s.location === 'wan',
      hw:
        decision === 'transcode' &&
        (truthy(s.transcode_hw_decoding) || truthy(s.transcode_hw_encoding) || truthy(s.transcode_hw_full_pipeline)),
      bytesPerSec: kbitToBytes(s.bandwidth),
      mediaType: s.media_type ?? '',
    };
    sessions.set(String(key), info);
    if (bodies.length < MAX_STREAM_BODIES) {
      // One beacon per stream orbiting Plex. Named only when the wall may show titles; otherwise it is just "<how> stream".
      bodies.push({
        id: `tautulli:stream/${key}`,
        kind: 'probe',
        label: opts.showTitles && info.title ? info.title : `${info.decision} stream`,
        status: info.state === 'buffering' ? 'warn' : 'ok',
        source: 'tautulli',
        parent: PLEX_ID,
        category: 'media',
        metrics: { tx: info.bytesPerSec },
        detail: [
          info.how,
          info.wan ? 'remote' : 'local',
          info.state !== 'playing' ? info.state : '',
          info.hw ? 'GPU' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      });
    }
  }
  const keys = ['app:plex', 'svc:plex'];
  if (opts.container) keys.push(`svc:${opts.container.toLowerCase()}`);
  const plays = opts.playsToday === undefined ? undefined : finiteOr0(opts.playsToday);
  const entity: Entity = {
    id: PLEX_ID,
    kind: 'service',
    label: 'plex',
    status: 'ok',
    source: 'tautulli',
    keys,
    weak: true, // a Plex container (if Docker sees one) stays the primary body; this adds streams to it
    category: 'media',
    metrics: {
      streams,
      transcodes,
      tx: kbitToBytes(a.total_bandwidth),
      ...(plays !== undefined ? { playsToday: plays } : {}),
    },
    detail: streams
      ? [plural(streams, 'stream'), transcodes && plural(transcodes, 'transcode')].filter(Boolean).join(' · ')
      : plays
        ? `idle · ${plural(plays, 'play')} today`
        : 'idle',
  };
  if (opts.host) entity.parent = `key:${hostKey(opts.host)}`;

  // Edges: remote viewers arrive through the gateway; a hardware transcode loads the host's GPU.
  const edges: Edge[] = [];
  const all = [...sessions.values()];
  const wan = all.filter((i) => i.wan).reduce((n, i) => n + i.bytesPerSec, 0);
  if (all.some((i) => i.wan))
    edges.push({
      id: 'tautulli:wan',
      from: 'key:core',
      to: PLEX_ID,
      kind: 'net',
      rate: wan || kbitToBytes(a.wan_bandwidth),
    });
  if (opts.host && all.some((i) => i.hw)) {
    edges.push({
      id: 'tautulli:gpu',
      from: PLEX_ID,
      to: `key:${hostKey(opts.host)}`,
      kind: 'flow',
      rate: all.filter((i) => i.hw).reduce((n, i) => n + i.bytesPerSec, 0),
    });
  }
  return { entity, sessions, streams: bodies, edges };
}

/**
 * Lines for what changed between two polls. `prev` undefined = first poll (no lines).
 * Starts, pause/resume/buffering, a direct stream turning into a transcode, and the moment a transcode moves onto the
 * GPU (beamed from Plex to the host when `host` is known). A remote viewer's start line is beamed from the gateway, so
 * you see them arrive through the internet. Ends are for endedEvents().
 */
export function sessionEvents(
  prev: Map<string, SessionInfo> | undefined,
  next: Map<string, SessionInfo>,
  showTitles: boolean,
  host?: string,
): NewEvent[] {
  if (!prev) return [];
  const out: NewEvent[] = [];
  const line = (text: string, extra: Partial<NewEvent> = {}): NewEvent => ({
    source: 'tautulli',
    level: 'info',
    text,
    target: PLEX_ID,
    ...extra,
  });
  const who = (s: SessionInfo) => (showTitles && s.title ? ` (${s.title})` : '');
  for (const [k, s] of next) {
    const was = prev.get(k);
    if (!was) {
      out.push(
        line(
          showTitles && s.title
            ? `stream started: ${s.title} (${s.how})${s.user ? ` · ${s.user}` : ''}`
            : `stream started (${s.how})`,
          s.wan ? { actor: 'key:core' } : {},
        ),
      );
      continue;
    }
    if (was.state !== s.state) {
      if (s.state === 'buffering') out.push(line(`stream buffering${who(s)}`, { level: 'warn' }));
      else if (s.state === 'paused') out.push(line(`stream paused${who(s)}`));
      else if (s.state === 'playing') out.push(line(`stream resumed${who(s)}`));
    }
    if (was.decision !== 'transcode' && s.decision === 'transcode')
      out.push(line(`stream switched to transcode (${s.how})${who(s)}`, { level: 'warn' }));
    if (!was.hw && s.hw && host)
      out.push(line('hardware transcode on the GPU', { actor: PLEX_ID, target: `key:${hostKey(host)}` }));
  }
  return out;
}

export interface RecentItem {
  rating_key?: string | number;
  media_type?: string;
  title?: string;
  grandparent_title?: string;
  full_title?: string;
  added_at?: string | number; // unix seconds
}

/** When an item was added. Plex can date one in the future: no usable time, or everything after it would look old. */
const addedMs = (r: RecentItem): number | undefined => {
  const t = toMs(Number(r.added_at), 's');
  return t !== undefined && t <= Date.now() ? t : undefined;
};

const MEDIA_WORD: Record<string, string> = {
  movie: 'movie',
  show: 'show',
  season: 'season',
  episode: 'episode',
  artist: 'artist',
  album: 'album',
  track: 'track',
};

/** Items that others are added to. */
const GROUPS = new Set(['show', 'season', 'artist', 'album']);

/** Library keys remembered between polls (the API window is 10, or CATCH_UP_ROWS after a gap; the rest is margin for items that scroll back in). */
export const RECENT_SEEN_MAX = 200;

/** "new on Plex" lines for items not seen before. First call (prev undefined) is a silent baseline. Returns the new seen-set too. */
export function recentEvents(
  prev: Set<string> | undefined,
  rows: RecentItem[],
  showTitles: boolean,
): { seen: Set<string>; events: NewEvent[] } {
  // Oldest first, as `kept` below drops from the front.
  const seen = new Set(
    rows
      .map((r) => String(r.rating_key ?? ''))
      .filter(Boolean)
      .reverse(),
  );
  if (!prev) return { seen, events: [] };
  const events = rows
    .filter((r) => r.rating_key !== undefined && !prev.has(String(r.rating_key)))
    .reverse() // the API lists newest first; print oldest first
    .map((r): NewEvent => {
      const name = r.grandparent_title ? `${r.grandparent_title} · ${r.title ?? ''}` : (r.full_title ?? r.title ?? '');
      const word = MEDIA_WORD[r.media_type ?? ''] ?? 'item';
      return {
        source: 'tautulli',
        level: 'info',
        text: showTitles && name ? `new on Plex: ${name}` : `new ${word} added to Plex`,
        target: PLEX_ID,
      };
    });
  // Remember items that scrolled out of the window too (a deletion can bring one back), but only the newest
  // RECENT_SEEN_MAX: a growing library would otherwise grow this set for as long as the server runs.
  const older = [...prev].filter((k) => !seen.has(k));
  const kept = older.slice(Math.max(0, older.length - Math.max(0, RECENT_SEEN_MAX - seen.size)));
  return { seen: new Set([...kept, ...seen]), events };
}

const RECENT_EVERY_MS = 60_000; // new library items are rare: ask once a minute
const PLAYS_EVERY_MS = 300_000;
const ENDED_ROWS = 25; // history rows to look for ended streams in
const RETRY_EVERY_MS = 60_000; // after a failed history request
const localDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function tautulliAdapter(cfg: Config['tautulli']): Adapter {
  const api = (cmd: string, extra = '') =>
    `${baseUrl(cfg.url)}/api/v2?apikey=${encodeURIComponent(cfg.apiKey)}&cmd=${cmd}${extra}`;
  let emit: ((e: NewEvent) => void) | null = null;
  let prev: Map<string, SessionInfo> | undefined;
  let seen: Set<string> | undefined;
  let recentAt = 0;
  let emptyAt: number | undefined; // when a first answer was empty
  const recent = new NewestRows<RecentItem>(
    (r) => String(r.rating_key),
    // A show, season, artist or album can be listed again for a new episode or track, and its date may stay the same.
    (r) =>
      r.rating_key && Number(r.added_at) && !GROUPS.has(r.media_type ?? '')
        ? `${r.rating_key}@${r.added_at}`
        : undefined,
  );
  let recentRead: number | undefined; // newest added_at read so far
  let playsDue = 0;
  let playsDay = ''; // the local day `plays` counts
  let seeded = false;
  let seedDue = 0;
  let baselineAt: number | undefined; // when `prev` was first set: from then on, ends are for endedEvents() to print
  let prevAt = 0; // when `prev` was read
  let ending: Ended[] = [];
  let taken: string[] = [];
  let seededRows: string[] = [];
  let plays: number | undefined;
  return {
    id: 'tautulli',
    label: 'Tautulli',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      const soft = softSignal(signal, cfg.intervalMs);
      const until = belowUntil(cfg.intervalMs);
      const r = (await getJson<Envelope>(api('get_activity'), signal, 'tautulli')).response;
      if (r?.result !== 'success' || !r.data)
        throw new Error(`tautulli: ${(r?.message ?? 'bad response').slice(0, 80)}`);
      const now = Date.now();
      // Optional extras never fail the poll, even when they hang: a Tautulli that lacks them still shows streams.
      const optional = async <T>(url: string): Promise<T | undefined> => {
        try {
          return await getJson<T>(url, soft, 'tautulli');
        } catch {
          if (signal.aborted) throw new Error('tautulli: timed out');
          return undefined;
        }
      };
      // First successful poll: replay the latest finished streams, asked for again later if it fails. Printed at the end,
      // with the baseline: a poll that is cut off below runs this again.
      const wantSeed = !seeded && (!prev || now >= seedDue);
      const day = localDay(new Date(now));
      if (day !== playsDay) {
        // Midnight: the old count is not today's, not even until the next answer.
        playsDay = day;
        plays = undefined;
        playsDue = 0;
      }
      const wantPlays = now >= playsDue;
      const wantRecent = now - recentAt >= RECENT_EVERY_MS;
      if (wantRecent) recentAt = now;
      const current = mapTautulli(r.data).sessions;
      const gone = [...(prev ?? [])].filter(([k]) => !current.has(k));
      const ended = [...ending, ...gone.map(([, s]) => ({ title: s.title, user: s.user, seenAt: prevAt, at: now }))];
      const known = seen;
      const mark = recentRead;
      // Side by side: they share one deadline, so a hanging one must not use up the others' time.
      const [history, today, added, logged] = await Promise.all([
        wantSeed
          ? optional<{ response?: { data?: { data?: TautulliHistoryRow[] } } }>(api('get_history', '&length=5'))
          : undefined,
        wantPlays
          ? optional<{ response?: { data?: { recordsFiltered?: number } } }>(
              api('get_history', `&length=1&after=${day}`),
            )
          : undefined,
        wantRecent
          ? recent.read(
              async (n) =>
                objects(
                  (
                    await optional<{ response?: { data?: { recently_added?: RecentItem[] } } }>(
                      api('get_recently_added', `&count=${n}`),
                    )
                  )?.response?.data?.recently_added,
                ),
              10,
              known && ((r) => known.has(String(r.rating_key)) || notAfter(addedMs(r), mark)),
              signal,
              until,
            )
          : undefined,
        ended.length
          ? optional<{ response?: { data?: { data?: TautulliHistoryRow[] } } }>(
              api('get_history', `&length=${ENDED_ROWS}&order_column=stopped&order_dir=desc&include_activity=0`),
            )
          : undefined,
      ]);
      const finished = objects(history?.response?.data?.data);
      if (wantPlays) {
        const n = today?.response?.data?.recordsFiltered;
        const ok = typeof n === 'number' && Number.isFinite(n) && n >= 0;
        if (ok) plays = n;
        playsDue = now + (ok ? PLAYS_EVERY_MS : RETRY_EVERY_MS);
      }
      added?.commit();
      // Tautulli answers with an empty list while Plex is down. As a first answer that is no baseline: the whole library
      // would look new once Plex is back. Only what was added after it is.
      if (added && !seen && !added.rows.length) emptyAt ??= now;
      else if (added) {
        if (!seen && emptyAt !== undefined)
          seen = new Set(added.rows.filter((r) => notAfter(addedMs(r), emptyAt)).map((r) => String(r.rating_key)));
        const res = recentEvents(seen, added.fresh, cfg.showTitles);
        // Empty = Plex is down again, not a library that starts from nothing.
        if (added.rows.length) recentRead = newestTime(recentRead, added.rows.map(addedMs));
        seen = res.seen;
        for (const e of res.events) emit?.(e);
      }
      const { entity, sessions, streams, edges } = mapTautulli(r.data, {
        container: cfg.container,
        host: cfg.host,
        showTitles: cfg.showTitles,
        playsToday: plays,
      });
      if (finished) {
        seeded = true;
        // On a late answer, skip streams that ended after the baseline: endedEvents() prints those. It may have printed
        // an earlier one too, that Plex still listed at the baseline.
        const old = finished.filter(
          (h) => (baselineAt === undefined || (toMs(h.stopped, 's') ?? 0) <= baselineAt) && !taken.includes(rowKey(h)),
        );
        seededRows = old.map(rowKey);
        for (const e of historySeed(old, cfg.showTitles)) emit?.(e);
      } else if (wantSeed) seedDue = now + RETRY_EVERY_MS;
      for (const e of sessionEvents(prev, sessions, cfg.showTitles, cfg.host)) emit?.(e);
      const rows = objects(logged?.response?.data?.data) ?? [];
      const ends = endedEvents(ended, rows, taken, seededRows, cfg.showTitles, now);
      for (const e of ends.events) emit?.(e);
      ending = ends.waiting;
      taken = ends.taken;
      prev = sessions;
      prevAt = now;
      baselineAt ??= now;
      return { entities: [entity, ...streams], edges };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
