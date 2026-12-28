// Prometheus custom queries: any PromQL expression becomes bodies in the sky. The built-in presets (prometheus.ts) know
// a few well-known exporters; this is the escape hatch for everything else (a UPS, a smart meter, an app's own
// /metrics). Each rule is one instant query; every series it returns becomes one entity.
// Rules come from LABSKY_PROMETHEUS_QUERIES (inline JSON) or LABSKY_PROMETHEUS_QUERIES_FILE (a JSON file). See
// docs/prometheus.md ("Custom queries"). Read-only like the rest: POST /api/v1/query only.
import { createHash } from 'node:crypto';
import type { Category, Entity, Kind, Status } from '@labsky/model';
import type { NewEvent } from '../store.ts';
import { QueryError, instantQuery } from './prometheus.ts';
import type { PromSeries } from './prometheus-map.ts';
import type { Adapter, PollResult } from './types.ts';

export interface QueryRule {
  name: string; // id fragment and fallback label: [a-z0-9._-]
  query: string; // PromQL; must return an instant vector
  kind: Kind; // what each series becomes (default probe)
  label: string; // template, `{lbl}` = series label, `{value}` = formatted value
  metric: string; // metrics key the value is stored under (use a well-known one: temp, power, cpu, ...)
  scale: number; // multiplied into the value (e.g. 0.01 to turn percent into a 0..1 fraction)
  unit: string; // appended to the value in the default detail
  parent?: string; // template; an entity id or a `key:`/`~` reference
  keys?: string[]; // templates; lower-cased. A key that needs a label the series lacks is dropped
  detail?: string; // template
  category?: Category;
  weak: boolean;
  bodies: boolean; // false = event-only: no bodies drawn, lines flare the `parent` body instead (keeps the sky uncluttered)
  step?: number; // print an info line each time the (scaled) value has moved this far since the last line
  eventText?: string; // template for those lines; `{prev}` and `{value}` plus series labels
  max: number; // series cap per rule
  warnAbove?: number;
  critAbove?: number;
  warnBelow?: number;
  critBelow?: number;
}

const KINDS: readonly Kind[] = ['probe', 'service', 'device', 'host', 'stack', 'disk'];
const CATEGORIES: readonly Category[] = [
  'media',
  'ai',
  'network',
  'monitor',
  'storage',
  'home',
  'web',
  'data',
  'infra',
];
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MAX_RULES = 20;
const MAX_SERIES = 100;
const MAX_QUERY_CHARS = 2000;
const MAX_LINES = 6; // terminal lines per poll

/** Validate user JSON into rules. Bad rules are skipped with a warning, never fatal (one typo must not blank the sky). */
export function parseRules(json: string, warn: (m: string) => void = console.warn): QueryRule[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    warn('labsky: prometheus queries: not valid JSON, ignoring');
    return [];
  }
  if (!Array.isArray(raw)) {
    warn('labsky: prometheus queries: expected a JSON array of rules, ignoring');
    return [];
  }
  const out: QueryRule[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name.trim().toLowerCase() : '';
    const bad = (why: string) => warn(`labsky: prometheus queries: skipping rule "${name.slice(0, 40)}" (${why})`);
    if (!NAME.test(name)) bad('name must be 1-40 chars of a-z 0-9 . _ -');
    else if (seen.has(name)) bad('duplicate name');
    else if (typeof r.query !== 'string' || !r.query.trim() || r.query.length > MAX_QUERY_CHARS)
      bad('query missing or too long');
    else if (r.kind !== undefined && !KINDS.includes(r.kind as Kind)) bad(`kind must be one of ${KINDS.join(', ')}`);
    else if (r.category !== undefined && !CATEGORIES.includes(r.category as Category)) bad('unknown category');
    else if (out.length >= MAX_RULES) bad(`at most ${MAX_RULES} rules`);
    else {
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined);
      seen.add(name);
      out.push({
        name,
        query: r.query.trim(),
        kind: (r.kind as Kind | undefined) ?? 'probe',
        label: str(r.label) ?? name,
        metric: typeof r.metric === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,23}$/.test(r.metric) ? r.metric : 'value',
        scale: num(r.scale) ?? 1,
        unit: typeof r.unit === 'string' ? r.unit.slice(0, 12) : '',
        parent: str(r.parent),
        keys: Array.isArray(r.keys)
          ? r.keys
              .map(str)
              .filter((k): k is string => !!k)
              .slice(0, 4)
          : undefined,
        detail: str(r.detail),
        category: r.category as Category | undefined,
        weak: r.weak === true,
        bodies: r.bodies !== false,
        step: num(r.step) !== undefined && (num(r.step) as number) > 0 ? num(r.step) : undefined,
        eventText: str(r.eventText),
        max: Math.min(MAX_SERIES, Math.max(1, Math.floor(num(r.max) ?? 25))),
        warnAbove: num(r.warnAbove),
        critAbove: num(r.critAbove),
        warnBelow: num(r.warnBelow),
        critBelow: num(r.critBelow),
      });
    }
  }
  return out;
}

/** 3 significant digits, no trailing zeros: 12.3456 -> "12.3", 1234 -> "1234", 0.001234 -> "0.00123". */
export function fmtValue(n: number): string {
  if (n === 0) return '0';
  const abs = Math.abs(n);
  return abs >= 1000 ? String(Math.round(n)) : String(Number(n.toPrecision(3)));
}

/** Fill `{label}` placeholders. Returns undefined if any referenced label is missing/empty (so callers can drop the field). */
function fill(tpl: string, labels: Record<string, string>, value: string, prev?: string): string | undefined {
  let missing = false;
  const s = tpl.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k: string) => {
    const v = k === 'value' ? value : k === 'prev' && prev !== undefined ? prev : labels[k];
    if (!v) missing = true;
    return v ?? '';
  });
  return missing ? undefined : s;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

export function statusFor(rule: QueryRule, v: number): Status {
  if ((rule.critAbove !== undefined && v >= rule.critAbove) || (rule.critBelow !== undefined && v <= rule.critBelow))
    return 'crit';
  if ((rule.warnAbove !== undefined && v >= rule.warnAbove) || (rule.warnBelow !== undefined && v <= rule.warnBelow))
    return 'warn';
  return 'ok';
}

const SEVERITY: Record<Status, number> = { crit: 0, warn: 1, down: 2, unknown: 2, ok: 2 };

/** One rule's series -> entities. Non-numeric values are skipped; ids come from the series' own labels so they are stable. */
/** An entity plus the labels of the series it came from (templates for event lines need them). */
export interface Mapped {
  entity: Entity;
  labels: Record<string, string>;
}

/** The id a series gets when no other series slugs alike. */
function baseId(rule: QueryRule, labels: Record<string, string>): string {
  const identity = Object.keys(labels)
    .filter((k) => k !== '__name__')
    .sort()
    .map((k) => labels[k])
    .join('/');
  return `promq:${rule.name}/${slug(identity)}`;
}

const labelsOf = (key: string): Record<string, string> => Object.fromEntries(JSON.parse(key));

/**
 * Of series (label keys) that slug alike, which new one is which vanished one relabelled (a new version or pod)? Labels
 * whose values all changed say nothing; a pair must agree on every other one, share a real label, and be the only such
 * pair. Linear, so thousands relabelled at once do not stall the poll.
 */
function relabelled(gone: string[], fresh: string[]): [was: string, is: string][] {
  const values = (keys: string[]) =>
    new Set(keys.flatMap((k) => Object.entries(labelsOf(k)).map((e) => JSON.stringify(e))));
  const before = values(gone);
  const kept = new Set([...values(fresh)].filter((e) => before.has(e)).map((e) => JSON.parse(e)[0] as string));
  const byKept = (keys: string[]) =>
    Map.groupBy(keys, (k) => JSON.stringify(Object.entries(labelsOf(k)).filter(([name]) => kept.has(name))));
  const old = byKept(gone);
  return [...byKept(fresh)].flatMap(([same, is]): [string, string][] => {
    const was = old.get(same);
    const shared = JSON.parse(same).some(([name]: [string]) => name !== '__name__');
    return shared && was?.length === 1 && is.length === 1 ? [[was[0], is[0]]] : [];
  });
}

/**
 * All of a rule's series, the ones to draw first (see `drawnOf`). `ids` remembers which series (full labels) held which
 * id last poll; pass the same map every poll. Updated in place.
 */
export function mapRuleSeries(rule: QueryRule, series: PromSeries[], ids = new Map<string, string>()): Mapped[] {
  const out: Mapped[] = [];
  const byKey = new Map(series.map((s) => [JSON.stringify(Object.entries(s.metric ?? {}).sort()), s]));
  // A series keeps its id while it exists, whoever that slugs alike comes or goes. Ids of series that just vanished stay
  // taken for this poll, so a newcomer cannot inherit their status. Newcomers go in label order: same result every start.
  // Exception: a newcomer that is a vanished series relabelled takes over its id.
  const byBase = (keys: string[]) => Map.groupBy(keys, (k) => baseId(rule, labelsOf(k)));
  const used = new Set(ids.values());
  const gone = byBase([...ids.keys()].filter((k) => !byKey.has(k)));
  const fresh = byBase([...byKey.keys()].filter((k) => !ids.has(k)).sort());
  for (const [base, keys] of fresh)
    for (const [was, is] of relabelled(gone.get(base) ?? [], keys)) ids.set(is, ids.get(was) as string);
  for (const [base, key] of [...fresh].flatMap(([b, keys]) => keys.map((k) => [b, k]))) {
    if (ids.has(key)) continue;
    let id = base.replace(/\/$/, '');
    for (let n = 0; used.has(id); n++) {
      const hash = createHash('sha256').update(n ? `${key}${n}` : key); // n > 0: another series' own label spells the hash
      id = `${base}-${hash.digest('hex').slice(0, 10)}`;
    }
    used.add(id);
    ids.set(key, id);
  }
  for (const key of ids.keys()) if (!byKey.has(key)) ids.delete(key);
  const rows = [...byKey]
    .map(([key, s]) => ({ key, s, v: Number(s.value?.[1]) * rule.scale, id: ids.get(key) as string }))
    .filter((r) => Number.isFinite(r.v))
    // Alerting series first: by value alone, the cap drops exactly the ones a `warnBelow`/`critBelow` rule watches for.
    // Ties go by labels, never by the order Prometheus answered in.
    .sort(
      (a, b) =>
        SEVERITY[statusFor(rule, a.v)] - SEVERITY[statusFor(rule, b.v)] || b.v - a.v || (a.key < b.key ? -1 : 1),
    );
  for (const { s, v, id } of rows) {
    const labels = s.metric ?? {};
    const text = fmtValue(v);
    const label = fill(rule.label, labels, text) ?? rule.name;
    const e: Entity = {
      id,
      kind: rule.kind,
      label,
      status: statusFor(rule, v),
      source: 'prometheus-queries',
      metrics: { [rule.metric]: v },
      detail: (rule.detail && fill(rule.detail, labels, text)) || `${label}: ${text}${rule.unit}`,
    };
    const parent = rule.parent ? fill(rule.parent, labels, text) : undefined;
    if (parent) e.parent = parent;
    const keys = (rule.keys ?? []).map((k) => fill(k, labels, text)?.toLowerCase()).filter((k): k is string => !!k);
    if (keys.length) e.keys = keys;
    if (rule.category) e.category = rule.category;
    if (rule.weak) e.weak = true;
    out.push({ entity: e, labels });
  }
  return out;
}

/**
 * The series a rule draws: the first `max`, back in order of value. The order matters: of entities that share a key, the
 * first one names the merged body, so it must not change because another one starts alerting.
 */
function drawnOf(rule: QueryRule, all: Mapped[]): Mapped[] {
  const value = (m: Mapped) => m.entity.metrics?.[rule.metric] ?? 0;
  return all.slice(0, rule.max).sort((a, b) => value(b) - value(a));
}

export const mapRule = (rule: QueryRule, series: PromSeries[]): Entity[] =>
  drawnOf(rule, mapRuleSeries(rule, series)).map((m) => m.entity);

/** What the adapter remembers per entity between polls, to word transitions and judge "moved far enough". */
export interface SeriesState {
  status: Status;
  emitted: number; // the value at the last line (or the baseline)
  at: number; // ms of that line
}

export const STEP_GAP_MS = 60_000; // a noisy series never prints more than one step line a minute

/**
 * Terminal lines for one rule's entities. `state` holds last poll's per-entity memory and is updated in place. The first
 * poll for a series is only a baseline, so a restart never replays the wall. Lines:
 *  - entering warn/crit prints the detail at that level; back to ok prints "<label> back to normal";
 *  - with `step`, an info line when the value has moved that far (at most one a minute per series).
 * With `bodies: false` the beam targets the rule's `parent`, because the entity itself is not drawn.
 */
export function ruleEvents(
  rule: QueryRule,
  state: Map<string, SeriesState>,
  items: Mapped[],
  now: number,
  primed: boolean,
): NewEvent[] {
  const out: NewEvent[] = [];
  for (const { entity: e, labels } of items) {
    const v = e.metrics?.[rule.metric] ?? 0;
    const prev = state.get(e.id);
    const target = rule.bodies ? e.id : e.parent;
    const ev = (level: NewEvent['level'], text: string) =>
      out.push({ source: 'prometheus-queries', level, text, ...(target ? { target } : {}) });
    if (!prev) {
      state.set(e.id, { status: e.status, emitted: v, at: now });
      if (primed && (e.status === 'warn' || e.status === 'crit')) ev(e.status, e.detail ?? e.label);
      continue;
    }
    if (prev.status !== e.status) {
      if (e.status === 'warn' || e.status === 'crit') ev(e.status, e.detail ?? e.label);
      else if (e.status === 'ok') ev('info', `${e.label} back to normal`);
      prev.status = e.status;
      prev.emitted = v;
      prev.at = now;
    } else if (rule.step !== undefined && Math.abs(v - prev.emitted) >= rule.step && now - prev.at >= STEP_GAP_MS) {
      const text = fill(
        rule.eventText ?? '{label}: {prev}{unit} → {value}{unit}',
        { ...labels, label: e.label, unit: rule.unit },
        fmtValue(v),
        fmtValue(prev.emitted),
      );
      ev('info', text ?? `${e.label}: ${fmtValue(prev.emitted)}${rule.unit} → ${fmtValue(v)}${rule.unit}`);
      prev.emitted = v;
      prev.at = now;
    }
  }
  return out;
}

export function createQueriesAdapter(opts: {
  url: string;
  intervalMs: number;
  rules: QueryRule[];
  now?: () => number;
}): Adapter {
  const base = new URL(opts.url.endsWith('/') ? opts.url : `${opts.url}/`);
  const now = opts.now ?? Date.now;
  const lastGood = new Map<string, Mapped[]>(); // per rule: a rejected query keeps its previous bodies
  const state = new Map<string, Map<string, SeriesState>>(); // per rule, per entity
  const ids = new Map(opts.rules.map((r) => [r.name, new Map<string, string>()])); // per rule, per series
  let primed = false; // the first poll is a baseline: no lines
  let emit: ((e: NewEvent) => void) | null = null;

  async function poll(signal: AbortSignal): Promise<PollResult> {
    const settled = await Promise.allSettled(opts.rules.map((r) => instantQuery(base, r.query, signal)));
    let rejected = 0;
    const entities: Entity[] = [];
    const lines: NewEvent[] = [];
    const behind: NewEvent[] = []; // lines of series the cap keeps out of the sky
    for (let i = 0; i < settled.length; i++) {
      const rule = opts.rules[i];
      const r = settled[i];
      if (r.status === 'fulfilled') {
        const all = mapRuleSeries(rule, r.value, ids.get(rule.name));
        const items = drawnOf(rule, all);
        const st = state.get(rule.name) ?? new Map<string, SeriesState>();
        state.set(rule.name, st);
        // Entering the cap is a new baseline for `step`: how far the value moved while out of sight is old news.
        const drawn = new Set(lastGood.get(rule.name)?.map((m) => m.entity.id));
        for (const { entity: e } of items) {
          const prev = st.get(e.id);
          if (prev && !drawn.has(e.id)) Object.assign(prev, { emitted: e.metrics?.[rule.metric] ?? 0, at: now() });
        }
        lastGood.set(rule.name, items);
        // The cap limits what is drawn, not what is remembered: forgetting a series the cap swapped out would report it
        // again each time it came back. Outside the cap only a change of status is news.
        const heard = all
          .slice(rule.max)
          .filter(
            (m) =>
              !primed ||
              (st.get(m.entity.id)?.status !== m.entity.status && (st.has(m.entity.id) || m.entity.status === 'ok')),
          );
        lines.push(...ruleEvents(rule, st, items, now(), primed));
        behind.push(...ruleEvents(rule, st, heard, now(), primed));
        const present = new Set(all.map((m) => m.entity.id));
        for (const id of st.keys()) if (!present.has(id)) st.delete(id); // series that vanished
      } else if (r.reason instanceof QueryError)
        rejected++; // this rule sits the poll out; its last bodies stay
      else throw r.reason; // unreachable / timed out: the poller keeps the last good picture
      if (rule.bodies) entities.push(...(lastGood.get(rule.name) ?? []).map((m) => m.entity));
    }
    if (rejected === opts.rules.length) throw new Error('prometheus-queries: every query was rejected');
    primed = true;
    // At most MAX_LINES per poll so one bad moment cannot flood the terminal. Drawn bodies go first, most severe first;
    // undrawn series only fill what is left: a crowd behind one rule's cap must not use up another rule's line.
    const rank = { crit: 0, warn: 1, info: 2 } as const;
    const bySeverity = (a: NewEvent, b: NewEvent) => rank[a.level ?? 'info'] - rank[b.level ?? 'info'];
    for (const e of [...lines.sort(bySeverity), ...behind.sort(bySeverity)].slice(0, MAX_LINES)) emit?.(e);
    return { entities };
  }

  return {
    id: 'prometheus-queries',
    label: 'Prometheus queries',
    intervalMs: opts.intervalMs,
    poll,
    start(fn) {
      emit = fn;
    },
    stop() {
      emit = null;
    },
  };
}
