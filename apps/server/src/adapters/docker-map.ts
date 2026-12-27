// Pure Docker Engine JSON -> labsky shapes. Kept free of I/O so it can be tested from fixtures.
import type { Category, Entity, Level, Status } from '@labsky/model';
import type { NewEvent } from '../store.ts';
import { guessCategory } from './category.ts';
import { hostKey } from './keys.ts';
import { newestOf } from './digest.ts';

export { hostKey };

export interface DockerInfo {
  Name: string;
  NCPU?: number;
  MemTotal?: number;
  OperatingSystem?: string;
  ServerVersion?: string;
  Containers?: number;
  ContainersRunning?: number;
}

export interface DockerContainer {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string; // created | running | paused | restarting | removing | exited | dead
  Status?: string; // "Up 3 hours (healthy)", "Exited (0) 2 days ago", ...
  Labels?: Record<string, string> | null;
}

export interface DockerStats {
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
  memory_stats?: { usage?: number; limit?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
}

/** Counters from the previous one-shot sample (one-shot stats carry no precpu, so we diff across polls). */
export interface StatSample {
  cpu: number;
  sys: number;
  rx: number;
  tx: number;
  t: number; // ms
}

export interface DockerEvent {
  Type?: string;
  Action?: string;
  Actor?: { ID?: string; Attributes?: Record<string, string> };
  time?: number;
  timeNano?: number;
}

const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';

export const hostId = (name: string) => `docker:${name}`;
export const stackId = (host: string, project: string) => `docker:${host}/stack/${project}`;
export const containerId = (host: string, name: string) => `docker:${host}/${name}`;

// Images whose repository name is not what people call the app. Only official images with an unhelpful name.
const APP_ALIAS: Record<string, string> = { 'pms-docker': 'plex' };

/** Image reference -> app name: no registry, no path, no tag/digest ("lscr.io/linuxserver/sonarr:latest" -> "sonarr"). */
export function imageApp(image: string | undefined): string | undefined {
  if (!image || /^sha256:/.test(image)) return undefined; // an image id, not a name
  const last = image.split('@')[0].split('/').pop() ?? '';
  const name = last.split(':')[0].toLowerCase();
  return name ? (APP_ALIAS[name] ?? name) : undefined;
}

export function containerName(c: DockerContainer): string {
  return (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, '');
}

export function containerStatus(state: string | undefined, status: string | undefined): Status {
  const s = (status ?? '').toLowerCase();
  switch (state) {
    case 'running':
      if (s.includes('(unhealthy)')) return 'crit';
      if (s.includes('(health: starting)')) return 'warn';
      return 'ok';
    case 'restarting':
    case 'paused':
      return 'warn';
    case 'exited':
    case 'dead':
    case 'created':
    case 'removing':
      return 'down';
    default:
      return 'unknown';
  }
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Turn one one-shot stats sample into metrics, diffing against the previous sample for rates.
 * cpu is a fraction of the whole host (delta container cpu / delta system cpu, both summed over all cores).
 */
export function statsToMetrics(
  raw: DockerStats,
  prev: StatSample | undefined,
  now: number,
): { metrics: Record<string, number>; sample: StatSample } {
  const cpu = raw.cpu_stats?.cpu_usage?.total_usage ?? 0;
  const sys = raw.cpu_stats?.system_cpu_usage ?? 0;
  let rx = 0;
  let tx = 0;
  for (const n of Object.values(raw.networks ?? {})) {
    rx += n.rx_bytes ?? 0;
    tx += n.tx_bytes ?? 0;
  }
  const metrics: Record<string, number> = {};
  const mem = raw.memory_stats;
  if (mem?.usage !== undefined) {
    // Same as `docker stats`: page cache that can be reclaimed does not count (cgroup v2 / v1 key names).
    const cache = mem.stats?.inactive_file ?? mem.stats?.total_inactive_file ?? 0;
    const used = Math.max(0, mem.usage - (cache < mem.usage ? cache : 0));
    metrics.memBytes = Math.round(used);
    if (mem.limit) metrics.mem = round3(Math.min(1, used / mem.limit));
  }
  if (prev) {
    const dSys = sys - prev.sys;
    const dCpu = cpu - prev.cpu;
    if (dSys > 0 && dCpu >= 0) metrics.cpu = round3(Math.min(1, dCpu / dSys));
    const dt = (now - prev.t) / 1000;
    if (dt > 0) {
      metrics.rx = Math.max(0, Math.round((rx - prev.rx) / dt));
      metrics.tx = Math.max(0, Math.round((tx - prev.tx) / dt));
    }
  }
  return { metrics, sample: { cpu, sys, rx, tx, t: now } };
}

const SUMMED = ['cpu', 'memBytes', 'rx', 'tx'] as const;

/**
 * Totals for a stack or host. `mem` is the share of the host's memory: a container's own `mem` is a share of its own
 * limit, and adding those up would call a small stack with tight limits full.
 */
function sumMetrics(list: (Record<string, number> | undefined)[], memTotal: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of list) {
    if (!m) continue;
    for (const k of SUMMED) if (m[k] !== undefined) out[k] = (out[k] ?? 0) + m[k];
  }
  if (out.cpu !== undefined) out.cpu = round3(Math.min(1, out.cpu));
  if (memTotal && out.memBytes !== undefined) out.mem = round3(Math.min(1, out.memBytes / memTotal));
  return out;
}

const worse = (a: Status, b: Status): Status => {
  const rank: Record<Status, number> = { ok: 0, unknown: 1, down: 2, warn: 3, crit: 4 };
  return rank[b] > rank[a] ? b : a;
};

function majority(cats: Category[]): Category {
  const n = new Map<Category, number>();
  for (const c of cats) if (c !== 'infra') n.set(c, (n.get(c) ?? 0) + 1);
  let best: Category = 'infra';
  let bestN = 0;
  for (const [c, k] of n) if (k > bestN) [best, bestN] = [c, k];
  return best;
}

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(b >= 10 * 1024 ** 3 ? 0 : 1)} GB`;

/**
 * One Docker host -> host entity, a stack per compose project, a service per container.
 * Ids use container *names* (not ids) so a recreated container keeps its place in the sky.
 */
export function mapDocker(
  info: DockerInfo,
  containers: DockerContainer[],
  metrics: Map<string, Record<string, number>>,
): Entity[] {
  const host = info.Name || 'docker';
  const hid = hostId(host);
  const out: Entity[] = [];
  const stacks = new Map<string, { services: Entity[] }>();
  const services: Entity[] = [];
  // svc:/app: keys from compose service names and images are only safe when unique on this host: two `db`
  // services or two postgres containers sharing a key would be merged into one body.
  const count = new Map<string, number>();
  const bump = (k: string | undefined) => k && count.set(k, (count.get(k) ?? 0) + 1);
  for (const c of containers) {
    bump(c.Labels?.[SERVICE] && `svc:${c.Labels[SERVICE].toLowerCase()}`);
    bump(imageApp(c.Image) && `app:${imageApp(c.Image)}`);
  }
  const unique = (k: string | undefined) => (k && count.get(k) === 1 ? [k] : []);

  for (const c of containers) {
    const name = containerName(c);
    const labels = c.Labels ?? {};
    const project = labels[PROJECT];
    const label = labels[SERVICE] ?? name;
    const m = metrics.get(c.Id);
    const own = `svc:${name.toLowerCase()}`;
    const compose = labels[SERVICE] ? `svc:${labels[SERVICE].toLowerCase()}` : undefined;
    const app = imageApp(c.Image);
    const keys = [own, ...(compose !== own ? unique(compose) : []), ...unique(app && `app:${app}`)];
    const svc: Entity = {
      id: containerId(host, name),
      kind: 'service',
      label,
      status: containerStatus(c.State, c.Status),
      source: 'docker',
      parent: project ? stackId(host, project) : hid,
      keys,
      category: guessCategory(name, label, c.Image),
      ...(m && Object.keys(m).length ? { metrics: m } : {}),
      detail: [c.Image, c.Status].filter(Boolean).join(' · '),
    };
    services.push(svc);
    if (project) {
      let s = stacks.get(project);
      if (!s) stacks.set(project, (s = { services: [] }));
      s.services.push(svc);
    }
  }

  const memTotal = info.MemTotal ?? 0;
  const total = sumMetrics(
    services.map((s) => s.metrics),
    memTotal,
  );
  const hostMetrics: Record<string, number> = { ...total };
  if (info.NCPU) hostMetrics.ncpu = info.NCPU;
  if (memTotal) hostMetrics.memTotal = memTotal;
  const running = containers.filter((c) => c.State === 'running').length;
  out.push({
    id: hid,
    kind: 'host',
    label: host,
    status: 'ok',
    source: 'docker',
    keys: [hostKey(host)],
    weak: true, // cpu/mem here are sums of containers; a real host source (node_exporter) knows better
    metrics: hostMetrics,
    detail: [
      info.OperatingSystem,
      info.ServerVersion && `Docker ${info.ServerVersion}`,
      info.NCPU && `${info.NCPU} cpu`,
      memTotal && gb(memTotal),
      `${running}/${containers.length} running`,
    ]
      .filter(Boolean)
      .join(' · '),
  });

  for (const [project, s] of [...stacks].sort(([a], [b]) => a.localeCompare(b))) {
    const fromName = guessCategory(project);
    const up = s.services.filter((x) => x.status !== 'down').length;
    // A stack is as healthy as its worst running member; all members down means the stack is down.
    let status: Status = up === 0 ? 'down' : 'ok';
    for (const x of s.services) if (x.status !== 'down') status = worse(status, x.status);
    out.push({
      id: stackId(host, project),
      kind: 'stack',
      label: project,
      status,
      source: 'docker',
      parent: hid,
      keys: [`stack:${project.toLowerCase()}`],
      category: fromName !== 'infra' ? fromName : majority(s.services.map((x) => x.category ?? 'infra')),
      metrics: sumMetrics(
        s.services.map((x) => x.metrics),
        memTotal,
      ),
      detail: `${up}/${s.services.length} running`,
    });
  }
  out.push(...services.sort((a, b) => a.id.localeCompare(b.id)));
  return out;
}

/**
 * First-start seed: the newest few notable events from a finished (since..until) /events dump, with their real times.
 * They go through `tracker`, so they read as they did live; pass the live stream's own and it carries on from there.
 */
export function seedFromEventLines(text: string, host: string, tracker = new LifecycleTracker()): NewEvent[] {
  const evs: NewEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = tracker.event(JSON.parse(line) as DockerEvent, host);
      if (e) evs.push(e);
    } catch {
      // skip a malformed line
    }
  }
  return newestOf(evs);
}

/** When a Docker event happened (ms). */
const eventMs = (ev: DockerEvent): number | undefined =>
  ev.timeNano ? Math.round(ev.timeNano / 1e6) : ev.time ? ev.time * 1000 : undefined;

/** A Docker event -> a terminal line, or null for noise (normal stop signals, health "starting"). */
export function dockerEventToLab(ev: DockerEvent, host: string): NewEvent | null {
  if (ev.Type === 'image') {
    // A pulled image is a deploy in progress. It has no container to point at, so the comet lands on the host.
    if (ev.Action !== 'pull') return null;
    const img = ev.Actor?.Attributes?.name ?? ev.Actor?.ID ?? '';
    const short = img
      .split('@')[0]
      .replace(/^(?:[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/)/i, '')
      .slice(0, 60);
    if (!short) return null;
    return {
      source: 'docker',
      level: 'info',
      text: `pulled ${short}`,
      target: `key:${hostKey(host)}`,
      actor: '~komodo',
      fx: 'deploy',
      ...(ev.timeNano ? { ts: Math.round(ev.timeNano / 1e6) } : {}),
    };
  }
  if (ev.Type && ev.Type !== 'container') return null;
  const a = ev.Actor?.Attributes ?? {};
  const name = a.name;
  if (!name) return null;
  const who = a[SERVICE] ?? name;
  const action = ev.Action ?? '';
  const ts = eventMs(ev);
  const mk = (text: string, level: Level): NewEvent => ({
    source: 'docker',
    level,
    text,
    target: containerId(host, name),
    ...(ts ? { ts } : {}),
  });
  if (action === 'start') return mk(`${who} started`, 'info');
  if (action === 'restart') return mk(`${who} restarted`, 'warn');
  if (action === 'oom') return mk(`${who} ran out of memory`, 'crit');
  if (action === 'die') {
    const code = Number(a.exitCode) || 0;
    return code === 0 ? mk(`${who} stopped`, 'info') : mk(`${who} died (exit ${code})`, code === 137 ? 'crit' : 'warn');
  }
  if (action === 'kill') {
    // Every `docker stop` sends SIGTERM then dies; only a hard kill is worth its own line.
    return a.signal === '9' || a.signal === 'SIGKILL' ? mk(`${who} killed (SIGKILL)`, 'warn') : null;
  }
  if (action.startsWith('health_status')) {
    const h = action.split(':')[1]?.trim();
    if (h === 'unhealthy') return mk(`${who} unhealthy`, 'crit');
    if (h === 'healthy') return mk(`${who} healthy`, 'info');
    return null;
  }
  return null;
}

/**
 * What the event stream alone cannot say: a container that was created and then started was recreated (a deploy), and
 * one that keeps dying is in a restart loop. Both need a little memory, so they live here and wrap the stateless
 * `dockerEventToLab`. Goes by when things happened, so that replayed history reads the same as it did live.
 */
export class LifecycleTracker {
  private created = new Map<string, number>(); // container id -> when it was created
  private bad = new Map<string, number[]>(); // container name -> recent restarts / non-zero exits
  private counted = new Map<string, number>(); // container name -> when its latest exit went into `bad`

  static readonly RECREATE_WINDOW_MS = 120_000;
  static readonly LOOP_WINDOW_MS = 10 * 60_000;
  static readonly LOOP_COUNT = 3;

  event(ev: DockerEvent, host: string, now = eventMs(ev) ?? Date.now()): NewEvent | null {
    const name = ev.Actor?.Attributes?.name;
    if (ev.Type === 'container' && name) {
      // By id: compose creates the new container under a temporary name and renames it before the start.
      const id = ev.Actor?.ID || name;
      if (ev.Action === 'create') {
        if (this.created.size > 500) this.created.clear();
        this.created.set(id, now);
        return null;
      }
      const base = dockerEventToLab(ev, host);
      if (ev.Action === 'start') {
        const at = this.created.get(id);
        this.created.delete(id);
        if (base && at !== undefined && now - at <= LifecycleTracker.RECREATE_WINDOW_MS) {
          const who = ev.Actor?.Attributes?.[SERVICE] ?? name;
          return { ...base, text: `${who} recreated`, actor: '~komodo', fx: 'deploy' };
        }
        return base;
      }
      const code = Number(ev.Actor?.Attributes?.exitCode ?? 0);
      const failed = ev.Action === 'die' && code !== 0 && code !== 137;
      // `docker restart` sends die, start, restart. An app that exits non-zero on SIGTERM (143) has been counted at
      // its die: counting the restart too would call two restarts a loop.
      const again =
        ev.Action === 'restart' && now - (this.counted.get(name) ?? -Infinity) > LifecycleTracker.LOOP_WINDOW_MS;
      if (this.counted.size > 500) this.counted.clear();
      if (failed) this.counted.set(name, now);
      else if (ev.Action === 'die' || ev.Action === 'restart') this.counted.delete(name);
      if (failed || again) {
        const list = (this.bad.get(name) ?? []).filter((t) => now - t <= LifecycleTracker.LOOP_WINDOW_MS);
        list.push(now);
        if (this.bad.size > 500) this.bad.clear();
        this.bad.set(name, list);
        if (list.length >= LifecycleTracker.LOOP_COUNT && base) {
          const who = ev.Actor?.Attributes?.[SERVICE] ?? name;
          return {
            ...base,
            level: 'crit',
            text: `${who} is in a restart loop (${list.length} in ${Math.round(LifecycleTracker.LOOP_WINDOW_MS / 60000)} min)`,
          };
        }
      }
      return base;
    }
    return dockerEventToLab(ev, host);
  }
}
