// POST /api/events: validation, token check and a global rate limit. Pure where possible so it is easy to test.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Fx, Level } from '@labsky/model';
import type { NewEvent } from './store.ts';

export const MAX_BATCH = 50;
const LEVELS: readonly Level[] = ['info', 'warn', 'crit'];
const ALLOWED = new Set(['text', 'source', 'level', 'actor', 'target', 'fx']);
const FX_VALUES: readonly Fx[] = ['deploy', 'nova'];

// C0/C1 control characters (incl. newlines and ESC) would break the one-line terminal or smuggle ANSI sequences.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const clean = (s: string) => s.replace(CONTROL, ' ').trim();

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
    if (text.length < 1 || text.length > 300) return { ok: false, error: `${at}text must be 1-300 characters` };

    let source = 'api';
    if (o.source !== undefined) {
      if (typeof o.source !== 'string') return { ok: false, error: `${at}source must be a string` };
      source = clean(o.source);
      if (source.length > 40) return { ok: false, error: `${at}source must be at most 40 characters` };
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
    for (const k of ['actor', 'target'] as const) {
      const v = o[k];
      if (v === undefined) continue;
      if (typeof v !== 'string') return { ok: false, error: `${at}${k} must be a string` };
      const id = clean(v);
      if (id.length > 200) return { ok: false, error: `${at}${k} must be at most 200 characters` };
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
