// LABSKY_AGENTS: declare AI agents / automations so they get a body in the sky, and events posted with
// `actor: "agent:<name>"` fire beams from it. Static: nothing is polled.
import type { Entity } from '@labsky/model';
import type { Adapter } from './types.ts';

export interface AgentSpec {
  name: string;
  parent?: string;
}

// A bare "host:build" is a merge key, not an entity id; these are the documented key namespaces.
const KEY_NS = /^(host|ip|mac|svc|app|stack|disk|agent):/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/** "jarvis@~hermes,ci@host:build" -> specs. Bad entries are skipped (with a warning), not fatal. */
export function parseAgents(spec: string): AgentSpec[] {
  const out: AgentSpec[] = [];
  const seen = new Set<string>();
  for (const raw of spec.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const at = item.indexOf('@');
    const name = (at === -1 ? item : item.slice(0, at)).trim();
    let parent = at === -1 ? '' : item.slice(at + 1).trim();
    if (!NAME.test(name)) {
      console.warn(`labsky: LABSKY_AGENTS: skipping "${item.slice(0, 60)}" (name must be letters, digits, . _ -)`);
      continue;
    }
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    if (parent && !parent.startsWith('~') && !parent.startsWith('key:') && KEY_NS.test(parent)) parent = `key:${parent}`;
    out.push(parent ? { name, parent } : { name });
  }
  return out;
}

export function agentsAdapter(spec: string): Adapter {
  const entities: Entity[] = parseAgents(spec).map((a) => {
    const key = `agent:${a.name.toLowerCase()}`;
    const e: Entity = { id: key, kind: 'agent', label: a.name, status: 'ok', source: 'agents' };
    if (a.parent) e.parent = a.parent;
    e.keys = [key];
    e.category = 'ai';
    return e;
  });
  return {
    id: 'agents',
    label: 'Agents',
    intervalMs: 60000, // nothing changes; the poll just re-asserts the list
    poll: () => Promise.resolve({ entities }),
  };
}
