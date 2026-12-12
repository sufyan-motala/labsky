// The labsky data contract. Adapters produce these shapes; the web client renders them by `kind`.
// Types only: the server imports them with `import type`, so nothing here runs.

/** What an entity is. The renderer picks a body for each kind; unknown kinds fall back to a small planet. */
export type Kind =
  | 'core' // the network edge / gateway: the sun at the centre
  | 'host' // a machine (bare metal, hypervisor node, NAS): a galaxy
  | 'stack' // a group of workloads (compose project, VM): a planet
  | 'service' // one workload (container, LXC, app): a moon
  | 'device' // network gear (switch, AP): a satellite of the core
  | 'client' // a network client: part of a swarm
  | 'disk' // a drive: the asteroid belt of its host
  | 'agent' // an AI agent or automation: a bright body that fires beams at what it touches
  | 'probe'; // an external check (uptime monitor target)

export type Status = 'ok' | 'warn' | 'crit' | 'down' | 'unknown';

/** Colour family. Adapters set it when they know; the server guesses from names otherwise. */
export type Category = 'media' | 'ai' | 'network' | 'monitor' | 'storage' | 'home' | 'web' | 'data' | 'infra';

export interface Entity {
  id: string; // globally unique, stable across polls (prefix with the adapter id)
  kind: Kind;
  label: string;
  status: Status;
  source: string; // adapter id
  parent?: string; // id of the entity this one orbits
  category?: Category;
  /** Well-known keys: cpu, mem (0..1 fractions), memBytes, rx, tx (bytes/s), temp (°C), load, size (bytes). */
  metrics?: Record<string, number>;
  detail?: string; // one short line shown when the camera spotlights this entity
}

export interface Edge {
  id: string;
  from: string;
  to: string;
  kind: 'net' | 'flow' | 'link';
  rate?: number; // bytes/s; drives particle density along the edge
}

export type Level = 'info' | 'warn' | 'crit';

/** A moment worth showing: a line in the terminal, plus a beam/flare when it has a target. */
export interface LabEvent {
  id: number;
  ts: number; // ms epoch
  source: string;
  level: Level;
  text: string;
  actor?: string; // entity id that did it (beam starts here)
  target?: string; // entity id it happened to (beam ends / flare here)
}

export interface SourceStatus {
  id: string;
  label: string;
  ok: boolean;
  error?: string;
  lastOk?: number;
}

export interface Snapshot {
  rev: number;
  site: string;
  entities: Entity[];
  edges: Edge[];
  events: LabEvent[];
  sources: SourceStatus[];
}

/** Sent over SSE after the first snapshot. `edges`/`sources` replace the whole list when present. */
export interface Delta {
  rev: number;
  upsert?: Entity[];
  remove?: string[];
  edges?: Edge[];
  events?: LabEvent[];
  sources?: SourceStatus[];
}
