// Client-side mirror of the server universe: a Snapshot, then Deltas applied in order.
import type { Delta, Display, Edge, Entity, EntityPatch, LabEvent, Snapshot, SourceStatus } from '@labsky/model';

/** What changed in one apply, so renderers only redo what they must. */
export interface Change {
  topo: boolean; // entity set, kind or parent changed: scene rebuilds geometry
  metrics: boolean; // status/metrics/labels changed: in-place updates
  edges: boolean;
  sources: boolean;
  reset: boolean; // whole state replaced by a snapshot
  events: LabEvent[]; // new events, oldest first, never seen before
}

export type Listener = (c: Change) => void;

const RECENT = 30;

/** The entity after applying a server patch (a new object: renderers may compare by identity). */
export function applyPatch(prev: Entity, p: EntityPatch): Entity {
  const { id: _id, metrics, dropMetrics, unset, ...fields } = p;
  const next: Entity = { ...prev, ...fields };
  if (metrics || dropMetrics) {
    const m = { ...prev.metrics, ...metrics };
    for (const k of dropMetrics || []) delete m[k];
    next.metrics = m;
  }
  for (const f of unset || []) delete (next as unknown as Record<string, unknown>)[f]; // after metrics: may unset them
  return next;
}

/** The client has missed part of the stream; the transport reconnects for a fresh snapshot. */
export class Desync extends Error {}

export class Store {
  rev = 0;
  site = '';
  tz = '';
  /** Server-side render defaults (LABSKY_FPS etc.); URL parameters override them. */
  display: Display = {};
  entities = new Map<string, Entity>();
  edges: Edge[] = [];
  sources: SourceStatus[] = [];
  /** Bumped whenever the topology changes; the scene compares it to decide on a rebuild. */
  topoVersion = 0;
  /** The newest events (oldest first, max RECENT), so late subscribers such as the lazy scene can replay them. */
  recent: LabEvent[] = [];
  private lastEventId = -1;
  private boot: string | undefined;
  private listeners: Listener[] = [];
  private broken = new Set<Listener>();

  on(fn: Listener): void {
    this.listeners.push(fn);
  }

  private emit(c: Change): void {
    if (c.topo) this.topoVersion++;
    // A renderer bug must not skip later listeners or reach the transport, where it would look like a bad
    // delta and reconnect forever (the fresh snapshot throws again). Logged once per listener.
    for (const fn of this.listeners) {
      try {
        fn(c);
      } catch (err) {
        if (!this.broken.has(fn)) {
          this.broken.add(fn);
          console.error('labsky: store listener failed', err);
        }
      }
    }
  }

  private freshEvents(evs: LabEvent[] | undefined): LabEvent[] {
    if (!evs?.length) return [];
    const out: LabEvent[] = [];
    for (const e of evs) {
      if (e.id > this.lastEventId) out.push(e);
    }
    if (out.length) {
      this.lastEventId = Math.max(this.lastEventId, ...out.map((e) => e.id));
      this.recent.push(...out.slice(-RECENT));
      if (this.recent.length > RECENT) this.recent.splice(0, this.recent.length - RECENT);
    }
    return out;
  }

  applySnapshot(s: Snapshot): void {
    const prevKeys = this.topoKey();
    // A restarted server starts its rev and event ids from 0 again: only then forget which events were printed.
    // The boot id says so even when the new server's rev has already passed the old one (client offline for longer
    // than the old server's uptime); `rev` going backwards covers a server without it. The newest ids cannot tell:
    // the snapshot carries only the 60 newest events *by time*, and seeded history gets new ids with old timestamps,
    // so the highest ids may be missing from a plain reconnect's snapshot.
    if (s.boot !== this.boot || s.rev < this.rev) this.lastEventId = -1;
    this.boot = s.boot;
    this.rev = s.rev;
    this.site = s.site;
    this.tz = s.tz || '';
    this.display = s.display || {};
    this.entities = new Map(s.entities.map((e) => [e.id, e]));
    this.edges = s.edges || [];
    this.sources = s.sources || [];
    const evs = s.events || [];
    const events = this.freshEvents(evs);
    this.emit({
      topo: prevKeys !== this.topoKey(),
      metrics: true,
      edges: true,
      sources: true,
      reset: true,
      events,
    });
  }

  /** Throws `Desync` (after applying and emitting the rest) when the delta assumes state this client lacks. */
  applyDelta(d: Delta): void {
    if (d.rev && d.rev < this.rev) return; // stale (arrived after a newer snapshot)
    this.rev = d.rev || this.rev;
    let topo = false;
    let metrics = false;
    let missing: string | undefined;
    for (const e of d.upsert || []) {
      const prev = this.entities.get(e.id);
      if (!prev || prev.kind !== e.kind || prev.parent !== e.parent) topo = true;
      this.entities.set(e.id, e);
      metrics = true;
    }
    for (const p of d.patch || []) {
      const prev = this.entities.get(p.id);
      if (!prev) {
        missing ??= p.id; // cannot happen on an in-order stream: we are out of step, resync below
        continue;
      }
      const e = applyPatch(prev, p);
      if (e.kind !== prev.kind || e.parent !== prev.parent) topo = true;
      this.entities.set(p.id, e);
      metrics = true;
    }
    for (const id of d.remove || []) {
      if (this.entities.delete(id)) topo = true;
    }
    if (d.edges) this.edges = d.edges;
    if (d.sources) this.sources = d.sources;
    this.emit({
      topo,
      metrics: metrics || topo,
      edges: !!d.edges,
      sources: !!d.sources,
      reset: false,
      events: this.freshEvents(d.events),
    });
    if (missing !== undefined) throw new Desync(`patch for unknown entity ${missing}`);
  }

  private topoKey(): string {
    let k = '';
    for (const e of this.entities.values()) k += e.id + '|' + e.kind + '|' + (e.parent || '') + '\n';
    return k;
  }
}

/** The server pings every 25 s; silence for this long means a half-open socket or a buffering proxy. */
export const STALL_MS = 60_000;

/**
 * Keeps one EventSource alive with capped, jittered exponential backoff; each (re)connect starts with a snapshot.
 * A watchdog treats a silent stream as dead (EventSource raises no error on a half-open TCP connection, so a wall
 * would otherwise show "live" over frozen data for days). Backoff resets on a good snapshot, not on `open`.
 */
export function connect(store: Store, onLink: (up: boolean) => void): void {
  let delay = 1000;
  let es: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let dog: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(dog);
    dog = setTimeout(fail, STALL_MS);
  };
  const fail = () => {
    clearTimeout(dog);
    onLink(false);
    es?.close();
    es = null;
    clearTimeout(retry);
    retry = setTimeout(open, delay * (0.75 + Math.random() * 0.5));
    delay = Math.min(delay * 2, 30000);
  };
  const open = () => {
    es = new EventSource('/api/stream');
    arm(); // also covers a connect that hangs without ever opening or erroring
    es.addEventListener('open', () => {
      onLink(true);
      arm();
    });
    es.addEventListener('ping', arm);
    es.addEventListener('snapshot', (m) => {
      arm();
      try {
        store.applySnapshot(JSON.parse((m as MessageEvent<string>).data) as Snapshot);
        delay = 1000;
      } catch (err) {
        console.warn('labsky: bad snapshot', err);
        fail();
      }
    });
    es.addEventListener('delta', (m) => {
      arm();
      try {
        store.applyDelta(JSON.parse((m as MessageEvent<string>).data) as Delta);
      } catch (err) {
        console.warn(err instanceof Desync ? 'labsky: resync' : 'labsky: bad delta', err);
        fail(); // state may now be out of step: reconnect for a fresh snapshot
      }
    });
    es.addEventListener('error', fail);
  };
  open();
}
