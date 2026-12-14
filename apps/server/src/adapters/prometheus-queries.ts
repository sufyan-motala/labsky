// Prometheus custom queries: any PromQL expression becomes bodies in the sky. The built-in presets (prometheus.ts) know
// a few well-known exporters; this is the escape hatch for everything else (a UPS, a smart meter, an app's own
// /metrics). Each rule is one instant query; every series it returns becomes one entity.
// Rules come from LABSKY_PROMETHEUS_QUERIES (inline JSON) or LABSKY_PROMETHEUS_QUERIES_FILE (a JSON file). See
// docs/prometheus.md ("Custom queries"). Read-only like the rest: POST /api/v1/query only.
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
  max: number; // series cap per rule
  warnAbove?: number;
  critAbove?: number;
  warnBelow?: number;
  critBelow?: number;
}

const KINDS: readonly Kind[] = ['probe', 'service', 'device', 'host', 'stack', 'disk'];
const CATEGORIES: readonly Category[] = ['media', 'ai', 'network', 'monitor', 'storage', 'home', 'web', 'data', 'infra'];
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MAX_RULES = 20;
const MAX_SERIES = 100;
const MAX_QUERY_CHARS = 2000;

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
    else if (typeof r.query !== 'string' || !r.query.trim() || r.query.length > MAX_QUERY_CHARS) bad('query missing or too long');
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
        keys: Array.isArray(r.keys) ? r.keys.map(str).filter((k): k is string => !!k).slice(0, 4) : undefined,
        detail: str(r.detail),
        category: r.category as Category | undefined,
        weak: r.weak === true,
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
function fill(tpl: string, labels: Record<string, string>, value: string): string | undefined {
  let missing = false;
  const s = tpl.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k: string) => {
    const v = k === 'value' ? value : labels[k];
    if (!v) missing = true;
    return v ?? '';
  });
  return missing ? undefined : s;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

export function statusFor(rule: QueryRule, v: number): Status {
  if ((rule.critAbove !== undefined && v >= rule.critAbove) || (rule.critBelow !== undefined && v <= rule.critBelow)) return 'crit';
  if ((rule.warnAbove !== undefined && v >= rule.warnAbove) || (rule.warnBelow !== undefined && v <= rule.warnBelow)) return 'warn';
  return 'ok';
}

/** One rule's series -> entities. Non-numeric values are skipped; ids come from the series' own labels so they are stable. */
export function mapRule(rule: QueryRule, series: PromSeries[]): Entity[] {
  const out: Entity[] = [];
  const used = new Set<string>();
  const rows = series
    .map((s) => ({ s, v: Number(s.value?.[1]) * rule.scale }))
    .filter((r) => Number.isFinite(r.v))
    .sort((a, b) => b.v - a.v)
    .slice(0, rule.max);
  for (const { s, v } of rows) {
    const labels = s.metric ?? {};
    const text = fmtValue(v);
    const identity = Object.keys(labels)
      .filter((k) => k !== '__name__')
      .sort()
      .map((k) => labels[k])
      .join('/');
    let id = `promq:${rule.name}/${slug(identity)}`.replace(/\/$/, '');
    for (let n = 2; used.has(id); n++) id = `promq:${rule.name}/${slug(identity)}-${n}`; // two series that slug alike
    used.add(id);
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
    out.push(e);
  }
  return out;
}

/** Terminal lines when a custom entity crosses into or out of warn/crit. Quiet on the first poll. Mutates `prev`. */
export function ruleEvents(prev: Map<string, Status> | null, cur: Entity[], max = 5): NewEvent[] {
  const out: NewEvent[] = [];
  const next = new Map(cur.map((e) => [e.id, e.status] as const));
  if (prev) {
    for (const e of cur) {
      const was = prev.get(e.id) ?? 'ok';
      if (was === e.status || out.length >= max) continue;
      if (e.status === 'crit' || e.status === 'warn') out.push({ source: 'prometheus-queries', level: e.status, text: e.detail ?? e.label, target: e.id });
      else if (e.status === 'ok' && (was === 'crit' || was === 'warn')) out.push({ source: 'prometheus-queries', level: 'info', text: `${e.label} back to normal`, target: e.id });
    }
  }
  return out;
}

export function createQueriesAdapter(opts: { url: string; intervalMs: number; rules: QueryRule[] }): Adapter {
  const base = new URL(opts.url.endsWith('/') ? opts.url : `${opts.url}/`);
  const lastGood = new Map<string, Entity[]>(); // per rule: a rejected query keeps its previous bodies
  let prevStatus: Map<string, Status> | null = null;
  let emit: ((e: NewEvent) => void) | null = null;

  async function poll(signal: AbortSignal): Promise<PollResult> {
    const settled = await Promise.allSettled(opts.rules.map((r) => instantQuery(base, r.query, signal)));
    let rejected = 0;
    const entities: Entity[] = [];
    for (let i = 0; i < settled.length; i++) {
      const rule = opts.rules[i];
      const r = settled[i];
      if (r.status === 'fulfilled') lastGood.set(rule.name, mapRule(rule, r.value));
      else if (r.reason instanceof QueryError) rejected++; // this rule sits the poll out; its last bodies stay
      else throw r.reason; // unreachable / timed out: the poller keeps the last good picture
      entities.push(...(lastGood.get(rule.name) ?? []));
    }
    if (rejected === opts.rules.length) throw new Error('prometheus-queries: every query was rejected');
    for (const e of ruleEvents(prevStatus, entities)) emit?.(e);
    prevStatus = new Map(entities.map((e) => [e.id, e.status] as const));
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
