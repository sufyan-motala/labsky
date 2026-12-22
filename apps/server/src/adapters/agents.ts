// Agents: AI agents / automations that get a body in the sky, and events posted with `actor: "agent:<name>"` fire beams
// from them. Two ways in:
//   - LABSKY_AGENTS declares permanent ones (static);
//   - POST /api/agents registers short-lived ones (a subagent that exists for forty seconds, a CI job), which fade out
//     when their TTL runs out unless refreshed. Both end up in one AgentRegistry the adapter reads.
import type { Entity } from '@labsky/model';
import type { Adapter } from './types.ts';

export interface AgentSpec {
  name: string;
  parent?: string;
  label?: string;
}

// A bare "host:build" is a merge key, not an entity id; these are the documented key namespaces.
const KEY_NS = /^(host|ip|mac|svc|app|stack|disk|agent):/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const LABEL_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export const MAX_DYNAMIC_AGENTS = 32;

/** What an agent is doing right now. Drawn as `metrics.state` (0/1/2); `waiting` also turns the body amber. */
export type AgentState = 'idle' | 'working' | 'waiting';
export const STATE_CODE: Record<AgentState, number> = { idle: 0, working: 1, waiting: 2 };
/** A state that is not refreshed falls back to idle, so a crashed agent never stays "waiting" on the wall. */
export const STATE_TTL_S: Record<AgentState, number> = { idle: 0, working: 90, waiting: 900 };
const isState = (v: unknown): v is AgentState => v === 'idle' || v === 'working' || v === 'waiting';
export const DEFAULT_TTL_S = 300;

/** "host:build" -> "key:host:build"; entity ids, `key:` and `~` references pass through. */
function normaliseParent(parent: string): string {
  return parent && !parent.startsWith('~') && !parent.startsWith('key:') && KEY_NS.test(parent)
    ? `key:${parent}`
    : parent;
}

/** "jarvis@~hermes,ci@host:build" -> specs. Bad entries are skipped (with a warning), not fatal. */
export function parseAgents(spec: string): AgentSpec[] {
  const out: AgentSpec[] = [];
  const seen = new Set<string>();
  for (const raw of spec.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const at = item.indexOf('@');
    const name = (at === -1 ? item : item.slice(0, at)).trim();
    const parent = at === -1 ? '' : item.slice(at + 1).trim();
    if (!NAME.test(name)) {
      console.warn(`labsky: LABSKY_AGENTS: skipping "${item.slice(0, 60)}" (name must be letters, digits, . _ -)`);
      continue;
    }
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(parent ? { name, parent: normaliseParent(parent) } : { name });
  }
  return out;
}

interface Dynamic {
  parent?: string;
  label?: string;
  expires: number;
}

export type Upsert = { ok: true; name: string } | { ok: false; error: string };

/** The agents labsky draws: the static list plus whatever is currently registered (and not expired). */
export class AgentRegistry {
  private fixed: AgentSpec[];
  private dyn = new Map<string, Dynamic>();
  private now: () => number;
  private states = new Map<string, { state: AgentState; expires: number }>();

  constructor(fixed: AgentSpec[] = [], now: () => number = Date.now) {
    this.fixed = fixed;
    this.now = now;
  }

  /** Register or refresh a short-lived agent. A static agent of the same name is left alone. */
  upsert(input: { name?: unknown; parent?: unknown; label?: unknown; ttl?: unknown; state?: unknown }): Upsert {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!NAME.test(name)) return { ok: false, error: 'name must be 1-40 characters of letters, digits, . _ -' };
    const key = name.toLowerCase();
    if (input.state !== undefined && !isState(input.state))
      return { ok: false, error: 'state must be idle, working or waiting' };
    if (input.state !== undefined) this.setState(key, input.state as AgentState);
    if (this.fixed.some((f) => f.name.toLowerCase() === key)) return { ok: true, name }; // already permanent
    this.prune();
    const live = this.dyn.get(key); // a re-post keeps what it leaves out (a state update sends only name and state)
    let parent = live?.parent;
    if (input.parent !== undefined) {
      if (typeof input.parent !== 'string' || input.parent.length > 200)
        return { ok: false, error: 'parent must be a string of at most 200 characters' };
      parent = normaliseParent(input.parent.replace(LABEL_CONTROL, ' ').trim()) || undefined;
    }
    let label = live?.label;
    if (input.label !== undefined) {
      if (typeof input.label !== 'string') return { ok: false, error: 'label must be a string' };
      label = input.label.replace(LABEL_CONTROL, ' ').trim().slice(0, 40) || undefined;
    }
    let ttl = DEFAULT_TTL_S;
    if (input.ttl !== undefined) {
      if (typeof input.ttl !== 'number' || !Number.isFinite(input.ttl))
        return { ok: false, error: 'ttl must be a number of seconds' };
      ttl = Math.min(3600, Math.max(3, input.ttl));
    }
    if (!live && this.dyn.size >= MAX_DYNAMIC_AGENTS)
      return { ok: false, error: `at most ${MAX_DYNAMIC_AGENTS} short-lived agents at once` };
    // Going idle is not a sign of life: it must not stretch a finishing agent's short fade-out back to the default.
    const expires = live && input.state === 'idle' && input.ttl === undefined ? live.expires : this.now() + ttl * 1000;
    this.dyn.set(key, { ...(parent ? { parent } : {}), ...(label ? { label } : {}), expires });
    return { ok: true, name };
  }

  remove(name: string): boolean {
    this.states.delete(name.toLowerCase());
    return this.dyn.delete(name.toLowerCase());
  }

  private setState(key: string, state: AgentState): void {
    if (state === 'idle') this.states.delete(key);
    else this.states.set(key, { state, expires: this.now() + STATE_TTL_S[state] * 1000 });
  }

  /** The agent's current state; an expired one reads as idle. */
  stateOf(name: string): AgentState {
    const key = name.toLowerCase();
    const s = this.states.get(key);
    if (!s) return 'idle';
    if (s.expires <= this.now()) {
      this.states.delete(key);
      return 'idle';
    }
    return s.state;
  }

  private prune(): void {
    const t = this.now();
    for (const [k, v] of this.dyn) if (v.expires <= t) this.dyn.delete(k);
  }

  specs(): AgentSpec[] {
    this.prune();
    const live: AgentSpec[] = [...this.dyn].map(([k, v]) => ({
      name: k,
      ...(v.parent ? { parent: v.parent } : {}),
      ...(v.label ? { label: v.label } : {}),
    }));
    return [...this.fixed, ...live];
  }
}

function toEntity(a: AgentSpec, state: AgentState): Entity {
  const key = `agent:${a.name.toLowerCase()}`;
  const e: Entity = {
    id: key,
    kind: 'agent',
    label: a.label ?? a.name,
    status: state === 'waiting' ? 'warn' : 'ok',
    source: 'agents',
  };
  if (state !== 'idle') e.metrics = { state: STATE_CODE[state] }; // idle carries nothing: the plain body
  if (state === 'waiting') e.detail = 'waiting for approval';
  if (a.parent) e.parent = a.parent;
  e.keys = [key];
  e.category = 'ai';
  return e;
}

/** `spec` is the LABSKY_AGENTS string; pass a shared `registry` when the HTTP API needs to add agents too. */
export function agentsAdapter(spec: string | AgentRegistry): Adapter {
  const registry = typeof spec === 'string' ? new AgentRegistry(parseAgents(spec)) : spec;
  return {
    id: 'agents',
    label: 'Agents',
    intervalMs: 1000, // short-lived agents come and go within seconds; the poll is in-memory and free
    poll: () => Promise.resolve({ entities: registry.specs().map((a) => toEntity(a, registry.stateOf(a.name))) }),
  };
}
