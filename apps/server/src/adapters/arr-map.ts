// Pure mapping for the *arr family + Seerr: API responses -> one weak service entity per app, plus event lines.
// Privacy: the wall is public, so titles and people only appear in text when `showTitles` is on.
import type { Entity, Status } from '@labsky/model';
import type { NewEvent } from '../store.ts';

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
  parsed_timestamp?: string;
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
  requestedBy?: { displayName?: string; username?: string };
}

export const appId = (app: ArrApp) => `arr:${app}`;

const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0);

/** Health rows that deserve attention (notices are informational). */
export const healthIssues = (h: HealthItem[] = []): number => h.filter((x) => x.type === 'warning' || x.type === 'error').length;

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

export function mapProwlarr(indexers: IndexerRow[], statuses: IndexerStatusRow[], health: HealthItem[], now = Date.now()): Entity {
  const enabled = new Set(indexers.filter((x) => x.enable !== false).map((x) => x.id));
  const down = new Set(
    statuses.filter((s) => enabled.has(s.indexerId) && (!s.disabledTill || Date.parse(s.disabledTill) > now)).map((s) => s.indexerId),
  );
  const total = enabled.size;
  const indexersDown = down.size;
  const issues = healthIssues(health);
  const allDown = total > 0 && indexersDown >= total;
  const parts = [`${total - indexersDown}/${total} indexers healthy`];
  if (issues) parts.push(plural(issues, issues === 1 ? 'health issue' : 'health issues'));
  return entity('prowlarr', allDown || issues ? 'warn' : 'ok', { indexers: total, indexersDown, health: issues }, parts.join(' · '));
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
export const maxId = (rows: { id: number }[]): number => rows.reduce((m, r) => Math.max(m, r.id), 0);

const EPISODE = (r: HistoryRecord) => r.series !== undefined || r.episode !== undefined;

/** Radarr/Sonarr history -> lines for records newer than `since`. since === undefined (first poll): say nothing. */
export function historyEvents(app: 'radarr' | 'sonarr', since: number | undefined, rows: HistoryRecord[], showTitles: boolean): NewEvent[] {
  if (since === undefined) return [];
  const noun = app === 'radarr' ? 'movie' : 'episode';
  const out: NewEvent[] = [];
  for (const r of rows.filter((x) => x.id > since).sort((a, b) => a.id - b.id)) {
    const verb = r.eventType === 'downloadFolderImported' ? 'imported' : r.eventType === 'grabbed' ? 'grabbed' : '';
    if (!verb) continue;
    let name = '';
    if (showTitles) {
      const t = app === 'radarr' ? r.movie?.title : r.series?.title;
      const ep = EPISODE(r) && r.episode?.episodeNumber !== undefined ? ` S${String(r.episode.seasonNumber ?? 0).padStart(2, '0')}E${String(r.episode.episodeNumber).padStart(2, '0')}` : '';
      const n = t ? `${t}${ep}` : r.sourceTitle;
      if (n) name = `: ${n}`;
    }
    out.push({ source: 'arr', level: 'info', text: `${noun} ${verb}${name}`, target: appId(app) });
  }
  return out;
}

/** Bazarr history key: rows have no id, so subtitle id + timestamp identify one. */
export const bazarrKey = (r: BazarrHistoryRow) => `${r.subs_id ?? ''}@${r.parsed_timestamp ?? r.timestamp ?? ''}`;

export function bazarrEvents(seen: Set<string> | undefined, rows: BazarrHistoryRow[], showTitles: boolean): { events: NewEvent[]; seen: Set<string> } {
  const next = new Set<string>(seen);
  const events: NewEvent[] = [];
  for (const r of rows) {
    if (r.action !== 1 && r.action !== 3) continue;
    const k = bazarrKey(r);
    if (next.has(k)) continue;
    next.add(k);
    if (!seen) continue;
    const name = showTitles && (r.title ?? r.seriesTitle) ? `: ${r.title ?? r.seriesTitle}` : '';
    events.push({ source: 'arr', level: 'info', text: `subtitle ${r.action === 3 ? 'upgraded' : 'downloaded'}${name}`, target: appId('bazarr') });
  }
  // bounded: keep only the newest keys we have seen
  return { events, seen: new Set([...next].slice(-200)) };
}

export function seerrEvents(since: number | undefined, rows: SeerrRequest[], showTitles: boolean): NewEvent[] {
  if (since === undefined) return [];
  const out: NewEvent[] = [];
  for (const r of rows.filter((x) => x.id > since).sort((a, b) => a.id - b.id)) {
    let text = 'new media request';
    if (showTitles) {
      const kind = r.type === 'movie' ? 'movie' : r.type === 'tv' ? 'show' : 'media';
      const who = r.requestedBy?.displayName ?? r.requestedBy?.username;
      text = `new ${kind} request${who ? ` from ${who}` : ''}`;
    }
    out.push({ source: 'arr', level: 'info', text, target: appId('seerr') });
  }
  return out;
}
