// POST /api/events: validation, token check and a global rate limit. Pure where possible so it is easy to test.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Fx, Level, Tool } from '@labsky/model';
import {
  cleanText as clean,
  EVENT_FX as FX_VALUES,
  EVENT_TOOLS as TOOL_VALUES,
  EVENT_LEVELS as LEVELS,
  EVENT_REF_MAX,
  EVENT_SOURCE_MAX,
  EVENT_TEXT_MAX,
} from './sanitise.ts';
import type { NewEvent } from './store.ts';

export const MAX_BATCH = 50;
const ALLOWED = new Set(['text', 'source', 'level', 'actor', 'target', 'fx', 'tool']);

export type Validated = { ok: true; events: NewEvent[] } | { ok: false; error: string };

export function validateEvents(body: unknown): Validated {
  const list = Array.isArray(body) ? body : [body];
  if (Array.isArray(body) && (body.length === 0 || body.length > MAX_BATCH)) {
    return { ok: false, error: `send 1 to ${MAX_BATCH} events per request` };
  }
  const events: NewEvent[] = [];
  for (let i = 0; i < list.length; i++) {
    const at = Array.isArray(body) ? `[${i}] ` : '';
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item))
      return { ok: false, error: `${at}event must be an object` };
    const o = item as Record<string, unknown>;
    for (const k of Object.keys(o))
      if (!ALLOWED.has(k)) return { ok: false, error: `${at}unknown field "${k.slice(0, 40)}"` };

    if (typeof o.text !== 'string') return { ok: false, error: `${at}text is required` };
    const text = clean(o.text);
    if (text.length < 1 || text.length > EVENT_TEXT_MAX)
      return { ok: false, error: `${at}text must be 1-${EVENT_TEXT_MAX} characters` };

    let source = 'api';
    if (o.source !== undefined) {
      if (typeof o.source !== 'string') return { ok: false, error: `${at}source must be a string` };
      source = clean(o.source);
      if (source.length > EVENT_SOURCE_MAX)
        return { ok: false, error: `${at}source must be at most ${EVENT_SOURCE_MAX} characters` };
      if (!source) source = 'api';
    }

    let level: Level = 'info';
    if (o.level !== undefined) {
      if (!LEVELS.includes(o.level as Level)) return { ok: false, error: `${at}level must be info, warn or crit` };
      level = o.level as Level;
    }

    const ev: NewEvent = { source, level, text };
    if (o.fx !== undefined) {
      if (!FX_VALUES.includes(o.fx as Fx)) return { ok: false, error: `${at}fx must be ${FX_VALUES.join(' or ')}` };
      ev.fx = o.fx as Fx;
    }
    if (o.tool !== undefined) {
      if (!TOOL_VALUES.includes(o.tool as Tool))
        return { ok: false, error: `${at}tool must be ${TOOL_VALUES.join(', ')}` };
      ev.tool = o.tool as Tool;
    }
    for (const k of ['actor', 'target'] as const) {
      const v = o[k];
      if (v === undefined) continue;
      if (typeof v !== 'string') return { ok: false, error: `${at}${k} must be a string` };
      const id = clean(v);
      if (id.length > EVENT_REF_MAX)
        return { ok: false, error: `${at}${k} must be at most ${EVENT_REF_MAX} characters` };
      if (id) ev[k] = id;
    }
    events.push(ev);
  }
  return { ok: true, events };
}

/** Constant-time token check. Hashing first makes both sides the same length, so length does not leak either. */
export function tokenMatches(header: string | undefined, token: string): boolean {
  if (!token || !header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

/** One global bucket: the terminal is a shared screen, so the cap is about what a human can read, not per client. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  private rate: number;
  private burst: number;
  private now: () => number;

  constructor(ratePerSec = 20, burst = 50, now: () => number = Date.now) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.now = now;
    this.last = now();
  }

  take(n = 1): boolean {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.rate);
    this.last = t;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

/** One TokenBucket per key. Holds at most `max` keys; the least recently used one is forgotten first. */
export class KeyedBuckets {
  private buckets = new Map<string, TokenBucket>();
  private rate: number;
  private burst: number;
  private max: number;
  private now: () => number;

  constructor(ratePerSec: number, burst: number, max: number, now: () => number = Date.now) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.max = max;
    this.now = now;
  }

  get size(): number {
    return this.buckets.size;
  }

  take(key: string): boolean {
    const b = this.buckets.get(key) ?? new TokenBucket(this.rate, this.burst, this.now);
    this.buckets.delete(key); // re-insert: a Map iterates in insertion order, so the first key is the stalest
    this.buckets.set(key, b);
    if (this.buckets.size > this.max) this.buckets.delete(this.buckets.keys().next().value!);
    return b.take();
  }
}
