import { randomUUID } from 'node:crypto';
import { config } from './config.ts';
import type {
  Delta,
  Display,
  Edge,
  Entity,
  EntityPatch,
  Fx,
  Tool,
  LabEvent,
  Level,
  Snapshot,
  SourceStatus,
} from '@labsky/model';
import { type SourceData, type Stitched, stitch } from './stitch.ts';
import { quantiseEdge, quantiseEntity } from './quantise.ts';
import { sanitiseEvent } from './sanitise.ts';

export interface NewEvent {
  source: string;
  text: string;
  level?: Level;
  actor?: string;
  target?: string;
  fx?: Fx;
  tool?: Tool;
  /** ms epoch when it really happened (seeded history). Default: now. Older than MAX_EVENT_AGE_MS is dropped. */
  ts?: number;
  /** ms epoch when it was observed, for a live line whose `ts` (a run's start) may be earlier. Never set on seeded history. */
  seenTs?: number;
}

/** `json()` stringifies the delta once, however many listeners ask (every SSE client sends the same text). */
export interface Flushed {
  delta: Delta;
  json(): string;
}
type Listener = (f: Flushed) => void;

const FIELDS = ['kind', 'label', 'status', 'source', 'parent', 'weak', 'category', 'detail'] as const;

/** What a client holding `a` must change to hold `b`. Null when they are the same. */
export function diffEntity(a: Entity, b: Entity): EntityPatch | null {
  const p: EntityPatch = { id: b.id };
  let any = false;
  const set = p as unknown as Record<string, unknown>;
  for (const f of FIELDS) {
    if (a[f] === b[f]) continue;
    any = true;
    if (b[f] === undefined) (p.unset ??= []).push(f);
    else set[f] = b[f];
  }
  if (JSON.stringify(a.keys) !== JSON.stringify(b.keys)) {
    any = true;
    if (b.keys === undefined) (p.unset ??= []).push('keys');
    else p.keys = b.keys;
  }
  const am = a.metrics ?? {};
  const bm = b.metrics ?? {};
  for (const k of Object.keys(bm)) {
    if (am[k] !== bm[k]) ((p.metrics ??= {})[k] = bm[k]), (any = true);
  }
  for (const k of Object.keys(am)) {
    if (!(k in bm)) (p.dropMetrics ??= []).push(k), (any = true);
  }
  if (a.metrics && !b.metrics) {
    // Whole object gone (its keys are in dropMetrics above): unset it, or the client keeps an empty `metrics: {}`.
    p.dropMetrics ??= []; // pages loaded before `unset` covered metrics still clear it, as before
    (p.unset ??= []).push('metrics');
    any = true;
  }
  return any ? p : null;
}

const MAX_EVENTS = 200;
/** History older than this is not news on a wall screen. */
/** How far back seeded history may reach. LABSKY_EVENT_MAX_AGE_HOURS overrides (default 24). */
export const MAX_EVENT_AGE_MS = config.eventMaxAgeHours * 3600 * 1000;

/**
 * In-memory universe. Each adapter owns the raw entities it reports (one writer per source). Before anything is
 * sent, the stitcher merges them into one view (shared keys -> one body, refs resolved), and `flush` diffs that
 * merged view against the last one sent, so clients only ever see merged entities.
 */
export class Store {
  site: string;
  tz: string;
  display: Display;
  rev = 0;
  /** Per process: lets a client tell a restart (rev and event ids from 0 again) from a plain reconnect. */
  readonly boot = randomUUID();
  private order: string[]; // adapter registration order: earlier sources win stitching ties
  private raw = new Map<string, { entities: Entity[]; edges: Edge[]; json: string; edgesJson: string }>();
  private view: Stitched = stitch([]);
  private dirty = false; // raw data changed since the view was last built
  private entities = new Map<string, Entity>(); // merged view, by id
  private serialized = new Map<string, string>(); // id -> JSON of the merged entity, to detect real changes
  private sent = new Map<string, Entity>(); // what clients were last sent per entity: deltas are diffed against it
  private edges: Edge[] = [];
  private edgesJson = '[]';
  private events: LabEvent[] = [];
  private sources = new Map<string, SourceStatus>();
  private nextEventId = 1;
  private pendingUpsert = new Set<string>();
  private pendingRemove = new Set<string>();
  private pendingEvents: LabEvent[] = [];
  private edgesDirty = false;
  private sourcesDirty = false;
  private listeners = new Set<Listener>();
  private observers = new Set<Listener>();

  /**
   * `sourceOrder` is the adapter registration order (pass the adapter ids). A source missing from it is ordered
   * after all listed ones, by its first `applyResult` call.
   */
  constructor(site: string, sourceOrder: string[] = [], tz = '', display: Display = {}) {
    this.site = site;
    this.tz = tz;
    this.display = display;
    this.order = [...sourceOrder];
  }

  /** Replace everything `source` reports. Entities it no longer reports are removed (once the view is rebuilt). */
  applyResult(source: string, entities: Entity[], edges?: Edge[]): void {
    if (!this.order.includes(source)) this.order.push(source);
    const prev = this.raw.get(source);
    const ents = entities.map((e) => (e.source === source ? e : { ...e, source }));
    const json = JSON.stringify(ents);
    const nextEdges = edges ?? prev?.edges ?? [];
    const edgesJson = edges ? JSON.stringify(edges) : (prev?.edgesJson ?? '[]');
    if (prev && prev.json === json && prev.edgesJson === edgesJson) return; // identical poll: nothing to rebuild
    this.raw.set(source, { entities: ents, edges: nextEdges, json, edgesJson });
    this.dirty = true;
  }

  /** Rebuild the merged view if raw data changed, and queue what differs from the last view. */
  private sync(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const input: SourceData[] = [];
    for (const id of this.order) {
      const r = this.raw.get(id);
      if (r) input.push({ source: id, entities: r.entities, edges: r.edges });
    }
    this.view = stitch(input);
    const next = new Map<string, Entity>();
    for (const raw of this.view.entities) {
      const e = quantiseEntity(raw);
      next.set(e.id, e);
      const json = JSON.stringify(e);
      if (this.serialized.get(e.id) !== json) {
        this.serialized.set(e.id, json);
        this.pendingUpsert.add(e.id);
        this.pendingRemove.delete(e.id);
      }
    }
    for (const id of this.entities.keys()) {
      if (!next.has(id)) {
        this.serialized.delete(id);
        this.pendingUpsert.delete(id);
        this.pendingRemove.add(id);
      }
    }
    this.entities = next;
    const edges = this.view.edges.map(quantiseEdge);
    const ej = JSON.stringify(edges);
    if (ej !== this.edgesJson) {
      this.edgesJson = ej;
      this.edges = edges;
      this.edgesDirty = true;
    }
  }

  setSource(status: SourceStatus): void {
    const old = this.sources.get(status.id);
    if (!old || old.ok !== status.ok || old.error !== status.error) this.sourcesDirty = true;
    this.sources.set(status.id, status);
  }

  /**
   * actor/target may be refs (id of any merged member, `key:<k>`, `~text`); ones that do not resolve are dropped.
   * The single way into the event log, so every producer (API, adapters' start() emitters, showtime) is clamped here.
   */
  addEvent(input: NewEvent): LabEvent {
    const e = sanitiseEvent(input);
    this.sync();
    const actor = e.actor ? this.view.resolve(e.actor) : undefined;
    const target = e.target ? this.view.resolve(e.target) : undefined;
    const now = Date.now();
    const ts = Math.min(e.ts ?? now, now); // a clock-skewed source cannot write into the future
    const ev: LabEvent = {
      id: this.nextEventId++,
      ts,
      ...(e.seenTs !== undefined ? { seenTs: Math.min(e.seenTs, now) } : {}),
      source: e.source,
      level: e.level,
      text: e.text,
      ...(actor ? { actor } : {}),
      ...(target ? { target } : {}),
      ...(e.fx ? { fx: e.fx } : {}),
      ...(e.tool ? { tool: e.tool } : {}),
    };
    if (now - ts > MAX_EVENT_AGE_MS) return ev; // too old to show: never stored, never sent
    if (!ev.text) return ev; // nothing left after cleaning (only control chars/blanks): no blank terminal line
    // Keep the log in time order: seeded history arrives after newer live lines. Scan back from the end (usually 0 steps).
    let at = this.events.length;
    while (at > 0 && this.events[at - 1].ts > ts) at--;
    this.events.splice(at, 0, ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.pendingEvents.push(ev);
    return ev;
  }

  /** Remove a source from the list (a temporary one, like showtime, that has ended). */
  dropSource(id: string): void {
    if (this.sources.delete(id)) this.sourcesDirty = true;
  }

  getSource(id: string): SourceStatus | undefined {
    return this.sources.get(id);
  }

  /**
   * The merged entities as they would be if `source` reported nothing (not quantised; ids match `snapshot()`). Showtime
   * overlays the real lab and must read it without its own output: from the merged view, its bodies would keep
   * themselves alive. A copy: merged entities share objects (metrics, keys) with the adapters' raw results.
   */
  entitiesWithout(source: string): Entity[] {
    const input: SourceData[] = [];
    for (const id of this.order) {
      const r = id === source ? undefined : this.raw.get(id);
      if (r) input.push({ source: id, entities: r.entities, edges: r.edges });
    }
    return structuredClone(stitch(input).entities);
  }

  has(id: string): boolean {
    this.sync();
    return this.entities.has(id);
  }

  /**
   * Flushes first, so a snapshot holds exactly what deltas have been diffed against: a client that snapshots between
   * flushes would otherwise hold unflushed state that later deltas skip (a field changed and back, an entity dropped
   * and back) and stay wrong until it reconnects. Subscribe in the same tick to get every later delta.
   */
  snapshot(): Snapshot {
    this.flush();
    return {
      rev: this.rev,
      boot: this.boot,
      site: this.site,
      ...(this.tz ? { tz: this.tz } : {}),
      ...(Object.keys(this.display).length ? { display: this.display } : {}),
      entities: [...this.entities.values()],
      edges: this.edges,
      events: this.events.slice(-60),
      sources: [...this.sources.values()],
    };
  }

  /** Collect pending changes into one Delta and send it to every listener. Returns null when nothing changed. */
  flush(): Delta | null {
    this.sync();
    const nothing =
      !this.pendingUpsert.size &&
      !this.pendingRemove.size &&
      !this.pendingEvents.length &&
      !this.edgesDirty &&
      !this.sourcesDirty;
    if (nothing) return null;
    const d: Delta = { rev: ++this.rev };
    // Entities clients already have go out as field-level patches; new ones in full.
    for (const id of this.pendingUpsert) {
      const e = this.entities.get(id);
      if (!e) continue;
      const before = this.sent.get(id);
      this.sent.set(id, e);
      if (!before) (d.upsert ??= []).push(e);
      else {
        const p = diffEntity(before, e);
        if (p) (d.patch ??= []).push(p);
      }
    }
    if (this.pendingRemove.size) {
      d.remove = [...this.pendingRemove];
      for (const id of d.remove) this.sent.delete(id);
    }
    if (this.pendingEvents.length) d.events = [...this.pendingEvents].sort((a, b) => a.ts - b.ts || a.id - b.id);
    if (this.edgesDirty) d.edges = this.edges;
    if (this.sourcesDirty) d.sources = [...this.sources.values()];
    this.pendingUpsert.clear();
    this.pendingRemove.clear();
    this.pendingEvents = [];
    this.edgesDirty = false;
    this.sourcesDirty = false;
    if (this.listeners.size || this.observers.size) {
      let json: string | undefined;
      const flushed: Flushed = { delta: d, json: () => (json ??= JSON.stringify(d)) };
      for (const l of this.observers) l(flushed);
      for (const l of this.listeners) l(flushed);
    }
    return d;
  }

  /** For a viewer (a connected browser): counts in `watchers`, which keeps the pollers at full speed. */
  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** For the server's own use (history): same deltas, but not a viewer, so the lab may still go idle. */
  observe(l: Listener): () => void {
    this.observers.add(l);
    return () => this.observers.delete(l);
  }

  get watchers(): number {
    return this.listeners.size;
  }
}
