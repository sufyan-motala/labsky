// Home Assistant: pure mapping (GET /api/states -> entities) and the transition tracker that makes terminal lines.
// Designed for any HA, from 5 entities to 5000: nothing assumes an integration, the summary body is useful with an
// empty allowlist, and names (friendly_name, people, text states) only leave this file when `showNames` is on.
import { createHash } from 'node:crypto';
import type { Entity } from '@labsky/model';
import type { NewEvent } from '../store.ts';

export interface HaState {
  entity_id: string;
  state: string;
  attributes?: Record<string, unknown>;
}

export interface HaOpts {
  /** comma list of entity ids or `domain.*` globs */
  entities: string;
  showNames: boolean;
}

export const SUMMARY_ID = 'homeassistant:app';
export const SUMMARY_REF = 'key:app:homeassistant';
export const MAX_ALLOWED = 30;
export const COOLDOWN_MS = 60_000;

/** Domains that change constantly or describe plumbing, not the home: never counted, never evented. */
const NOISY = new Set([
  'sun',
  'weather',
  'update',
  'zone',
  'tts',
  'stt',
  'conversation',
  'event',
  'button',
  'input_button',
  'ai_task',
  'todo',
  'calendar',
  'persistent_notification',
  'notify',
  'number',
  'select',
  'text',
  'time',
  'date',
  'datetime',
]);
/** Entities whose changes are plumbing, never worth a line. Everything else is activity. */
const EVENT_SKIP = new Set([
  'tts',
  'stt',
  'conversation',
  'ai_task',
  'time',
  'date',
  'datetime',
  'persistent_notification',
]);
/** Numeric sensors only speak on a real move (10%, at least 1 unit... or 0.5 for small values) and at most every 5 min. */
export const NUMERIC_COOLDOWN_MS = 5 * 60_000;
export const MAX_LINES_PER_POLL = 8;
/** How long an entity that is no longer listed is remembered: longer than a restart, so its return is not "new". */
export const FORGET_MS = 60 * 60_000;
const CONTACT_CLASSES = new Set(['door', 'window', 'opening', 'garage_door']);

export const domainOf = (id: string): string => id.slice(0, id.indexOf('.'));
const cls = (s: HaState): string => String(s.attributes?.device_class ?? '');
const isNoisy = (s: HaState): boolean => NOISY.has(domainOf(s.entity_id));
const isGone = (s: HaState): boolean => s.state === 'unavailable';
const isContact = (s: HaState): boolean => domainOf(s.entity_id) === 'binary_sensor' && CONTACT_CLASSES.has(cls(s));
/** Presence states are zone names ("Work", "School"): with names off they collapse to home/away. */
const PRESENCE = new Set(['person', 'device_tracker']);
/** Free-text domains: a geocoded location or address sensor is just a string state; user-defined select options can be names too. */
const TEXTY = new Set(['sensor', 'text', 'input_text', 'select', 'input_select']);
/** not_home stays hidden for presence: it collapses to 'away' like any zone name. */
const STRUCTURAL = ['home', 'on', 'off', 'unavailable', 'unknown'];
const isNum = (v: string): boolean => v.trim() !== '' && Number.isFinite(Number(v));
/** Text sensors the user has already tied to a fixed vocabulary (enum) or a timestamp cannot carry a place name. */
const SAFE_TEXT_CLASSES = new Set(['enum', 'timestamp', 'date']);
const isMeasurement = (s: HaState): boolean =>
  cls(s) !== '' ||
  (typeof s.attributes?.unit_of_measurement === 'string' && s.attributes.unit_of_measurement !== '') ||
  typeof s.attributes?.state_class === 'string';
/** Sensors whose numeric state locates the home (coordinates, postcode, phone) even with a unit attached. */
const LOCATIONISH = /(^|[._])(latitude|longitude|lat|lon|lng|zip|zipcode|postal|postcode|phone|address)($|[._])/i;
/** True when this state would reveal a name (zone, place, address) and must be hidden unless showNames is on. */
const redacted = (s: HaState, state: string, showNames: boolean): boolean => {
  if (showNames || STRUCTURAL.includes(state)) return false;
  const d = domainOf(s.entity_id);
  if (PRESENCE.has(d)) return true;
  if (!TEXTY.has(d) || SAFE_TEXT_CLASSES.has(cls(s))) return false;
  if (!isNum(state)) return true;
  // A number is only a measurement when HA says so (device_class, unit or state_class); a bare numeric string is a zip code,
  // a coordinate, a phone number. Entity ids that name such things are hidden even when they claim a unit (lat/lon degrees).
  // a declared device_class (battery, power, ...) is a real measurement whatever the id says ("pixel_phone_battery")
  return !isMeasurement(s) || (cls(s) === '' && LOCATIONISH.test(s.entity_id));
};
const redact = (s: HaState, state: string, showNames: boolean): string =>
  !redacted(s, state, showNames) ? state : PRESENCE.has(domainOf(s.entity_id)) ? 'away' : 'text';
const num = (v: string): number | undefined => {
  if (v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * Valid states only: HA can answer with some junk while starting. An answer that is no list of states at all (a proxy's
 * or another app's JSON) throws: read as "0 entities" it would look healthy, and failing keeps the last good picture.
 */
export function cleanStates(raw: unknown): HaState[] {
  if (!Array.isArray(raw)) throw new Error('homeassistant: unexpected response shape');
  const states = raw.filter(
    (s): s is HaState =>
      !!s && typeof s.entity_id === 'string' && s.entity_id.includes('.') && typeof s.state === 'string',
  );
  if (raw.length && !states.length) throw new Error('homeassistant: unexpected response shape');
  return states;
}

export function parseAllowlist(list: string): { ids: Set<string>; domains: Set<string> } {
  const ids = new Set<string>();
  const domains = new Set<string>();
  for (const raw of list.split(',')) {
    const t = raw.trim().toLowerCase();
    if (!t.includes('.')) continue;
    if (t.endsWith('.*')) domains.add(t.slice(0, -2));
    else ids.add(t);
  }
  return { ids, domains };
}

function allowed(states: HaState[], list: string): HaState[] {
  const { ids, domains } = parseAllowlist(list);
  if (!ids.size && !domains.size) return [];
  return states
    .filter((s) => ids.has(s.entity_id) || domains.has(domainOf(s.entity_id)))
    .sort((a, b) => a.entity_id.localeCompare(b.entity_id))
    .slice(0, MAX_ALLOWED);
}

/** Generic label that says what it is without saying whose it is: "door sensor", "light 3". */
function genericLabel(s: HaState, n: number): string {
  const d = domainOf(s.entity_id);
  if (d === 'binary_sensor' && cls(s)) return `${cls(s).replace(/_/g, ' ')} sensor`;
  if (d === 'sensor' && cls(s)) return `${cls(s).replace(/_/g, ' ')} sensor ${n}`;
  return `${d.replace(/_/g, ' ')} ${n}`;
}

const label = (s: HaState, n: number, showNames: boolean): string =>
  showNames ? String(s.attributes?.friendly_name ?? s.entity_id) : genericLabel(s, n);

/** Ids that never contain the entity's name unless names are enabled elsewhere: a short hash keeps them stable. */
export const bodyId = (entityId: string): string =>
  `homeassistant:e/${createHash('sha1').update(entityId).digest('hex').slice(0, 10)}`;

function mapAllowed(s: HaState, n: number, showNames: boolean): Entity {
  const d = domainOf(s.entity_id);
  const unit =
    typeof s.attributes?.unit_of_measurement === 'string' ? (s.attributes.unit_of_measurement as string) : '';
  const v = isGone(s) || redacted(s, s.state, showNames) ? undefined : num(s.state);
  const metrics: Record<string, number> = {};
  if (v !== undefined) {
    metrics.value = v;
    if (cls(s) === 'power' && unit === 'W') metrics.power = v;
    if (cls(s) === 'temperature' && unit === '°C') metrics.temp = v;
  }
  return {
    id: bodyId(s.entity_id),
    kind: d === 'sensor' || d === 'binary_sensor' ? 'probe' : 'service',
    label: label(s, n, showNames),
    status: isGone(s) ? 'down' : s.state === 'unknown' ? 'unknown' : 'ok',
    source: 'homeassistant',
    category: 'home',
    parent: SUMMARY_REF,
    detail: isGone(s)
      ? 'unavailable'
      : // a redacted text state has no meaningful unit; keep the detail from implying a measurement
        `${redact(s, s.state, showNames)}${unit && !redacted(s, s.state, showNames) ? ` ${unit}` : ''}`.slice(0, 60),
    ...(Object.keys(metrics).length ? { metrics } : {}),
  };
}

/** Pure: states -> the summary body plus allowlisted bodies. */
export function mapHa(all: HaState[], opts: HaOpts): Entity[] {
  const states = all.filter((s) => !isNoisy(s));
  const total = states.length;
  const unavailable = states.filter(isGone).length;
  const people = states.filter((s) => domainOf(s.entity_id) === 'person');
  const lights = states.filter((s) => domainOf(s.entity_id) === 'light' && !isGone(s));
  const contacts = states.filter((s) => isContact(s) && !isGone(s));
  const autos = states.filter((s) => domainOf(s.entity_id) === 'automation');
  let watts = 0;
  let wattSensors = 0;
  for (const s of states) {
    if (domainOf(s.entity_id) !== 'sensor' || cls(s) !== 'power' || isGone(s)) continue;
    const v = num(s.state);
    if (v === undefined) continue;
    const u = s.attributes?.unit_of_measurement;
    watts += u === 'kW' ? v * 1000 : u === 'mW' ? v / 1000 : v;
    wattSensors++;
  }

  const metrics: Record<string, number> = { entities: total, unavailable };
  if (people.length) {
    metrics.peopleHome = people.filter((s) => s.state === 'home').length;
    metrics.peopleTotal = people.length;
  }
  if (lights.length) metrics.lightsOn = lights.filter((s) => s.state === 'on').length;
  if (contacts.length) metrics.openContacts = contacts.filter((s) => s.state === 'on').length;
  if (wattSensors && Number.isFinite(watts)) metrics.power = Math.round(watts);
  if (autos.length) metrics.automations = autos.filter((s) => s.state === 'on').length;

  const sick = unavailable >= 5 && unavailable / Math.max(total, 1) > 0.25;
  const bits = [`${total} entities`];
  if (people.length) bits.push(`${metrics.peopleHome}/${people.length} home`);
  if (metrics.lightsOn !== undefined) bits.push(`${metrics.lightsOn} lights on`);
  if (metrics.openContacts) bits.push(`${metrics.openContacts} open`);
  const detail = sick ? `${unavailable} of ${total} entities unavailable` : bits.join(' · ');

  const summary: Entity = {
    id: SUMMARY_ID,
    kind: 'service',
    label: 'Home Assistant',
    status: sick ? 'warn' : 'ok',
    source: 'homeassistant',
    category: 'home',
    keys: ['app:homeassistant', 'svc:homeassistant'],
    weak: true,
    metrics,
    detail,
  };

  const perDomain = new Map<string, number>();
  const bodies = allowed(all, opts.entities).map((s) => {
    const n = (perDomain.get(domainOf(s.entity_id)) ?? 0) + 1;
    perDomain.set(domainOf(s.entity_id), n);
    return mapAllowed(s, n, opts.showNames);
  });
  return [summary, ...bodies];
}

interface Seen {
  state: string;
  /** '' = has never run; undefined = not known (only ever seen unavailable) */
  triggered: string | undefined;
  /** when it was last listed */
  at: number;
}

/**
 * Compares polls and returns terminal lines. State lives here, not in the store: first poll is silent, per-entity
 * cooldown stops a flapping sensor from flooding, and bulk changes (HA restarting, a new integration) become one line.
 */
export class HaTracker {
  private prev: Map<string, Seen> | undefined;
  private last = new Map<string, number>();

  private ready(key: string, now: number): boolean {
    const t = this.last.get(key);
    if (t !== undefined && now - t < COOLDOWN_MS) return false;
    this.last.set(key, now);
    return true;
  }

  private lastNumeric = new Map<string, number>();

  /** One line for any entity whose state changed, or undefined when it is not worth saying. */
  private generic(
    s: HaState,
    from: string,
    to: string,
    who: string,
    now: number,
    showNames: boolean,
  ): { level: 'info' | 'warn'; text: string } | undefined {
    from = redact(s, from, showNames);
    to = redact(s, to, showNames);
    // two different hidden strings look identical once redacted: "text → text" is noise, not activity
    if (from === to) return undefined;
    const bad = (v: string) => v === 'unavailable' || v === 'unknown';
    if (bad(to)) return bad(from) ? undefined : { level: 'warn', text: `${who} went ${to}` };
    if (bad(from)) return { level: 'info', text: `${who} is back (${to})` };
    const a = num(from);
    const b = num(to);
    if (a !== undefined && b !== undefined) {
      const t = this.lastNumeric.get(s.entity_id);
      if (t !== undefined && now - t < NUMERIC_COOLDOWN_MS) return undefined;
      if (Math.abs(b - a) < Math.max(0.1 * Math.abs(a), Math.abs(a) < 10 ? 0.5 : 1)) return undefined;
      this.lastNumeric.set(s.entity_id, now);
      const unit = String(s.attributes?.unit_of_measurement ?? '');
      return { level: 'info', text: `${who}: ${from} → ${to}${unit ? ` ${unit}` : ''}` };
    }
    if (to === 'on') return { level: 'info', text: `${who} turned on` };
    if (to === 'off') return { level: 'info', text: `${who} turned off` };
    return { level: 'info', text: `${who}: ${from} → ${to}` };
  }

  update(all: HaState[], opts: HaOpts, now = Date.now()): NewEvent[] {
    const usable = (v: string) => v !== 'unavailable' && v !== 'unknown';
    const prev = this.prev;
    const cur = new Map<string, Seen>();
    const states = new Map<string, HaState>();
    for (const s of all) {
      if (EVENT_SKIP.has(domainOf(s.entity_id))) continue;
      // An unavailable automation carries no last_triggered: keep the time from before the outage, so that the same time
      // coming back is not a run and a newer one is.
      const at = String(s.attributes?.last_triggered ?? '');
      const triggered = at || usable(s.state) ? at : prev?.get(s.entity_id)?.triggered;
      cur.set(s.entity_id, { state: s.state, triggered, at: now });
      states.set(s.entity_id, s);
    }
    // While Home Assistant starts it lists few or no entities: remember the missing ones as they were.
    this.prev = new Map(cur);
    for (const [id, old] of prev ?? []) if (!cur.has(id) && now - old.at < FORGET_MS) this.prev.set(id, old);
    if (!prev) return [];

    const out: NewEvent[] = [];
    const push = (key: string, level: 'info' | 'warn', text: string) => {
      if (this.ready(key, now)) out.push({ source: 'homeassistant', level, text, target: SUMMARY_REF });
    };
    const name = (s: HaState, fallback: string) =>
      opts.showNames ? String(s.attributes?.friendly_name ?? s.entity_id) : fallback;

    const lines: { level: 'info' | 'warn'; text: string }[] = [];
    let added = 0;
    let newlyGone = 0;
    const autosBack: string[] = [];
    for (const [id, now_] of cur) {
      const s = states.get(id) as HaState;
      const old = prev.get(id);
      if (!old) {
        added++;
        continue;
      }
      if (now_.state === 'unavailable' && old.state !== 'unavailable') newlyGone++;
      const d = domainOf(id);
      if (d === 'person' && usable(old.state) && usable(now_.state)) {
        const was = old.state === 'home';
        const is = now_.state === 'home';
        if (was !== is) push(id, 'info', is ? `${name(s, 'someone')} arrived home` : `${name(s, 'someone')} left home`);
      } else if (isContact(s) && usable(old.state) && usable(now_.state) && old.state !== now_.state) {
        const what = name(s, `${cls(s).replace(/_/g, ' ')}`);
        push(id, 'info', `${what} ${now_.state === 'on' ? 'opened' : 'closed'}`);
      } else if (
        d === 'automation' &&
        now_.triggered &&
        old.triggered !== undefined &&
        now_.triggered > old.triggered
      ) {
        // (newer, not just different: after a crash HA can restore an older time than the one we saw)
        push(id, 'info', opts.showNames ? `automation ${name(s, '')} triggered` : 'an automation triggered');
      } else if (d === 'automation' && !usable(old.state) && usable(now_.state)) {
        autosBack.push(name(s, ''));
      } else if (old.state !== now_.state) {
        const line = this.generic(s, old.state, now_.state, name(s, `a ${d.replace(/_/g, ' ')}`), now, opts.showNames);
        if (line) lines.push(line);
      }
    }
    // Everything else that changed: not suppressed by the per-entity cooldown (a light flicked on then off must show
    // both), but capped per poll so a scene change or an HA restart cannot flood the log.
    // A bulk outage (HA restarting, an integration dropping) is one digest line below, not one line per entity.
    if (newlyGone >= 3)
      for (let i = lines.length - 1; i >= 0; i--) if (lines[i].text.endsWith('went unavailable')) lines.splice(i, 1);
    for (const l of lines.slice(0, MAX_LINES_PER_POLL))
      out.push({ source: 'homeassistant', level: l.level, text: l.text, target: SUMMARY_REF });
    if (lines.length > MAX_LINES_PER_POLL)
      push('digest:more', 'info', `${lines.length - MAX_LINES_PER_POLL} more changes in the house`);

    // Bulk lines: one per kind, named only for a handful and only when names are on.
    if (added > 0) {
      const names = [...cur.keys()].filter((id) => !prev.has(id));
      const shown =
        opts.showNames && added <= 3 ? `: ${names.map((id) => name(states.get(id) as HaState, id)).join(', ')}` : '';
      push('digest:new', 'info', `${added} new ${added === 1 ? 'entity' : 'entities'} appeared${shown}`);
    }
    // Every automation returns at once after a restart: outside the cap above, or they would hide real activity.
    // No cooldown: it is one line per poll already, and stragglers returning in a later poll must not be lost.
    if (autosBack.length) {
      const shown = opts.showNames && autosBack.length <= 3 ? `: ${autosBack.join(', ')}` : '';
      const text = `${autosBack.length} automation${autosBack.length === 1 ? ' is' : 's are'} back${shown}`;
      out.push({ source: 'homeassistant', level: 'info', text, target: SUMMARY_REF });
    }
    if (newlyGone >= 3) push('digest:gone', 'warn', `${newlyGone} entities went unavailable`);
    return out;
  }
}
