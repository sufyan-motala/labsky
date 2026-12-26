// Zero-config Docker discovery over the Engine API (unix socket or a tcp:// socket proxy). Read-only: GETs only.
import { request } from 'node:http';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter, PollResult } from './types.ts';
import {
  type DockerContainer,
  type DockerEvent,
  type DockerInfo,
  type DockerStats,
  LifecycleTracker,
  type StatSample,
  mapDocker,
  seedFromEventLines,
  statsToMetrics,
} from './docker-map.ts';
import { fetchReason, softSignal } from './util.ts';

// Unversioned paths: the engine answers with its own current API version. A fixed /v1.xx prefix breaks on engines
// that dropped old versions (Engine 29 rejects < 1.44) and socket proxies accept both forms.
const STATS_CONCURRENCY = 4;
const EVENT_FILTERS = JSON.stringify({
  type: ['container', 'image'],
  event: ['create', 'start', 'die', 'restart', 'oom', 'kill', 'health_status', 'pull'],
});

interface Target {
  url: string; // http://host:port when using a tcp proxy, '' for the unix socket
  socket: string;
}

function dockerRaw(t: Target, path: string, signal: AbortSignal, onChunk: (s: string) => void): Promise<void> {
  if (t.url) {
    return (async () => {
      const res = await fetch(new URL(path, t.url), { signal }).catch((err: unknown) => {
        if (signal.aborted) throw err;
        // Never the URL itself: DOCKER_HOST may carry user:pass@, and this text reaches every browser via the status.
        throw new Error(`docker: ${fetchReason(err)}`);
      });
      if (!res.ok || !res.body) throw new Error(`docker ${path.split('?')[0]}: HTTP ${res.status}`);
      const dec = new TextDecoder();
      for await (const chunk of res.body) onChunk(dec.decode(chunk, { stream: true }));
    })();
  }
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: t.socket, path, method: 'GET', headers: { host: 'docker' }, signal }, (res) => {
      if ((res.statusCode ?? 500) >= 300) {
        res.resume();
        reject(new Error(`docker ${path.split('?')[0]}: HTTP ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      res.on('data', onChunk);
      res.on('end', () => resolve());
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('docker: connection closed')));
    });
    // ENOENT (no socket) / EACCES (not in the docker group) land here and become a poll error, not a crash.
    req.on('error', (err: NodeJS.ErrnoException) =>
      reject(err.code === 'EACCES' ? new Error(`docker socket ${t.socket}: permission denied`) : err),
    );
    req.end();
  });
}

export async function dockerGet<T>(t: Target, path: string, signal: AbortSignal): Promise<T> {
  let body = '';
  await dockerRaw(t, path, signal, (s) => (body += s));
  return JSON.parse(body) as T;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function dockerAdapter(cfg: Config['docker']): Adapter {
  const target: Target = { url: cfg.url, socket: cfg.socket };
  const samples = new Map<string, StatSample>(); // container id -> previous stats counters
  const stuck = new Set<string>(); // container ids whose last stats request was cut off, oldest attempt first
  let hostName = '';
  let events: AbortController | null = null;

  async function stats(c: DockerContainer, signal: AbortSignal): Promise<Record<string, number> | undefined> {
    try {
      const raw = await dockerGet<DockerStats>(target, `/containers/${c.Id}/stats?stream=false&one-shot=true`, signal);
      const { metrics, sample } = statsToMetrics(raw, samples.get(c.Id), Date.now());
      samples.set(c.Id, sample);
      stuck.delete(c.Id);
      return metrics;
    } catch {
      if (signal.aborted) {
        stuck.delete(c.Id); // to the end of the queue
        stuck.add(c.Id);
      }
      return undefined; // one container's stats failing (e.g. it just stopped) must not fail the whole poll
    }
  }

  async function poll(signal: AbortSignal): Promise<PollResult> {
    // Stats of a stuck container can hang: give up on them before the poller's cut-off discards the whole poll.
    const soft = softSignal(signal, cfg.intervalMs);
    const info = await dockerGet<DockerInfo>(target, '/info', signal);
    hostName = info.Name || 'docker';
    const containers = await dockerGet<DockerContainer[]>(target, '/containers/json?all=1', signal);
    // Stuck ones go last, taking turns: otherwise the same few would keep a recovered one from ever being asked.
    const turn = new Map([...stuck].map((id, i) => [id, i + 1]));
    const running = containers
      .filter((c) => c.State === 'running')
      .sort((a, b) => (turn.get(a.Id) ?? 0) - (turn.get(b.Id) ?? 0));
    let unasked = false; // a container not known to be stuck never got its turn
    const results = await mapLimit(running, STATS_CONCURRENCY, async (c) => {
      if (!soft.aborted) return stats(c, soft);
      if (!stuck.has(c.Id)) unasked = true;
      return undefined;
    });
    // Fail (keeping the last good data) rather than blank containers that may be fine; the stuck ones go last next time.
    if (soft.aborted && running.length && (unasked || !results.some(Boolean)))
      throw new Error('docker: container stats timed out');
    const metrics = new Map<string, Record<string, number>>();
    running.forEach((c, i) => results[i] && metrics.set(c.Id, results[i]));
    const live = new Set(running.map((c) => c.Id));
    for (const id of samples.keys()) if (!live.has(id)) samples.delete(id);
    for (const id of stuck) if (!live.has(id)) stuck.delete(id);
    return { entities: mapDocker(info, containers, metrics), edges: [] };
  }

  const lifecycle = new LifecycleTracker();

  async function follow(emit: (e: NewEvent) => void, ctl: AbortController): Promise<void> {
    let backoff = 1000;
    let seeded = false; // reconnects never replay: only the first connection seeds
    while (!ctl.signal.aborted) {
      const started = Date.now();
      try {
        if (!hostName) hostName = (await dockerGet<DockerInfo>(target, '/info', ctl.signal)).Name || 'docker';
        if (!seeded) {
          seeded = true;
          // Replay the last day's notable container events once (a finished dump: `until` ends the stream), real times.
          const until = Math.floor(Date.now() / 1000);
          const range = `since=${until - 24 * 3600}&until=${until}`;
          let dump = '';
          try {
            await dockerRaw(
              target,
              `/events?${range}&filters=${encodeURIComponent(EVENT_FILTERS)}`,
              AbortSignal.any([ctl.signal, AbortSignal.timeout(8000)]),
              (c) => (dump += c),
            );
          } catch {
            // history is a nicety: live events still follow
          }
          for (const e of seedFromEventLines(dump, hostName, lifecycle)) emit(e);
        }
        let buf = '';
        await dockerRaw(target, `/events?filters=${encodeURIComponent(EVENT_FILTERS)}`, ctl.signal, (chunk) => {
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const ev = lifecycle.event(JSON.parse(line) as DockerEvent, hostName);
              if (ev) emit(ev);
            } catch {
              // a malformed line is skipped; the stream continues
            }
          }
          if (buf.length > 1 << 20) buf = ''; // never buffer unbounded garbage
        });
      } catch {
        // socket missing, daemon restarting, proxy hiccup: retry below
      }
      if (ctl.signal.aborted) return;
      if (Date.now() - started > 60000) backoff = 1000; // the stream was healthy for a while: start over gently
      await new Promise((r) => setTimeout(r, backoff).unref());
      backoff = Math.min(backoff * 2, 60000);
    }
  }

  return {
    id: 'docker',
    label: 'Docker',
    intervalMs: cfg.intervalMs,
    poll,
    start(emit) {
      events = new AbortController();
      void follow(emit, events);
    },
    stop() {
      events?.abort();
      events = null;
    },
  };
}
