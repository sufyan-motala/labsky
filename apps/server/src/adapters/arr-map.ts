// Pure mapping for the *arr family + Seerr: API responses -> one weak service entity per app, plus event lines.
// Privacy: the wall is public, so titles and people only appear in text when `showTitles` is on.
import type { Entity, Status } from '@labsky/model';
import type { NewEvent } from '../store.ts';
import { CATCH_UP_ROWS, newestOf, toMs } from './digest.ts';

export type ArrApp = 'radarr' | 'sonarr' | 'prowlarr' | 'bazarr' | 'seerr';

export interface Paged<T = unknown> {
  totalRecords?: number;
  records?: T[];
}
export interface HealthItem {
  type?: string; // ok | notice | warning | error
  message?: string;
}
export interface HistoryRecord {
  id: number;
  eventType?: string; // grabbed | downloadFolderImported | ...
  date?: string; // ISO time the event really happened
  sourceTitle?: string;
  movie?: { title?: string };
  series?: { title?: string };
  episode?: { seasonNumber?: number; episodeNumber?: number };
}
export interface IndexerRow {
  id: number;
  enable?: boolean;
}
export interface IndexerStatusRow {
  indexerId: number;
  disabledTill?: string;
}
export interface BazarrHistoryRow {
  action?: number; // 1 downloaded, 3 upgraded
  title?: string;
  seriesTitle?: string;
  subs_id?: string;
  parsed_timestamp?: string; // "12/13/26 15:39:15" in Bazarr's own (server-local) time zone; `timestamp` is a relative "5 hours ago"
  timestamp?: string;
}
export interface SeerrCount {
  total?: number;
  pending?: number;
  approved?: number;
  processing?: number;
}
export interface SeerrRequest {
  id: number;
  type?: string; // movie | tv
  createdAt?: string;
  requestedBy?: { displayName?: string; username?: string };
}

export const appId = (app: ArrApp) => `arr:${app}`;

const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0);

/** Health rows that deserve attention (notices are informational). */
export const healthIssues = (h: HealthItem[] = []): number =>
  h.filter((x) => x.type === 'warning' || x.type === 'error').length;

function entity(app: ArrApp, status: Status, metrics: Record<string, number>, detail: string): Entity {
  return {
    id: appId(app),
    kind: 'service',
    label: app,
    status,
    source: 'arr',
    keys: [`app:${app}`, `svc:${app}`],
    weak: true, // the app's own container (if Docker sees one) stays the primary body
    category: 'media',
    metrics,
    detail,
  };
}

const plural = (n: number, w: string) => `${n} ${w}`;

export interface RadarrSonarrIn {
  queue: Paged;
  health: HealthItem[];
  missing: Paged;
  library: number; // movies or series
}
export function mapRadarrSonarr(app: 'radarr' | 'sonarr', i: RadarrSonarrIn): Entity {
  const queue = num(i.queue.totalRecords);
  const missing = num(i.missing.totalRecords);
  const issues = healthIssues(i.health);
  const metrics = { queue, missing, health: issues, library: i.library };
  const parts = [queue ? `${queue} in queue` : 'queue empty', `${missing} missing`];
  if (issues) parts.push(plural(issues, issues === 1 ? 'health issue' : 'health issues'));
  return entity(app, issues ? 'warn' : 'ok', metrics, parts.join(' · '));
}

export function mapProwlarr(
  indexers: IndexerRow[],
  statuses: IndexerStatusRow[],
  health: HealthItem[],
  now = Date.now(),
): Entity {
  const enabled = new Set(indexers.filter((x) => x.enable !== false).map((x) => x.id));
  const down = new Set(
    statuses
      .filter((s) => enabled.has(s.indexerId) && (!s.disabledTill || Date.parse(s.disabledTill) > now))
      .map((s) => s.indexerId),
  );
  const total = enabled.size;
  const indexersDown = down.size;
  const issues = healthIssues(health);
  const allDown = total > 0 && indexersDown >= total;
  const parts = [`${total - indexersDown}/${total} indexers healthy`];
  if (issues) parts.push(plural(issues, issues === 1 ? 'health issue' : 'health issues'));
  return entity(
    'prowlarr',
    allDown || issues ? 'warn' : 'ok',
    { indexers: total, indexersDown, health: issues },
    parts.join(' · '),
  );
}

export function mapBazarr(badges: { episodes?: number; movies?: number; status?: number }): Entity {
  const missing = num(badges.episodes) + num(badges.movies);
  const issues = num(badges.status);
  const parts = [`${missing} missing subtitles`];
  if (issues) parts.push(plural(issues, issues === 1 ? 'health issue' : 'health issues'));
  return entity('bazarr', issues ? 'warn' : 'ok', { missing, health: issues }, parts.join(' · '));
}

export function mapSeerr(c: SeerrCount): Entity {
  const pending = num(c.pending);
  const metrics = { pendingRequests: pending, requests: num(c.total), approved: num(c.approved) };
  const detail = pending ? `${pending} pending · ${num(c.total)} total` : `${num(c.total)} requests`;
  return entity('seerr', 'ok', metrics, detail);
}

/** Highest id seen; the marker for "new since last poll". undefined = nothing yet. */
export const maxId = (rows: { id: number }[]): number =>
  rows.reduce((m, r) => (Number.isFinite(r.id) ? Math.max(m, r.id) : m), 0);

const EPISODE = (r: HistoryRecord) => r.series !== undefined || r.episode !== undefined;

/** One history record -> its line (no id logic). null for event types we do not narrate. */
function historyLine(app: 'radarr' | 'sonarr', r: HistoryRecord, showTitles: boolean): NewEvent | null {
  const noun = app === 'radarr' ? 'movie' : 'episode';
  const verb = r.eventType === 'downloadFolderImported' ? 'imported' : r.eventType === 'grabbed' ? 'grabbed' : '';
  if (!verb) return null;
  let name = '';
  if (showTitles) {
    const t = app === 'radarr' ? r.movie?.title : r.series?.title;
    const ep =
      EPISODE(r) && r.episode?.episodeNumber !== undefined
        ? ` S${String(r.episode.seasonNumber ?? 0).padStart(2, '0')}E${String(r.episode.episodeNumber).padStart(2, '0')}`
        : '';
    const n = t ? `${t}${ep}` : r.sourceTitle;
    if (n) name = `: ${n}`;
  }
  const ts = toMs(r.date);
  return { source: 'arr', level: 'info', text: `${noun} ${verb}${name}`, target: appId(app), ...(ts ? { ts } : {}) };
}

/**
 * Radarr/Sonarr history -> lines for records newer than `since`. since === undefined (first poll): seed the log with
 * the newest few records, carrying their real timestamps (the store drops anything older than a day).
 */
export function historyEvents(
  app: 'radarr' | 'sonarr',
  since: number | undefined,
  rows: HistoryRecord[],
  showTitles: boolean,
): NewEvent[] {
  if (since === undefined) {
    const lines = rows.map((r) => historyLine(app, r, showTitles)).filter((e): e is NewEvent => e !== null);
    return newestOf(lines);
  }
  const out: NewEvent[] = [];
  for (const r of rows.filter((x) => x.id > since).sort((a, b) => a.id - b.id)) {
    const e = historyLine(app, r, showTitles);
    if (e) out.push(e);
  }
  return out;
}

/** Counts of grabbed / imported records in the hour before `now`, for the hourly digest. */
export function historyCounts(rows: HistoryRecord[], now: number): { grabbed: number; imported: number } {
  let grabbed = 0;
  let imported = 0;
  for (const r of rows) {
    const t = toMs(r.date);
    if (t === undefined || now - t > 3600 * 1000 || t > now + 60000) continue;
    if (r.eventType === 'grabbed') grabbed++;
    else if (r.eventType === 'downloadFolderImported') imported++;
  }
  return { grabbed, imported };
}

/** Bazarr history key: rows have no id, so subtitle id + timestamp identify one. */
export const bazarrKey = (r: BazarrHistoryRow) => `${r.subs_id ?? ''}@${r.parsed_timestamp ?? r.timestamp ?? ''}`;

/** Bazarr's `parsed_timestamp` is local wall-clock time without a zone; read it in this process's zone (TZ). */
export function bazarrTs(r: BazarrHistoryRow): number | undefined {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(r.parsed_timestamp ?? '');
  if (!m) return undefined;
  const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
  const t = new Date(year, Number(m[1]) - 1, Number(m[2]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/** What makes a row this one and no later one. The titles are for rows without a subtitle id. */
export const bazarrVersion = (r: BazarrHistoryRow): string | undefined =>
  r.parsed_timestamp ? JSON.stringify([bazarrKey(r), r.action, r.title, r.seriesTitle]) : undefined;

/** Bazarr history keys remembered between polls: two catch-up pages, and as many again as margin. */
const BAZARR_SEEN_MAX = 4 * CATCH_UP_ROWS;

export function bazarrEvents(
  seen: Set<string> | undefined,
  rows: BazarrHistoryRow[],
  showTitles: boolean,
): { events: NewEvent[]; seen: Set<string> } {
  const next = new Set<string>(seen);
  const fresh: NewEvent[] = [];
  const line = (r: BazarrHistoryRow): NewEvent => {
    const name = showTitles && (r.title ?? r.seriesTitle) ? `: ${r.title ?? r.seriesTitle}` : '';
    const ts = bazarrTs(r);
    return {
      source: 'arr',
      level: 'info',
      text: `subtitle ${r.action === 3 ? 'upgraded' : 'downloaded'}${name}`,
      target: appId('bazarr'),
      ...(ts ? { ts } : {}),
    };
  };
  for (const r of rows) {
    if (r.action !== 1 && r.action !== 3) continue;
    const k = bazarrKey(r);
    const known = next.delete(k); // re-added at the end: a row still listed must never be the one that is forgotten
    next.add(k);
    if (!known) fresh.push(line(r));
  }
  // first poll: seed with the newest few (real timestamps); afterwards: whatever is new
  const events = seen ? fresh : newestOf(fresh);
  // bounded: keep only the keys listed most recently
  return { events, seen: new Set([...next].slice(-BAZARR_SEEN_MAX)) };
}

export function seerrEvents(since: number | undefined, rows: SeerrRequest[], showTitles: boolean): NewEvent[] {
  const line = (r: SeerrRequest): NewEvent => {
    let text = 'new media request';
    if (showTitles) {
      const kind = r.type === 'movie' ? 'movie' : r.type === 'tv' ? 'show' : 'media';
      const who = r.requestedBy?.displayName ?? r.requestedBy?.username;
      text = `new ${kind} request${who ? ` from ${who}` : ''}`;
    }
    const ts = toMs(r.createdAt);
    return { source: 'arr', level: 'info', text, target: appId('seerr'), ...(ts ? { ts } : {}) };
  };
  if (since === undefined) return newestOf(rows.map(line)); // first poll: seed from the newest requests
  return rows
    .filter((x) => x.id > since)
    .sort((a, b) => a.id - b.id)
    .map(line);
}
