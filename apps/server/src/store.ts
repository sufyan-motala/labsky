import type { Delta, Edge, Entity, LabEvent, Level, Snapshot, SourceStatus } from '@labsky/model';

export interface NewEvent {
  source: string;
  text: string;
  level?: Level;
  actor?: string;
  target?: string;
  ts?: number;
}

type Listener = (d: Delta) => void;

const MAX_EVENTS = 200;

/**
 * In-memory universe. Each adapter owns the entities it reports (one writer per source), the store merges them,
 * and `flush` turns everything that changed since the last flush into one Delta for all SSE clients.
 */
export class Store {
  site: string;
  rev = 0;
  private bySource = new Map<string, Map<string, Entity>>();
  private entities = new Map<string, Entity>();
  private serialized = new Map<string, string>(); // id -> JSON, to detect real changes
  private edgesBySource = new Map<string, Edge[]>();
  private events: LabEvent[] = [];
  private sources = new Map<string, SourceStatus>();
  private nextEventId = 1;
  private pendingUpsert = new Set<string>();
  private pendingRemove = new Set<string>();
  private pendingEvents: LabEvent[] = [];
  private edgesDirty = false;
  private sourcesDirty = false;
  private listeners = new Set<Listener>();

  constructor(site: string) {
    this.site = site;
  }

  /** Replace everything `source` reports. Entities it no longer reports are removed. */
  applyResult(source: string, entities: Entity[], edges?: Edge[]): void {
    const prev = this.bySource.get(source) ?? new Map<string, Entity>();
    const next = new Map<string, Entity>();
    for (const e of entities) {
      const ent = { ...e, source };
      next.set(ent.id, ent);
      const json = JSON.stringify(ent);
      if (this.serialized.get(ent.id) !== json) {
        this.serialized.set(ent.id, json);
        this.entities.set(ent.id, ent);
        this.pendingUpsert.add(ent.id);
        this.pendingRemove.delete(ent.id);
      }
    }
    for (const id of prev.keys()) {
      if (!next.has(id)) {
        this.entities.delete(id);
        this.serialized.delete(id);
        this.pendingUpsert.delete(id);
        this.pendingRemove.add(id);
      }
    }
    this.bySource.set(source, next);
    if (edges) {
      const old = this.edgesBySource.get(source);
      if (JSON.stringify(old) !== JSON.stringify(edges)) {
        this.edgesBySource.set(source, edges);
        this.edgesDirty = true;
      }
    }
  }

  setSource(status: SourceStatus): void {
    const old = this.sources.get(status.id);
    if (!old || old.ok !== status.ok || old.error !== status.error) this.sourcesDirty = true;
    this.sources.set(status.id, status);
  }

  addEvent(e: NewEvent): LabEvent {
    const ev: LabEvent = {
      id: this.nextEventId++,
      ts: e.ts ?? Date.now(),
      source: e.source,
      level: e.level ?? 'info',
      text: e.text,
      ...(e.actor ? { actor: e.actor } : {}),
      ...(e.target ? { target: e.target } : {}),
    };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.pendingEvents.push(ev);
    return ev;
  }

  getSource(id: string): SourceStatus | undefined {
    return this.sources.get(id);
  }

  has(id: string): boolean {
    return this.entities.has(id);
  }

  snapshot(): Snapshot {
    // Events not flushed yet go out in the next delta; leaving them out here stops a new client seeing them twice.
    const cut = this.pendingEvents.length ? this.pendingEvents[0].id : Infinity;
    return {
      rev: this.rev,
      site: this.site,
      entities: [...this.entities.values()],
      edges: [...this.edgesBySource.values()].flat(),
      events: this.events.filter((e) => e.id < cut).slice(-60),
      sources: [...this.sources.values()],
    };
  }

  /** Collect pending changes into one Delta and send it to every listener. Returns null when nothing changed. */
  flush(): Delta | null {
    const nothing =
      !this.pendingUpsert.size && !this.pendingRemove.size && !this.pendingEvents.length && !this.edgesDirty && !this.sourcesDirty;
    if (nothing) return null;
    const d: Delta = { rev: ++this.rev };
    if (this.pendingUpsert.size) d.upsert = [...this.pendingUpsert].map((id) => this.entities.get(id)!).filter(Boolean);
    if (this.pendingRemove.size) d.remove = [...this.pendingRemove];
    if (this.pendingEvents.length) d.events = this.pendingEvents;
    if (this.edgesDirty) d.edges = [...this.edgesBySource.values()].flat();
    if (this.sourcesDirty) d.sources = [...this.sources.values()];
    this.pendingUpsert.clear();
    this.pendingRemove.clear();
    this.pendingEvents = [];
    this.edgesDirty = false;
    this.sourcesDirty = false;
    for (const l of this.listeners) l(d);
    return d;
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  get watchers(): number {
    return this.listeners.size;
  }
}
