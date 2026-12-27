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
  /**
   * Id of the entity this one orbits, or a reference resolved by the server's stitcher:
   * `key:<key>` (an entity carrying that key) or `~<text>` (first entity whose label contains text, case-insensitive).
   */
  parent?: string;
  /**
   * Merge keys. Entities from different adapters sharing any key become ONE entity on screen (the stitcher).
   * Conventions: `host:<short hostname>`, `ip:<addr>`, `mac:<aa:bb:..>`, `svc:<container name>`, `app:<app name>`, `core`.
   */
  keys?: string[];
  /** true = this entity's metrics only fill gaps when merged (e.g. Docker's host cpu is a sum of containers). */
  weak?: boolean;
  category?: Category;
  /**
   * Well-known keys: cpu, mem, gpu, gpuMem, disk, blocked (0..1 fractions), memBytes, memTotal, size, used (bytes),
   * rx, tx, dl (bytes/s), temp (°C), power (W), load, qps (per second), latency (s), streams, clients, queue (counts),
   * up (0/1), uptime (s). Adapters may add others; the renderer ignores what it does not know.
   */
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

/**
 * A visual flourish for an event. `deploy`: a golden comet flies from the actor to the target and lands with a double
 * ring (a stack deployed, a container recreated). `nova`: a supernova on the target (something critical happened).
 * A crit event with a target gets a nova by default; `fx` lets a source ask for either explicitly.
 */
export type Fx = 'deploy' | 'nova';
/** What KIND of tool call an agent event is (never what it did): drives pulse colour and run constellations. */
export type Tool = 'read' | 'write' | 'shell' | 'net' | 'agent' | 'other';

/** A moment worth showing: a line in the terminal, plus a beam/flare when it has a target. */
export interface LabEvent {
  id: number;
  ts: number; // ms epoch
  /** When it was observed, if later than `ts` (a finished run keeps its start as `ts`). Decides which line is newest. */
  seenTs?: number;
  source: string;
  level: Level;
  text: string;
  actor?: string; // entity id that did it (beam starts here). Inputs may use refs (key:/~); the server resolves them.
  target?: string; // entity id it happened to (beam ends / flare here). Same ref rules.
  fx?: Fx;
  tool?: Tool; // class of tool call, for agent events only
}

export interface SourceStatus {
  id: string;
  label: string;
  ok: boolean;
  error?: string;
  lastOk?: number;
}

export interface Display {
  /** Frame-rate cap (>= 10). Snaps down to the screen's refresh rate divided by a whole number (60 Hz: 30, 20, 15). */
  fps?: number;
  /** Pin one render tier '0'..'4', or 'auto' for the capability guess plus runtime governor. */
  q?: string;
  /** Highest tier the auto governor may climb to, '0'..'4'. */
  qmax?: string;
  /** Frame-rate overlay on every screen: 'fps' (just the number) or 'verbose' (frame times, hitches, tier, GPU). */
  debug?: 'fps' | 'verbose';
  /** `false` turns the short "systems online" intro off on every screen (LABSKY_BOOT=0); `?boot=` on the page wins. */
  boot?: false;
}

export interface Snapshot {
  rev: number;
  /** Random id of the server process: a change means a restart, so `rev` and event ids started over. */
  boot?: string;
  site: string;
  /** IANA time zone the server runs in (from TZ); the page shows times in it, not the browser's. */
  tz?: string;
  /** Render defaults for every screen this server feeds (LABSKY_FPS etc.); URL parameters on the page win over them. */
  display?: Display;
  entities: Entity[];
  edges: Edge[];
  events: LabEvent[];
  sources: SourceStatus[];
}

/**
 * Field-level change to an entity the client already holds. Present fields replace; `unset` names optional
 * top-level fields to delete; `metrics` holds only added/changed metric values and `dropMetrics` removed ones.
 */
export interface EntityPatch {
  id: string;
  kind?: Kind;
  label?: string;
  status?: Status;
  source?: string;
  parent?: string;
  keys?: string[];
  weak?: boolean;
  category?: Category;
  detail?: string;
  metrics?: Record<string, number>;
  dropMetrics?: string[];
  unset?: string[];
}

/**
 * Sent over SSE after the first snapshot. `upsert` = whole entities the client has not seen (new ones);
 * `patch` = changes to entities it has. `edges`/`sources` replace the whole list when present.
 */
export interface Delta {
  rev: number;
  upsert?: Entity[];
  patch?: EntityPatch[];
  remove?: string[];
  edges?: Edge[];
  events?: LabEvent[];
  sources?: SourceStatus[];
}
