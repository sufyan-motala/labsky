// Keyless service probes: Ollama (loaded models), Honcho (health), cloudflared (tunnel up, request rate).
// Each sub-source is active only when its URL is set. Each becomes a weak service body (keys app:/svc:) so the
// Docker container, when there is one, stays primary. Read-only GETs only. Tunnel routes/hostnames are never read.
import type { Category, Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter } from './types.ts';
import { baseUrl, fmtBytes, getJson, request, softSignal } from './util.ts';

export const servicesEnabled = (c: Config['services']): boolean =>
  !!(c.ollamaUrl || c.honchoUrl || c.cloudflaredMetricsUrl);

export interface OllamaModel {
  name?: string;
  model?: string;
  size?: number;
  size_vram?: number;
}
export interface OllamaPs {
  models?: OllamaModel[];
}

const svc = (
  name: string,
  category: Category,
  rest: Pick<Entity, 'status' | 'detail'> & { metrics?: Entity['metrics'] },
): Entity => ({
  id: `services:${name}`,
  kind: 'service',
  label: name,
  source: 'services',
  keys: [`app:${name}`, `svc:${name}`],
  weak: true,
  category,
  ...rest,
});

const down = (name: string, category: Category): Entity =>
  svc(name, category, { status: 'down', detail: 'unreachable' });

const modelName = (m: OllamaModel) => m.name ?? m.model ?? 'model';

export function mapOllama(ps: OllamaPs, version?: string): Entity {
  const models = ps.models ?? [];
  const vramBytes = models.reduce((a, m) => a + (Number(m.size_vram) || 0), 0);
  const ver = version ? ` · v${version}` : '';
  const detail = models.length ? `${models.length} loaded · ${fmtBytes(vramBytes)} VRAM${ver}` : `idle${ver}`;
  return svc('ollama', 'ai', { status: 'ok', metrics: { modelsLoaded: models.length, vramBytes }, detail });
}

/** Lines for models that appeared/disappeared in /api/ps. `prev` undefined = first poll: say nothing. */
export function ollamaEvents(
  prev: Set<string> | undefined,
  models: OllamaModel[] = [],
): { events: NewEvent[]; names: Set<string> } {
  const names = new Set(models.map(modelName));
  const events: NewEvent[] = [];
  if (prev) {
    const mk = (text: string): NewEvent => ({ source: 'services', level: 'info', text, target: 'services:ollama' });
    for (const n of names) if (!prev.has(n)) events.push(mk(`ollama loaded ${n}`));
    for (const n of prev) if (!names.has(n)) events.push(mk(`ollama unloaded ${n}`));
  }
  return { events, names };
}

export function mapHoncho(health: { status?: string }): Entity {
  const ok = health.status === undefined || /^(ok|healthy|up)$/i.test(health.status);
  return svc(
    'honcho',
    'ai',
    ok
      ? { status: 'ok', detail: 'healthy' }
      : { status: 'warn', detail: `health: ${String(health.status).slice(0, 30)}` },
  );
}

/** Sums of the cloudflared series we care about (labelled series are summed). */
export interface CfSample {
  ha: number | undefined;
  requests: number | undefined;
  errors: number | undefined;
  /** responses with a 5xx status (origin errors); 530 etc. included */
  fiveXx: number;
}

export function parseCloudflared(text: string): CfSample {
  const out: CfSample = { ha: undefined, requests: undefined, errors: undefined, fiveXx: 0 };
  const add = (cur: number | undefined, v: number) => (cur ?? 0) + v;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(\S+)/.exec(line);
    if (!m) continue;
    const v = Number(m[3]);
    if (!Number.isFinite(v)) continue;
    switch (m[1]) {
      case 'cloudflared_tunnel_ha_connections':
        out.ha = add(out.ha, v);
        break;
      case 'cloudflared_tunnel_total_requests':
        out.requests = add(out.requests, v);
        break;
      case 'cloudflared_tunnel_request_errors':
        out.errors = add(out.errors, v);
        break;
      case 'cloudflared_tunnel_response_by_code': {
        const code = /status_code="(\d+)"/.exec(m[2] ?? '')?.[1];
        if (code?.startsWith('5')) out.fiveXx += v;
        break;
      }
    }
  }
  return out;
}

export interface CfPrev {
  sample: CfSample;
  at: number;
}

/** Errors (proxy errors + 5xx) newly counted per poll interval that make the tunnel "warn". */
export const CF_ERROR_SPIKE = 5;

/** `intervalMs`: the normal poll interval. Idle polls are further apart, and more errors then are not a spike. */
export function mapCloudflared(cur: CfSample, now: number, prev?: CfPrev, intervalMs = Infinity): Entity {
  if (cur.ha === undefined) throw new Error('cloudflared: no tunnel metrics in response');
  const ha = cur.ha;
  const metrics: Record<string, number> = { haConnections: ha };
  let reqDelta = 0;
  let errDelta = 0;
  const intervals = prev ? Math.max(1, Math.floor((now - prev.at) / intervalMs)) : 1; // whole ones: a late poll is still one
  if (prev && cur.requests !== undefined && prev.sample.requests !== undefined && now > prev.at) {
    // a restarted cloudflared resets its counters: a negative delta is "unknown", shown as 0, never negative
    reqDelta = Math.max(0, cur.requests - prev.sample.requests);
    metrics.reqPerSec = Math.round((reqDelta / ((now - prev.at) / 1000)) * 100) / 100;
    errDelta =
      Math.max(0, (cur.errors ?? 0) - (prev.sample.errors ?? 0)) + Math.max(0, cur.fiveXx - prev.sample.fiveXx);
  }
  let status: Entity['status'] = 'ok';
  let detail = `${ha} connection${ha === 1 ? '' : 's'}`;
  if (ha === 0) {
    status = 'down';
    detail = 'no edge connections';
  } else if (errDelta >= CF_ERROR_SPIKE * intervals) {
    status = 'warn';
    detail += ` · ${errDelta} errors`;
  }
  if (metrics.reqPerSec) detail += ` · ${metrics.reqPerSec}/s`;
  return svc('cloudflared', 'network', { status, metrics, detail });
}

/** Lines when edge connections drop or recover. `prevHa` undefined = first poll. */
export function cloudflaredEvents(prevHa: number | undefined, ha: number): NewEvent[] {
  if (prevHa === undefined || prevHa === ha) return [];
  const mk = (level: 'info' | 'warn', text: string): NewEvent => ({
    source: 'services',
    level,
    text,
    target: 'services:cloudflared',
  });
  if (ha === 0) return [mk('warn', 'tunnel down: no edge connections')];
  if (prevHa === 0) return [mk('info', `tunnel recovered: ${ha} edge connections`)];
  return [
    ha < prevHa
      ? mk('warn', `tunnel lost an edge connection (${ha} left)`)
      : mk('info', `tunnel edge connections back to ${ha}`),
  ];
}

async function getText(url: string, signal: AbortSignal): Promise<string> {
  const res = await request(url, signal, 'cloudflared');
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`cloudflared: HTTP ${res.status}`);
  }
  return res.text();
}

export function createServicesAdapter(c: Config['services']): Adapter {
  let emit: ((e: NewEvent) => void) | null = null;
  let models: Set<string> | undefined;
  let cfPrev: CfPrev | undefined;
  let haPrev: number | undefined;

  async function ollama(signal: AbortSignal): Promise<Entity> {
    const base = baseUrl(c.ollamaUrl);
    const [ps, ver] = await Promise.all([
      getJson<OllamaPs>(`${base}/api/ps`, signal, 'ollama'),
      // version is garnish: its failure must not hide the loaded models
      getJson<{ version?: string }>(`${base}/api/version`, signal, 'ollama').catch(() => ({}) as { version?: string }),
    ]);
    const r = ollamaEvents(models, ps.models);
    models = r.names;
    for (const e of r.events) emit?.(e);
    return mapOllama(ps, ver.version);
  }

  async function honcho(signal: AbortSignal): Promise<Entity> {
    // Honcho's FastAPI app answers GET /health with {"status":"ok"}
    return mapHoncho(await getJson<{ status?: string }>(`${baseUrl(c.honchoUrl)}/health`, signal, 'honcho'));
  }

  async function cloudflared(signal: AbortSignal): Promise<Entity> {
    const now = Date.now();
    const sample = parseCloudflared(await getText(`${baseUrl(c.cloudflaredMetricsUrl)}/metrics`, signal));
    const e = mapCloudflared(sample, now, cfPrev, c.intervalMs);
    for (const ev of cloudflaredEvents(haPrev, sample.ha ?? 0)) emit?.(ev);
    haPrev = sample.ha;
    cfPrev = { sample, at: now };
    return e;
  }

  return {
    id: 'services',
    label: 'Services',
    intervalMs: c.intervalMs,
    async poll(signal) {
      // A hanging probe must fail before the poller's cut-off, which would discard the other probes' answers too.
      const soft = softSignal(signal, c.intervalMs);
      const jobs: Array<[string, Category, Promise<Entity>]> = [];
      if (c.ollamaUrl) jobs.push(['ollama', 'ai', ollama(soft)]);
      if (c.honchoUrl) jobs.push(['honcho', 'ai', honcho(soft)]);
      if (c.cloudflaredMetricsUrl) jobs.push(['cloudflared', 'network', cloudflared(soft)]);
      const res = await Promise.allSettled(jobs.map((j) => j[2]));
      const entities: Entity[] = [];
      const errors: string[] = [];
      res.forEach((r, i) => {
        if (r.status === 'fulfilled') entities.push(r.value);
        else {
          // a dead sub-source shows as a dim body (weak `down` never overrides its container), not as a hole
          entities.push(down(jobs[i][0], jobs[i][1]));
          errors.push((r.reason as Error).message);
        }
      });
      if (errors.length === jobs.length) throw new Error(errors.join('; '));
      return { entities };
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
