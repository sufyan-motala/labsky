// The poller's gatekeeper: whatever an adapter returns is rebuilt into well-formed Entity/Edge values before the
// store sees it. Adapters are third-party-fed (HTTP bodies), so one bad field must cost one entity, never the
// snapshot of every other source. Only known fields are copied, which also drops circular or oversized extras.
import type { Category, Edge, Entity, Fx, Kind, Level, Status, Tool } from '@labsky/model';
import type { PollResult } from './adapters/types.ts';
import type { NewEvent } from './store.ts';

export const MAX_ENTITIES = 5000;
export const MAX_EDGES = 20000;
const MAX_METRICS = 64;
const MAX_KEYS = 16;
const ID_MAX = 200;
const LABEL_MAX = 200;
const DETAIL_MAX = 1000;
const STATUSES = new Set(['ok', 'warn', 'crit', 'down', 'unknown']);
const EDGE_KINDS = new Set(['net', 'flow', 'link']);
// Mirrors packages/model Kind/Category. An unknown value from an adapter must not reach the renderer as-is.
const KINDS = new Set<string>(['core', 'host', 'stack', 'service', 'device', 'client', 'disk', 'agent', 'probe']);
const CATEGORIES = new Set<string>(['media', 'ai', 'network', 'monitor', 'storage', 'home', 'web', 'data', 'infra']);

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function cleanEntity(v: unknown): Entity | null {
  if (!isObj(v)) return null;
  const id = str(v.id, ID_MAX);
  if (!id) return null;
  const e: Entity = {
    id,
    kind: (typeof v.kind === 'string' && KINDS.has(v.kind) ? v.kind : 'service') as Kind, // unknown -> plain workload
    label: str(v.label, LABEL_MAX) || id,
    status: (typeof v.status === 'string' && STATUSES.has(v.status) ? v.status : 'unknown') as Status,
    source: str(v.source, ID_MAX) ?? '',
  };
  const parent = str(v.parent, ID_MAX);
  if (parent) e.parent = parent;
  if (Array.isArray(v.keys)) {
    const keys = v.keys.slice(0, MAX_KEYS).flatMap((k) => (typeof k === 'string' && k ? [k.slice(0, ID_MAX)] : []));
    if (keys.length) e.keys = keys;
  }
  if (v.weak === true) e.weak = true;
  // unknown category is dropped, not guessed: the server then infers one from the name
  if (typeof v.category === 'string' && CATEGORIES.has(v.category)) e.category = v.category as Category;
  const detail = str(v.detail, DETAIL_MAX);
  if (detail !== undefined) e.detail = detail;
  if (isObj(v.metrics)) {
    const m: Record<string, number> = {};
    let n = 0;
    for (const [k, x] of Object.entries(v.metrics)) {
      if (n >= MAX_METRICS) break;
      if (typeof x === 'number' && Number.isFinite(x)) (m[k] = x), n++; // NaN/Infinity would serialise as null
    }
    if (n) e.metrics = m;
  }
  return e;
}

function cleanEdge(v: unknown): Edge | null {
  if (!isObj(v)) return null;
  const id = str(v.id, ID_MAX);
  const from = str(v.from, ID_MAX);
  const to = str(v.to, ID_MAX);
  if (!id || !from || !to) return null;
  const kind = (typeof v.kind === 'string' && EDGE_KINDS.has(v.kind) ? v.kind : 'link') as Edge['kind'];
  const edge: Edge = { id, from, to, kind };
  if (typeof v.rate === 'number' && Number.isFinite(v.rate)) edge.rate = v.rate;
  return edge;
}

/** Throws (so the poller marks the source failed and keeps last-good) when the result has no entity array at all. */
export function sanitiseResult(res: unknown, onTruncate?: (what: string) => void): PollResult {
  if (!isObj(res) || !Array.isArray(res.entities)) throw new Error('adapter returned no entities array');
  if (res.entities.length > MAX_ENTITIES)
    onTruncate?.(`${res.entities.length} entities, keeping the first ${MAX_ENTITIES}`);
  const entities: Entity[] = [];
  for (const raw of res.entities.slice(0, MAX_ENTITIES)) {
    const e = cleanEntity(raw);
    if (e) entities.push(e);
  }
  // A malformed edges field is treated as "not reported" (the store then keeps the previous edges).
  if (Array.isArray(res.edges) && res.edges.length > MAX_EDGES)
    onTruncate?.(`${res.edges.length} edges, keeping the first ${MAX_EDGES}`);
  const edges = Array.isArray(res.edges)
    ? res.edges.slice(0, MAX_EDGES).flatMap((x) => {
        const e = cleanEdge(x);
        return e ? [e] : [];
      })
    : undefined;
  return edges ? { entities, edges } : { entities };
}

// ---- events ----
// Shared by POST /api/events (which rejects out-of-range input) and Store.addEvent (which clamps whatever an
// adapter, scene or the API hands it), so the one-line terminal gets the same guarantees from every producer.
export const EVENT_TEXT_MAX = 300;
export const EVENT_SOURCE_MAX = 40;
export const EVENT_REF_MAX = 200;
export const EVENT_LEVELS: readonly Level[] = ['info', 'warn', 'crit'];
export const EVENT_FX: readonly Fx[] = ['deploy', 'nova'];
export const EVENT_TOOLS: readonly Tool[] = ['read', 'write', 'shell', 'net', 'agent', 'other'];

// C0/C1 control characters (incl. newlines and ESC) would break the one-line terminal or smuggle ANSI sequences.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
export const cleanText = (s: string): string => s.replace(CONTROL, ' ').trim();

// Pre-slice so a multi-megabyte string never goes through the regex (the generous x4 leaves room for stripped
// whitespace); the cut must not split a surrogate pair, or the terminal shows a lone U+D83D.
const clip = (v: unknown, max: number): string =>
  typeof v === 'string'
    ? cleanText(v.slice(0, max * 4))
        .slice(0, max)
        .replace(/[\ud800-\udbff]$/, '')
        .trim()
    : '';

/** Clamp any event before it is stored: strip control chars, cap lengths, drop unknown level/fx and a bad ts. */
export function sanitiseEvent(e: NewEvent): NewEvent & { level: Level } {
  const o = (e && typeof e === 'object' ? e : {}) as Partial<Record<keyof NewEvent, unknown>>;
  const out: NewEvent & { level: Level } = {
    source: clip(o.source, EVENT_SOURCE_MAX) || 'unknown',
    text: clip(o.text, EVENT_TEXT_MAX),
    level: EVENT_LEVELS.includes(o.level as Level) ? (o.level as Level) : 'info',
  };
  if (typeof o.ts === 'number' && Number.isFinite(o.ts)) out.ts = o.ts;
  if (typeof o.seenTs === 'number' && Number.isFinite(o.seenTs)) out.seenTs = o.seenTs;
  if (EVENT_FX.includes(o.fx as Fx)) out.fx = o.fx as Fx;
  if (EVENT_TOOLS.includes(o.tool as Tool)) out.tool = o.tool as Tool;
  for (const k of ['actor', 'target'] as const) {
    const v = clip(o[k], EVENT_REF_MAX);
    if (v) out[k] = v;
  }
  return out;
}
