// Timelapse history: a bounded ring of compact frames of what the live stream already exposes (same merged,
// quantised entities, edges, sources and events), nothing more. Only NAMES and numbers already on the wall are kept.
//
// Layout: the ring is a list of segments. A segment is one full keyframe (a Snapshot-shaped JSON string) plus the
// frames after it (Delta-shaped JSON strings with `t`, only what changed). Strings, not objects: the byte count is
// exact, the cap is enforceable, and V8 stores ASCII JSON at ~1 byte/char. Whole segments are evicted from the
// oldest end, when they are older than the window or when the byte cap is hit.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import type { Delta, Edge, Entity, EntityPatch, LabEvent, Snapshot, SourceStatus } from '@labsky/model';
import { diffEntity } from './store.ts';

export interface HistoryOptions {
  hours: number;
  maxBytes: number;
  /** Segment length: also the granularity of eviction (the ring holds `hours` plus up to one segment). */
  segmentMs?: number;
  /** Default `step` of a query (the recording interval). */
  sampleMs?: number;
  now?: () => number;
  /** Time that really passed, in ms: unlike `now`, setting the clock does not change it. Default: the host's uptime. */
  uptime?: () => number;
}

export type Frame = Delta & { t: number };

/** A frame as the ring holds it. `boot`: see withLines(). */
type StoredDelta = Delta & { boot?: true };

/** The folded state a keyframe or a prefix of frames describes. */
interface State {
  entities: Map<string, Entity>;
  edges: Edge[];
  sources: SourceStatus[];
  events: LabEvent[];
}

interface Segment {
  t0: number;
  /** Last sample taken into it, changed or not (an unchanged one leaves no frame). */
  end: number;
  /** The first segment a server process recorded: its sources report recent history again from here on. */
  boot?: true;
  key: string;
  frames: string[];
  bytes: number;
}

export const KEY_EVENTS = 30; // events carried by a keyframe / a replay base
const FRAME_EVENTS = 50;
const SEGMENT_MS = 3600_000; // default, and the longest a segment gets unless `segmentMs` says otherwise
const MAX_OUT_FRAMES = 4000; // one response never carries more frames than this (step is raised instead)
/** Replay-only damping: a metric that moved less than this fraction (5%) is not worth a frame (a day at 30 s is 2880 frames). */
const DAMP = 0.05;
/** How long the clock must keep reading earlier than the last sample before that is believed (at least 3 samples). */
const STEP_BACK_MS = 300_000;

/** When a stored frame takes effect. record() writes `t` first, so the frame need not be parsed (NaN: not one of ours). */
const frameTime = (f: string): number => Number(/^\{"t":(\d+)/.exec(f)?.[1]);

const sizeOf = (key: string, frames: string[]): number => frames.reduce((n, f) => n + f.length, key.length);

/** `segs` without what is stamped later than `t`. */
function cutAfter(segs: Segment[], t: number): Segment[] {
  return segs
    .filter((s) => s.t0 <= t)
    .map((s) => {
      if (s.end <= t) return s;
      const cut = s.frames.findIndex((f) => frameTime(f) > t);
      const frames = s.frames.slice(0, cut < 0 ? undefined : cut); // the rest too: a frame builds on those before it
      return { ...s, end: t, frames, bytes: sizeOf(s.key, frames) };
    });
}

/**
 * `ring` with `aside` put back in place of what overlaps it, unless that costs more recorded time than it returns.
 * Time, not frames: a quiet lab leaves hardly any, however long it was recorded.
 */
function rejoin(ring: Segment[], aside: Segment[]): Segment[] {
  if (!aside.length) return ring;
  const joined = [...cutAfter(ring, aside[0].t0 - 1), ...aside];
  const covered = (segs: Segment[]) => segs.reduce((n, s) => n + s.end - s.t0, 0);
  return covered(joined) >= covered(ring) ? withLines(joined, ring) : withLines(ring, aside);
}

/**
 * `segs` plus the log lines that only `dropped` has, as frames at the end: their own times overlap what is kept.
 * A restart among them stays marked (`boot` on its frame), so query() still knows the lines said again after it.
 */
function withLines(segs: Segment[], dropped: Segment[]): Segment[] {
  const kept = new Set(segs.flatMap((s) => [s.key, ...s.frames])); // a segment cut by a step back is in both, in part or whole
  const last = segs[segs.length - 1];
  const moved = dropped.flatMap((s) =>
    [s.key, ...s.frames].flatMap((f, i) => {
      if (kept.has(f)) return [];
      const d = JSON.parse(f) as StoredDelta;
      const boot = i === 0 ? s.boot : d.boot; // [0] is the keyframe
      return d.events?.length || boot ? [JSON.stringify({ t: last.end, boot, events: d.events })] : [];
    }),
  );
  if (!moved.length) return segs;
  const frames = [...last.frames, ...moved];
  return [...segs.slice(0, -1), { ...last, frames, bytes: sizeOf(last.key, frames) }];
}

/**
 * Drops the lines a restarted server says again (see query()): after each restart, one for each time the same line
 * (time, source, text, as the page compares them) was shown before it. Two alike within one run are two events.
 */
function repeatFilter(): { restart(): void; fresh(evs: LabEvent[]): LabEvent[] } {
  const shown = new Map<string, number>();
  let repeats = new Map<string, number>(); // what may still be said again since the last restart
  return {
    restart: () => void (repeats = new Map(shown)),
    fresh: (evs) =>
      evs.filter((e) => {
        const k = `${e.ts}\n${e.source}\n${e.text}`;
        const left = repeats.get(k);
        if (left) repeats.set(k, left - 1);
        else shown.set(k, (shown.get(k) ?? 0) + 1);
        return !left;
      }),
  };
}

/** Apply a patch (same rules as the web client's applyPatch; duplicated because server and web share no code). */
function patchEntity(prev: Entity, p: EntityPatch): Entity {
  const { id: _id, metrics, dropMetrics, unset, ...fields } = p;
  const next: Entity = { ...prev, ...fields };
  if (metrics || dropMetrics) {
    const m = { ...prev.metrics, ...metrics };
    for (const k of dropMetrics ?? []) delete m[k];
    next.metrics = m;
  }
  for (const f of unset ?? []) delete (next as unknown as Record<string, unknown>)[f]; // after metrics: may unset them
  return next;
}

function foldDelta(s: State, d: Delta): State {
  const entities = new Map(s.entities);
  for (const e of d.upsert ?? []) entities.set(e.id, e);
  for (const p of d.patch ?? []) {
    const prev = entities.get(p.id);
    if (prev) entities.set(p.id, patchEntity(prev, p));
  }
  for (const id of d.remove ?? []) entities.delete(id);
  const events = d.events?.length ? [...s.events, ...d.events].slice(-KEY_EVENTS) : s.events;
  return { entities, edges: d.edges ?? s.edges, sources: d.sources ?? s.sources, events };
}

/** What a holder of `a` must apply to hold `b` (events are passed in: a state has only a short tail of them). */
function diffState(a: State, b: State, events: LabEvent[]): Delta | null {
  const d: Delta = { rev: 0 };
  let any = false;
  for (const e of b.entities.values()) {
    const before = a.entities.get(e.id);
    if (!before) (d.upsert ??= []).push(e);
    else {
      const p = diffEntity(before, e);
      if (p) (d.patch ??= []).push(p);
    }
  }
  for (const id of a.entities.keys()) if (!b.entities.has(id)) (d.remove ??= []).push(id);
  if (JSON.stringify(a.edges) !== JSON.stringify(b.edges)) d.edges = b.edges;
  if (JSON.stringify(a.sources) !== JSON.stringify(b.sources)) d.sources = b.sources;
  if (events.length) d.events = events;
  any = !!(d.upsert || d.patch || d.remove || d.edges || d.sources || d.events);
  return any ? d : null;
}

/** `b` with metrics that moved less than DAMP (relative) replaced by `a`'s value, so they produce no patch. */
function damp(a: Entity | undefined, b: Entity): Entity {
  if (!a?.metrics || !b.metrics) return b;
  let out: Record<string, number> | undefined;
  for (const [k, v] of Object.entries(b.metrics)) {
    const w = a.metrics[k];
    if (w === undefined || w === v) continue;
    if (Math.abs(v - w) <= DAMP * Math.max(Math.abs(v), Math.abs(w))) (out ??= { ...b.metrics })[k] = w;
  }
  return out ? { ...b, metrics: out } : b;
}

/** Edge lists equal for replay purposes: same bodies and links, rates within DAMP. */
function sameEdges(a: Edge[], b: Edge[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.id !== y.id || x.from !== y.from || x.to !== y.to || x.kind !== y.kind) return false;
    const rx = x.rate ?? 0;
    const ry = y.rate ?? 0;
    if (rx !== ry && Math.abs(rx - ry) > DAMP * Math.max(rx, ry)) return false;
  }
  return true;
}

export interface HistoryQuery {
  from?: number;
  to?: number;
  step?: number;
}

export interface HistoryResponse {
  v: 1;
  /** Actual window and step served (clamped to what the ring holds / to the frame cap). */
  from: number;
  to: number;
  step: number;
  now: number;
  /** Full state at `from`, shaped like /api/snapshot (rev 0). */
  base: Snapshot;
  /** Deltas, oldest first, rev 1..n, `t` = ms epoch they take effect. Event ids are renumbered 1..n. */
  frames: Frame[];
}

export class History {
  readonly windowMs: number;
  readonly maxBytes: number;
  private segmentMs: number;
  private sampleMs: number;
  private now: () => number;
  private uptime: () => number;
  private segments: Segment[] = [];
  /** What was stamped later than a step back that was believed: put back if the clock turns out to have been slow. */
  private aside: Segment[] = [];
  private cur: State | null = null; // what a replay client holds right now (after the last recorded frame)
  private pendingEvents: LabEvent[] = [];
  private meta: { site: string; tz: string; display?: Snapshot['display'] } = { site: '', tz: '' };
  private bytes = 0;
  private behind = 0; // samples in a row at which the clock read earlier than the last recorded one
  private lastUp = NaN; // uptime at the last recorded sample; NaN: not known

  constructor(o: HistoryOptions) {
    this.windowMs = o.hours * 3600_000;
    this.maxBytes = o.maxBytes;
    this.segmentMs = Math.max(60_000, Math.min(o.segmentMs ?? SEGMENT_MS, this.windowMs / 4 || SEGMENT_MS));
    this.sampleMs = o.sampleMs ?? 30_000;
    this.now = o.now ?? Date.now;
    this.uptime = o.uptime ?? (() => uptime() * 1000); // goes on while the host is suspended; performance.now() may not
  }

  get enabled(): boolean {
    return this.windowMs > 0;
  }
  get byteSize(): number {
    return this.bytes;
  }
  get frameCount(): number {
    let n = 0;
    for (const s of this.segments) n += s.frames.length;
    return n;
  }
  get segmentCount(): number {
    return this.segments.length;
  }
  /** ms epoch of the oldest data held, or null. */
  get oldest(): number | null {
    return this.segments[0]?.t0 ?? null;
  }

  /** Events from a flushed delta (they are sent out live, so they are already on the wall). */
  noteEvents(evs: LabEvent[] | undefined): void {
    if (!this.enabled || !evs?.length) return;
    this.pendingEvents.push(...evs);
    if (this.pendingEvents.length > FRAME_EVENTS * 2)
      this.pendingEvents.splice(0, this.pendingEvents.length - FRAME_EVENTS * 2);
  }

  /** Record the current live snapshot. Call on a timer (default 30 s). */
  record(snap: Snapshot): void {
    if (!this.enabled || !snap.entities.length) return; // before the first poll there is nothing worth a keyframe
    const t = this.now();
    let seg = this.segments.at(-1);
    const jumped = !!seg && this.clockJumped(seg, t);
    // Any gap (clock set forward, host suspended) opens a new segment: rejoin() counts `t0` to `end` as recorded.
    let stepped = !!seg && this.endedBefore(seg, t);
    if (seg && t < seg.end) {
      // Either the clock is wrong now, or it ran ahead before and has been corrected. Touch nothing until it is clear
      // which (events wait): a glitch must not cost the ring, but what is stamped in the future would stall a replay.
      if (++this.behind < Math.max(3, STEP_BACK_MS / this.sampleMs)) return;
      this.setAside(t);
      seg = this.segments.at(-1);
      stepped = true;
    } else if (seg && this.aside.length && this.aside[0].end <= t) {
      const past = this.aside.filter((s) => s.end <= t);
      this.aside = this.aside.slice(past.length);
      // The clock was set forward past it: it was slow and has recovered. Reached just by time passing, recorded or not
      // (suspended, down): it did run ahead, forget it.
      if (jumped) this.segments = rejoin(this.segments, past);
      this.bytes = this.countBytes();
    }
    this.behind = 0;
    this.lastUp = this.uptime();
    this.meta = { site: snap.site, tz: snap.tz ?? '', ...(snap.display ? { display: snap.display } : {}) };
    const events = this.pendingEvents.splice(0).slice(-FRAME_EVENTS);
    const next: State = {
      entities: new Map(snap.entities.map((e) => [e.id, e])),
      edges: snap.edges,
      sources: snap.sources,
      events: [],
    };
    if (!this.cur || !seg || stepped || t - seg.t0 >= this.segmentMs) {
      const prevNone = !this.cur; // nothing recorded by this process yet
      // The log runs on across segments: keep the lines a replay opening here still shows. Apart from `events`,
      // which a query crossing into this segment reports as new. None after a restart (`cur` is null).
      const tail = [...(this.cur?.events ?? []), ...events].slice(-KEY_EVENTS);
      const prior = tail.slice(0, Math.max(0, tail.length - events.length));
      this.cur = { ...next, events: tail };
      const key = JSON.stringify({
        t,
        entities: [...this.cur.entities.values()],
        edges: this.cur.edges,
        sources: this.cur.sources,
        events: events.slice(-KEY_EVENTS),
        prior,
      });
      const boot = prevNone ? { boot: true as const } : {};
      this.segments.push({ t0: t, end: t, ...boot, key, frames: [], bytes: key.length });
      this.bytes += key.length;
    } else {
      seg.end = t;
      // Track what the client would hold (damped), not the raw snapshot, so slow drifts still add up to a frame.
      const entities = new Map<string, Entity>();
      for (const e of next.entities.values()) entities.set(e.id, damp(this.cur.entities.get(e.id), e));
      const state: State = {
        entities,
        edges: sameEdges(this.cur.edges, next.edges) ? this.cur.edges : next.edges,
        sources: next.sources,
        events: this.cur.events,
      };
      const d = diffState(this.cur, state, events);
      this.cur = { ...state, events: [...state.events, ...events].slice(-KEY_EVENTS) };
      if (d) {
        const { rev: _rev, ...rest } = d;
        const json = JSON.stringify({ t, ...rest });
        seg.frames.push(json);
        seg.bytes += json.length;
        this.bytes += json.length;
      }
    }
    this.evict(t);
  }

  /**
   * Believe a step back to `t`: take what is stamped later out of the ring. Either it was recorded while the clock ran
   * ahead, or the clock is slow now; the two look the same until the clock moves on, so keep it (see docs/history.md).
   */
  private setAside(t: number): void {
    const all = rejoin(this.segments, this.aside);
    this.aside = all.filter((s) => s.end > t);
    this.segments = cutAfter(all, t); // not of the old ring: its log lines may have moved
    this.bytes = this.countBytes();
  }

  private countBytes(): number {
    return [...this.segments, ...this.aside].reduce((n, s) => n + s.bytes, 0);
  }

  private evict(t: number): void {
    while (this.aside.length && this.bytes > this.maxBytes) this.bytes -= this.aside.shift()!.bytes;
    while (this.segments.length > 1) {
      const second = this.segments[1];
      // A segment may go once the NEXT one already starts inside the window (so the window stays fully covered).
      if (second.t0 > t - this.windowMs && this.bytes <= this.maxBytes) break;
      this.bytes -= this.segments.shift()!.bytes;
    }
  }

  /** The state at `from` plus coalesced frames up to `to`, or null when nothing is recorded. */
  query(q: HistoryQuery = {}): HistoryResponse | null {
    const now = this.now();
    const oldest = this.segments[0]?.t0;
    if (oldest === undefined || oldest > now) return null; // all in the future: the clock was corrected, see record()
    // A NaN/Infinity field means "default": NaN would never satisfy `c >= to` (the frame loop spins forever) and an
    // infinite value would reach the JSON response as null. HTTP input is already finite (parseWhen/parseSpan); this guards direct callers.
    const fin = (n: number | undefined): number | undefined => (Number.isFinite(n) ? n : undefined);
    // Capped at now, not at the last frame: a quiet lab leaves no frames, and its window must not grow back to the last change.
    let from = Math.max(Math.min(fin(q.from) ?? now - this.windowMs, now), oldest);
    // Nothing was recorded while the server was down (the ring is reloaded from disk): a window that opens in such a gap
    // starts at the next recording, not with a state from before the shutdown.
    let si = 0;
    for (let i = 0; i < this.segments.length; i++) if (this.segments[i].t0 <= from) si = i;
    if (this.endedBefore(this.segments[si], from)) {
      if (++si === this.segments.length) return null;
      from = this.segments[si].t0;
      if (from > now) return null; // only the future follows: as above
    }
    let to = Math.min(fin(q.to) ?? now, now);
    if (to < from) to = from;
    const span = to - from;
    const step = Math.max(1000, fin(q.step) ?? this.sampleMs, Math.ceil(span / MAX_OUT_FRAMES));

    // Walk every frame in time order; `at` = state after all frames with t <= clock.
    const first = JSON.parse(this.segments[si].key) as Snapshot & { t: number; prior?: LabEvent[] };
    let state: State = {
      entities: new Map(first.entities.map((e) => [e.id, e])),
      edges: first.edges,
      sources: first.sources,
      events: [...(first.prior ?? []), ...first.events].slice(-KEY_EVENTS), // `prior`: absent in older saved files
    };
    const timeline: { t: number; delta: Delta | null; key?: State; boot?: true }[] = [];
    for (let i = si; i < this.segments.length; i++) {
      const seg = this.segments[i];
      if (i > si) {
        const k = JSON.parse(seg.key) as Snapshot & { t: number };
        timeline.push({
          t: seg.t0,
          delta: null,
          boot: seg.boot,
          key: {
            entities: new Map(k.entities.map((e) => [e.id, e])),
            edges: k.edges,
            sources: k.sources,
            events: k.events,
          },
        });
      }
      for (const f of seg.frames) {
        const { boot, ...fr } = JSON.parse(f) as Frame & StoredDelta;
        timeline.push({ t: fr.t, delta: fr, boot });
      }
    }
    // Filtered here, not when recording: a line is a repeat only if this response already shows it.
    let lines = repeatFilter();
    let ti = 0;
    const advance = (clock: number, evs: LabEvent[]): void => {
      while (ti < timeline.length && timeline[ti].t <= clock) {
        const e = timeline[ti++];
        if (e.boot) lines.restart();
        if (e.key) {
          // crossing into the next segment: its keyframe replaces the chain (events inside are new ones)
          const events = lines.fresh(e.key.events);
          for (const ev of events) evs.push(ev);
          state = { ...e.key, events: state.events };
          state = foldDelta(state, { rev: 0, events });
        } else if (e.delta) {
          const events = lines.fresh(e.delta.events ?? []);
          state = foldDelta(state, { ...e.delta, events });
          for (const ev of events) evs.push(ev);
        }
      }
    };
    advance(from, []);
    const baseState = state;
    // Of the lines up to `from`, only those the base still holds are shown. (No restart among them: the walk began at
    // the last segment that starts by then.)
    lines = repeatFilter();
    lines.fresh(baseState.events);
    const frames: Frame[] = [];
    let emitted = baseState;
    for (let clock = from + step; ; clock += step) {
      const c = Math.min(clock, to);
      const evs: LabEvent[] = [];
      advance(c, evs);
      const d = diffState(emitted, state, evs);
      if (d) frames.push({ ...d, t: c });
      emitted = state;
      if (c >= to) break;
    }
    // Renumber events 1..n: ids restart at every server boot, and the replay client dedupes by id.
    let n = 0;
    const base: Snapshot = {
      rev: 0,
      boot: `history-${from}`,
      site: this.meta.site,
      ...(this.meta.tz ? { tz: this.meta.tz } : {}),
      ...(this.meta.display ? { display: this.meta.display } : {}),
      entities: [...baseState.entities.values()],
      edges: baseState.edges,
      events: baseState.events.map((e) => ({ ...e, id: ++n })),
      sources: baseState.sources,
    };
    frames.forEach((f, i) => {
      f.rev = i + 1;
      if (f.events) f.events = f.events.map((e) => ({ ...e, id: ++n }));
    });
    return { v: 1, from, to, step, now, base, frames };
  }

  /** Whether `seg` says nothing about time `t`: while recording, the next sample follows within `sampleMs`. */
  private endedBefore(seg: Segment, t: number): boolean {
    return t - seg.end > 2 * this.sampleMs; // 2: a timer may run late
  }

  /** Whether the clock moved on from the last sample (in `seg`) to `t` by more than the time that passed. */
  private clockJumped(seg: Segment, t: number): boolean {
    const passed = this.uptime() - this.lastUp;
    // Negative: the host was restarted, so how long it took is not known (nor when NaN). Then keep the ring as it is.
    return passed >= 0 && t - seg.end - passed > 2 * this.sampleMs;
  }

  /** Persist (atomic rename) / restore. Same bounded content as memory; a load drops what is out of the window. */
  save(dir: string): void {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'history.json');
    const { meta, segments, aside, lastUp } = this;
    writeFileSync(file + '.tmp', JSON.stringify({ v: 1, meta, segments, aside, lastUp }));
    renameSync(file + '.tmp', file);
  }

  load(dir: string): number {
    let data: { v?: number; meta?: History['meta']; segments?: Segment[]; aside?: Segment[]; lastUp?: unknown } | null;
    try {
      data = JSON.parse(readFileSync(join(dir, 'history.json'), 'utf8'));
    } catch {
      return 0;
    }
    if (data?.v !== 1 || !Array.isArray(data.segments)) return 0;
    const t = this.now();
    // Segments from the future stay for now: at boot the clock may not be set yet. record() decides.
    const read = (segs: Segment[]): Segment[] =>
      segs
        .filter((s) => typeof s?.t0 === 'number' && typeof s.key === 'string' && Array.isArray(s.frames))
        .map((s) => {
          const frames = s.frames.filter((f) => typeof f === 'string');
          // A file from before `end` was saved: assume a full segment, so nothing recorded is skipped.
          // (Up to now, unless anything in it is later: then the clock ran ahead, and record() must see that. Not just the
          // last frame: such a file may go on in the same segment after the clock was corrected.)
          const last = frames.reduce((m, f) => Math.max(m, frameTime(f) || 0), s.t0);
          const end = typeof s.end === 'number' ? s.end : Math.max(last, Math.min(s.t0 + SEGMENT_MS, t));
          const boot = s.boot ? { boot: true as const } : {};
          return { t0: s.t0, end, ...boot, key: s.key, frames, bytes: sizeOf(s.key, frames) };
        });
    // record() only looks at the last segment. An older file may hold future frames before that one: a later segment
    // that starts earlier shows the clock was corrected, so they can go right away.
    let next = Infinity;
    this.segments = [];
    for (const s of read(data.segments).reverse()) {
      this.segments.unshift(...(s.end > t && s.end > next ? cutAfter([s], next) : [s]));
      next = Math.min(next, s.t0);
    }
    this.aside = Array.isArray(data.aside) ? read(data.aside) : [];
    this.lastUp = typeof data.lastUp === 'number' ? data.lastUp : NaN;
    this.bytes = this.countBytes();
    if (data.meta) this.meta = data.meta;
    this.cur = null; // the next record() starts a fresh segment: no chain across a restart
    this.evict(t);
    return this.segments.length;
  }
}

/** "90m" / "6h" / "30s" / "2d"; a bare number counts `bare` ms per unit. undefined when absent or invalid. */
export function parseSpan(v: string | undefined, bare: number): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec((v ?? '').trim());
  if (!m) return undefined;
  const unit = { '': bare, s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[m[2] as '' | 's' | 'm' | 'h' | 'd'];
  const n = Number(m[1]) * unit;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** ms epoch, or "-6h" = that long before `now`. */
export function parseWhen(v: string | undefined, now: number): number | undefined {
  if (v?.startsWith('-')) {
    const span = parseSpan(v.slice(1), 1000);
    return span === undefined ? undefined : now - span;
  }
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? n : undefined;
}
