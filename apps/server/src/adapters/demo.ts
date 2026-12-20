// DEMO=1: a believable, generic synthetic homelab. Structure comes from a seeded PRNG so it is identical on every
// start (positions in the sky are seeded by id); metrics and events are live random walks so the sky never sits still.
import type { Category, Edge, Entity, Status } from '@labsky/model';
import type { NewEvent } from '../store.ts';
import type { Adapter, PollResult } from './types.ts';
import { guessCategory } from './category.ts';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mean-reverting random walk: drifts around `mean`, never leaves [min, max]. Smooth enough to animate. */
class Walk {
  v: number;
  mean: number;
  sigma: number;
  min: number;
  max: number;
  constructor(mean: number, sigma: number, min: number, max: number, v = mean) {
    this.mean = mean;
    this.sigma = sigma;
    this.min = min;
    this.max = max;
    this.v = v;
  }
  step(rnd: () => number): number {
    const noise = (rnd() + rnd() + rnd() - 1.5) * 2; // ~N(0, 1)-ish
    this.v += (this.mean - this.v) * 0.15 + noise * this.sigma;
    this.v = Math.min(this.max, Math.max(this.min, this.v));
    return this.v;
  }
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r1 = (n: number) => Math.round(n * 10) / 10;

interface HostSpec {
  name: string;
  cores: number;
  memGB: number;
  stacks: Record<string, string[]>;
  loose?: string[]; // services with no stack (orbit the host directly)
  detail: string;
}

const HOSTS: HostSpec[] = [
  {
    name: 'atlas',
    cores: 32,
    memGB: 128,
    detail: 'tower server · 32 threads · 128 GB · 6 drives',
    stacks: {
      media: ['plex', 'sonarr', 'radarr', 'prowlarr', 'qbittorrent', 'bazarr'],
      ai: ['ollama', 'open-webui', 'whisper', 'litellm'],
      monitoring: ['prometheus', 'grafana', 'loki', 'uptime-kuma', 'node-exporter'],
      home: ['home-assistant', 'mosquitto', 'zigbee2mqtt', 'esphome'],
      network: ['traefik', 'adguard', 'cloudflared', 'wireguard'],
      storage: ['nextcloud', 'immich', 'syncthing'],
    },
  },
  {
    name: 'nimbus',
    cores: 8,
    memGB: 32,
    detail: 'mini pc · 8 threads · 32 GB',
    stacks: { web: ['nginx', 'blog', 'api', 'worker'], db: ['postgres', 'redis'] },
  },
  { name: 'pi', cores: 4, memGB: 8, detail: 'single-board · 4 cores · 8 GB', stacks: {}, loose: ['unbound', 'ntp'] },
];

const STACK_CATEGORY: Record<string, Category> = {
  media: 'media',
  ai: 'ai',
  monitoring: 'monitor',
  home: 'home',
  network: 'network',
  storage: 'storage',
  web: 'web',
  db: 'data',
};

const IMAGES: Record<string, string> = {
  plex: 'plexinc/pms-docker',
  ollama: 'ollama/ollama',
  'open-webui': 'ghcr.io/open-webui/open-webui',
  grafana: 'grafana/grafana',
  prometheus: 'prom/prometheus',
  'home-assistant': 'ghcr.io/home-assistant/home-assistant',
  postgres: 'postgres:17',
  redis: 'redis:7-alpine',
  traefik: 'traefik:v3',
  nginx: 'nginx:alpine',
};

// Typical working-set size per service (MB) and how busy it is. Unknown names get a small default.
const HEAVY: Record<string, [number, number]> = {
  plex: [1800, 0.05],
  ollama: [14000, 0.08],
  'open-webui': [900, 0.01],
  whisper: [2400, 0.02],
  immich: [2200, 0.02],
  nextcloud: [700, 0.01],
  'home-assistant': [800, 0.01],
  prometheus: [1400, 0.015],
  loki: [600, 0.01],
  qbittorrent: [500, 0.02],
  postgres: [1200, 0.04],
  redis: [180, 0.01],
  api: [400, 0.05],
  worker: [350, 0.06],
  nginx: [40, 0.02],
};

const DISKS: [string, number, string][] = [
  ['parity', 20, 'hdd · 20 TB · parity'],
  ['disk1', 20, 'hdd · 20 TB'],
  ['disk2', 16, 'hdd · 16 TB'],
  ['disk3', 16, 'hdd · 16 TB'],
  ['disk4', 12, 'hdd · 12 TB'],
  ['cache', 2, 'nvme · 2 TB · cache pool'],
];

const CLIENT_KINDS = [
  'phone',
  'phone',
  'phone',
  'tablet',
  'laptop',
  'laptop',
  'desktop',
  'tv',
  'console',
  'watch',
  'speaker',
  'speaker',
  'camera',
  'camera',
  'printer',
  'thermostat',
  'plug',
  'plug',
  'doorbell',
  'vacuum',
  'e-reader',
  'bulb',
  'bulb',
  'hub',
  'streamer',
  'nas-backup',
];

const MOVIES = [
  'Big Buck Bunny (2008)',
  'Sintel (2010)',
  'Tears of Steel (2012)',
  'Cosmos Laundromat (2015)',
  'Spring (2019)',
  'Elephants Dream (2006)',
];
const ISOS = [
  'debian-13.2.0-amd64-netinst.iso',
  'ubuntu-26.04-live-server-amd64.iso',
  'fedora-workstation-43.iso',
  'archlinux-2026.12.01-x86_64.iso',
];
const DOMAINS = [
  'telemetry.smart-tv.example',
  'ads.tracker.example',
  'metrics.cheap-plug.example',
  'beacon.analytics.example',
  'pixel.adnet.example',
  'logs.vacuum-cloud.example',
];
const AGENT_JOBS = [
  'drafted the weekly report',
  'summarised 14 new emails',
  'triaged 3 new issues',
  'updated the shopping list',
  'searched the web for "zfs scrub schedule"',
  'wrote notes from the standup',
  'checked calendar for tomorrow',
  'compared backup sizes across hosts',
];

interface Svc {
  id: string;
  label: string;
  host: HostSpec;
  stack?: string; // stack name
  category: Category;
  cpu: Walk;
  mem: Walk; // bytes
  rx: Walk;
  tx: Walk;
}

interface Anomaly {
  id: string;
  status: Status;
  until: number;
  recover: NewEvent;
}

export function demoAdapter(): Adapter {
  const seeded = mulberry32(0x1abc5);
  const live = mulberry32((Date.now() ^ 0x5eed) >>> 0); // metrics/events vary per run; structure does not
  const pick = <T>(arr: T[], rnd = live): T => arr[Math.floor(rnd() * arr.length)];
  const hex = () =>
    Math.floor(seeded() * 0xffff)
      .toString(16)
      .padStart(4, '0');

  const CORE = 'demo:gateway';
  const AGENT = 'demo:agent';
  const hostEid = (h: string) => `demo:${h}`;
  const stackEid = (h: string, s: string) => `demo:${h}/${s}`;
  const svcEid = (h: string, s: string | undefined, n: string) => (s ? `demo:${h}/${s}/${n}` : `demo:${h}/${n}`);

  const devices = [
    {
      id: 'demo:switch',
      label: 'switch',
      detail: '24-port 2.5G switch',
      rx: new Walk(40 * MB, 4 * MB, 2 * MB, 300 * MB),
      tx: new Walk(35 * MB, 4 * MB, 2 * MB, 300 * MB),
      temp: new Walk(48, 0.4, 35, 70),
    },
    {
      id: 'demo:ap-upstairs',
      label: 'ap-upstairs',
      detail: 'wi-fi 7 access point',
      rx: new Walk(6 * MB, 1 * MB, 0, 80 * MB),
      tx: new Walk(9 * MB, 1 * MB, 0, 80 * MB),
      temp: new Walk(52, 0.4, 35, 75),
    },
    {
      id: 'demo:ap-downstairs',
      label: 'ap-downstairs',
      detail: 'wi-fi 6 access point',
      rx: new Walk(4 * MB, 1 * MB, 0, 80 * MB),
      tx: new Walk(7 * MB, 1 * MB, 0, 80 * MB),
      temp: new Walk(50, 0.4, 35, 75),
    },
  ];

  const clients = CLIENT_KINDS.map((k) => {
    const dev =
      k === 'desktop' || k === 'tv' || k === 'console' || k === 'nas-backup' || k === 'printer'
        ? devices[0]
        : devices[1 + Math.floor(seeded() * 2)];
    const busy = k === 'tv' || k === 'laptop' || k === 'desktop' || k === 'streamer' ? 1 : 0.05;
    return {
      id: `demo:client/${k}-${hex()}`,
      label: `${k}-${hex().slice(0, 2)}`,
      parent: dev.id,
      rx: new Walk(800_000 * busy, 120_000 * busy + 2000, 0, 60 * MB),
      tx: new Walk(120_000 * busy, 30_000 * busy + 500, 0, 20 * MB),
    };
  });

  const services: Svc[] = [];
  for (const h of HOSTS) {
    const add = (name: string, stack?: string) => {
      const [memMB, cpu] = HEAVY[name] ?? [80 + Math.floor(seeded() * 300), 0.002 + seeded() * 0.01];
      const hostScale = 16 / h.cores; // the same work is a bigger share of a small box
      services.push({
        id: svcEid(h.name, stack, name),
        label: name,
        host: h,
        stack,
        category: guessCategory(name),
        cpu: new Walk(cpu * hostScale, cpu * hostScale * 0.25, 0, 1),
        mem: new Walk(memMB * MB, memMB * MB * 0.01, memMB * MB * 0.5, memMB * MB * 1.6),
        rx: new Walk(50_000 + seeded() * 400_000, 30_000, 0, 200 * MB),
        tx: new Walk(30_000 + seeded() * 300_000, 20_000, 0, 200 * MB),
      });
    };
    for (const [stack, names] of Object.entries(h.stacks)) for (const n of names) add(n, stack);
    for (const n of h.loose ?? []) add(n);
  }
  // A media box streams: plex sends a lot, qbittorrent receives a lot.
  for (const s of services) {
    if (s.label === 'plex') s.tx = new Walk(6 * MB, 1.5 * MB, 0, 60 * MB);
    if (s.label === 'qbittorrent') s.rx = new Walk(9 * MB, 3 * MB, 0, 100 * MB);
  }

  const hostState = new Map(
    HOSTS.map((h) => [
      h.name,
      { cpuBase: new Walk(0.04, 0.01, 0, 0.3), temp: new Walk(h.cores > 8 ? 52 : 46, 0.5, 30, 95) },
    ]),
  );
  const disks = DISKS.map(([name, tb, detail]) => ({
    id: `demo:atlas/disk/${name}`,
    label: name,
    detail,
    size: tb * 1e12,
    used: r3(0.35 + seeded() * 0.5),
    temp: new Walk(name === 'cache' ? 44 : 34 + seeded() * 4, 0.3, 25, 70),
  }));
  const probes = [
    { id: 'demo:probe/dns', label: 'dns', detail: 'resolves example.com via 1.1.1.1', ms: new Walk(14, 3, 3, 200) },
    { id: 'demo:probe/https', label: 'https', detail: 'GET https://example.com', ms: new Walk(120, 15, 40, 2000) },
    { id: 'demo:probe/vpn', label: 'vpn', detail: 'wireguard handshake age', ms: new Walk(35, 6, 5, 500) },
  ];
  const core = {
    rx: new Walk(3 * MB, 1.2 * MB, 50_000, 120 * MB),
    tx: new Walk(1.2 * MB, 0.4 * MB, 20_000, 40 * MB),
    cpu: new Walk(0.12, 0.02, 0.01, 1),
    temp: new Walk(58, 0.4, 40, 90),
  };
  let toolCalls = 0;
  // App-level metrics a real source would add (Tautulli, a download client, a DNS server, a GPU exporter),
  // so the demo shows every visual layer.
  const appWalk = {
    streams: new Walk(1.5, 0.4, 0, 4),
    dl: new Walk(25 * MB, 8 * MB, 0, 110 * MB),
    qps: new Walk(18, 3, 2, 120),
    blocked: new Walk(0.12, 0.02, 0.02, 0.4),
    gpu: new Walk(0.35, 0.08, 0, 1),
    power: new Walk(140, 12, 60, 420),
  };
  const appMetrics = (label: string): Record<string, number> => {
    if (label === 'plex') return { streams: Math.round(appWalk.streams.step(live)) };
    if (label === 'qbittorrent') return { dl: Math.round(appWalk.dl.step(live)), queue: 3 };
    if (label === 'adguard') return { qps: r1(appWalk.qps.step(live)), blocked: r3(appWalk.blocked.step(live)) };
    return {};
  };
  const anomalies = new Map<string, Anomaly>();
  let burstUntil = 0; // a "download" makes WAN rx surge for a while
  const lastSvc = new Map<string, { cpu: number; memBytes: number; mem: number; rx: number; tx: number }>();

  function poll(): Promise<PollResult> {
    const now = Date.now();
    for (const [id, a] of anomalies) if (a.until <= now) anomalies.delete(id);
    const st = (id: string, base: Status = 'ok'): Status => anomalies.get(id)?.status ?? base;
    const entities: Entity[] = [];
    const edges: Edge[] = [];

    // services, then stacks/hosts as sums so the numbers add up when someone checks
    const svcMetrics = new Map<string, Record<string, number>>();
    for (const s of services) {
      const hot = anomalies.has(s.id);
      // Each service moves on about half the polls: still lively, but SSE deltas stay roughly half the size.
      let m = lastSvc.get(s.id);
      if (!m || hot || live() < 0.5) {
        const cpu = s.cpu.step(live) * (hot ? 4 : 1);
        const mem = s.mem.step(live);
        m = {
          cpu: r3(Math.min(1, cpu)),
          memBytes: Math.round(mem),
          mem: r3(mem / (s.host.memGB * GB)),
          rx: Math.round(s.rx.step(live)),
          tx: Math.round(s.tx.step(live)),
        };
        lastSvc.set(s.id, m);
      }
      svcMetrics.set(s.id, m);
      const parent = s.stack ? stackEid(s.host.name, s.stack) : hostEid(s.host.name);
      entities.push({
        id: s.id,
        kind: 'service',
        label: s.label,
        status: st(s.id),
        source: 'demo',
        parent,
        keys: [`svc:${s.label}`, `app:${s.label}`],
        category: s.category,
        metrics: { ...m, ...appMetrics(s.label) },
        detail: `${IMAGES[s.label] ?? `lscr.io/linuxserver/${s.label}`} · up ${3 + ((s.label.length * 7) % 40)} days`,
      });
    }
    const sum = (list: Svc[]) => {
      const out = { cpu: 0, memBytes: 0, mem: 0, rx: 0, tx: 0 };
      for (const s of list) {
        const m = svcMetrics.get(s.id)!;
        out.cpu += m.cpu;
        out.memBytes += m.memBytes;
        out.mem += m.mem;
        out.rx += m.rx;
        out.tx += m.tx;
      }
      return {
        cpu: r3(Math.min(1, out.cpu)),
        memBytes: out.memBytes,
        mem: r3(Math.min(1, out.mem)),
        rx: out.rx,
        tx: out.tx,
      };
    };

    for (const h of HOSTS) {
      const hid = hostEid(h.name);
      const mine = services.filter((s) => s.host === h);
      for (const stack of Object.keys(h.stacks)) {
        const members = mine.filter((s) => s.stack === stack);
        const bad = members.some((s) => anomalies.has(s.id));
        entities.push({
          id: stackEid(h.name, stack),
          kind: 'stack',
          label: stack,
          status: st(stackEid(h.name, stack), bad ? 'warn' : 'ok'),
          source: 'demo',
          parent: hid,
          keys: [`stack:${stack}`],
          category: STACK_CATEGORY[stack] ?? 'infra',
          metrics: sum(members),
          detail: `compose project · ${members.length}/${members.length} running`,
        });
      }
      const hs = hostState.get(h.name)!;
      const total = sum(mine);
      const cpu = r3(Math.min(1, total.cpu + hs.cpuBase.step(live) + (anomalies.has(hid) ? 0.85 : 0)));
      const memBytes = Math.round(total.memBytes + h.memGB * GB * 0.08);
      const hm: Record<string, number> = {
        cpu,
        mem: r3(memBytes / (h.memGB * GB)),
        memBytes,
        rx: total.rx,
        tx: total.tx,
        temp: r1(hs.temp.step(live) + cpu * 20),
        load: r1(cpu * h.cores),
      };
      if (h.name === 'atlas') {
        const gpu = r3(appWalk.gpu.step(live));
        Object.assign(hm, {
          gpu,
          gpuMem: r3(0.2 + gpu * 0.6),
          power: Math.round(appWalk.power.step(live) + gpu * 180),
        });
      }
      entities.push({
        id: hid,
        kind: 'host',
        label: h.name,
        status: st(hid),
        source: 'demo',
        parent: CORE,
        keys: [`host:${h.name}`],
        metrics: hm,
        detail: h.detail,
      });
      edges.push({ id: `demo:net/${h.name}`, from: hid, to: CORE, kind: 'net', rate: hm.rx + hm.tx });
    }

    for (const d of disks) {
      entities.push({
        id: d.id,
        kind: 'disk',
        label: d.label,
        status: st(d.id),
        source: 'demo',
        parent: hostEid('atlas'),
        category: 'storage',
        metrics: { temp: r1(d.temp.step(live) + (anomalies.has(d.id) ? 18 : 0)), size: d.size, used: d.used },
        detail: d.detail,
      });
    }

    for (const d of devices) {
      const m = { rx: Math.round(d.rx.step(live)), tx: Math.round(d.tx.step(live)), temp: r1(d.temp.step(live)) };
      entities.push({
        id: d.id,
        kind: 'device',
        label: d.label,
        status: st(d.id),
        source: 'demo',
        parent: CORE,
        category: 'network',
        metrics: m,
        detail: d.detail,
      });
      edges.push({ id: `demo:link/${d.label}`, from: d.id, to: CORE, kind: 'link', rate: m.rx + m.tx });
    }
    for (const c of clients) {
      // clients change slowly; skipping most updates keeps deltas small on a 25-client swarm
      if (live() < 0.3) {
        c.rx.step(live);
        c.tx.step(live);
      }
      entities.push({
        id: c.id,
        kind: 'client',
        label: c.label,
        status: 'ok',
        source: 'demo',
        parent: c.parent,
        metrics: { rx: Math.round(c.rx.v), tx: Math.round(c.tx.v) },
      });
    }
    for (const p of probes) {
      entities.push({
        id: p.id,
        kind: 'probe',
        label: p.label,
        status: st(p.id),
        source: 'demo',
        parent: CORE,
        category: 'monitor',
        metrics: { latency: Math.round(p.ms.step(live)) },
        detail: p.detail,
      });
    }

    if (now < burstUntil) core.rx.mean = 40 * MB;
    else core.rx.mean = 3 * MB;
    entities.push({
      id: CORE,
      kind: 'core',
      label: 'gateway',
      status: st(CORE),
      source: 'demo',
      keys: ['core'],
      category: 'network',
      metrics: {
        rx: Math.round(core.rx.step(live)),
        tx: Math.round(core.tx.step(live)),
        cpu: r3(core.cpu.step(live)),
        temp: r1(core.temp.step(live)),
      },
      detail: 'router · 1 Gbit fibre · 4 VLANs',
    });
    entities.push({
      id: AGENT,
      kind: 'agent',
      label: 'assistant',
      status: 'ok',
      source: 'demo',
      parent: hostEid('atlas'),
      keys: ['agent:assistant'],
      category: 'ai',
      metrics: { calls: toolCalls },
      detail: `AI assistant · ${toolCalls} tool calls this session`,
    });
    edges.push({
      id: 'demo:flow/web-db',
      from: stackEid('nimbus', 'web'),
      to: stackEid('nimbus', 'db'),
      kind: 'flow',
      rate: 400_000,
    });
    edges.push({
      id: 'demo:flow/ai-media',
      from: stackEid('atlas', 'ai'),
      to: stackEid('atlas', 'storage'),
      kind: 'flow',
      rate: 150_000,
    });
    edges.push({ id: 'demo:flow/agent-ai', from: AGENT, to: stackEid('atlas', 'ai'), kind: 'flow', rate: 60_000 });
    return Promise.resolve({ entities, edges });
  }

  // ---- events ----
  const svc = (name: string) => services.find((s) => s.label === name)!;
  const where = (s: Svc) => (s.stack ? `${s.stack}/${s.label}` : `${s.host.name}/${s.label}`);
  const anyService = () => pick(services);

  type Gen = [number, () => NewEvent];
  const gens: Gen[] = [
    [
      5,
      () => {
        toolCalls++;
        const s = anyService();
        return { source: 'agent', text: `reading logs of ${where(s)}`, actor: AGENT, target: s.id, tool: 'read' };
      },
    ],
    [
      2,
      () => {
        toolCalls++;
        const d = pick(disks);
        return {
          source: 'agent',
          text: `checked disk health on atlas: ${d.label} ${r1(d.temp.v)} °C, 0 reallocated`,
          actor: AGENT,
          target: d.id,
          tool: 'read',
        };
      },
    ],
    [
      2,
      () => {
        toolCalls++;
        return { source: 'agent', text: pick(AGENT_JOBS), actor: AGENT, tool: 'other' };
      },
    ],
    [
      2,
      () => {
        toolCalls++;
        return {
          source: 'agent',
          text: 'queried prometheus for cpu trends (24 h)',
          actor: AGENT,
          target: svc('prometheus').id,
          tool: 'net',
        };
      },
    ],
    [
      1,
      () => {
        toolCalls++;
        const h = pick(HOSTS);
        return {
          source: 'agent',
          text: `ran uptime on ${h.name}`,
          actor: AGENT,
          target: hostEid(h.name),
          tool: 'shell',
        };
      },
    ],
    [
      1,
      () => {
        const s = anyService();
        return { source: 'docker', text: `${where(s)} restarted`, target: s.id };
      },
    ],
    [
      2,
      () => {
        burstUntil = Date.now() + 15000;
        const film = live() < 0.5;
        return film
          ? { source: 'radarr', text: `imported ${pick(MOVIES)}`, actor: svc('radarr').id, target: svc('plex').id }
          : {
              source: 'qbittorrent',
              text: `download finished: ${pick(ISOS)}`,
              actor: svc('qbittorrent').id,
              target: 'demo:atlas/disk/cache',
            };
      },
    ],
    [
      4,
      () => {
        const c = pick(clients);
        return {
          source: 'adguard',
          text: `blocked ${pick(DOMAINS)} for ${c.label}`,
          actor: svc('adguard').id,
          target: c.id,
        };
      },
    ],
    [
      1,
      () => {
        const s = pick(services.filter((x) => x.stack));
        return {
          source: 'backup',
          text: `nightly snapshot of ${s.host.name}/${s.stack} done (${r1(0.2 + live() * 8)} GB)`,
          actor: AGENT,
          target: stackEid(s.host.name, s.stack!),
        };
      },
    ],
    [
      2,
      () => {
        const c = pick(clients.filter((x) => x.parent !== 'demo:switch'));
        const ap = devices.find((d) => d.id === c.parent)!;
        return live() < 0.6
          ? {
              source: ap.label,
              text: `${c.label} joined (${-40 - Math.floor(live() * 35)} dBm)`,
              actor: ap.id,
              target: c.id,
            }
          : { source: ap.label, text: `${c.label} roamed in from the other ap`, actor: ap.id, target: c.id };
      },
    ],
    [1, () => ({ source: 'uptime-kuma', text: `all ${probes.length + 11} monitors up`, actor: svc('uptime-kuma').id })],
    [
      1,
      () => ({
        source: 'home-assistant',
        text: pick(['front door opened', 'hallway motion detected', 'living room lights off', 'washer finished']),
        actor: svc('home-assistant').id,
      }),
    ],
    [
      1,
      () => ({
        source: 'nginx',
        text: `${(0.4 + live() * 3).toFixed(1)}k requests in the last minute`,
        target: svc('nginx').id,
      }),
    ],
    [1, () => ({ source: 'traefik', text: `renewed certificate for *.lab.example`, target: svc('traefik').id })],
    [
      1,
      () => ({
        source: 'ollama',
        text: `loaded model into VRAM (${pick(['8b', '14b', '32b'])} q4)`,
        actor: AGENT,
        target: svc('ollama').id,
      }),
    ],
  ];
  const totalW = gens.reduce((n, [w]) => n + w, 0);
  const nextEvent = (): NewEvent => {
    let r = live() * totalW;
    for (const [w, g] of gens) if ((r -= w) <= 0) return g();
    return gens[0][1]();
  };

  // A short incident every one to two minutes: something flares warn/crit for ~20 s, then recovers.
  const startAnomaly = (now: number): NewEvent => {
    const roll = live();
    const until = now + 18000 + live() * 6000;
    if (roll < 0.4) {
      const s = anyService();
      anomalies.set(s.id, {
        id: s.id,
        status: 'crit',
        until,
        recover: { source: 'docker', text: `${where(s)} healthy again`, target: s.id },
      });
      return { source: 'docker', level: 'crit', text: `${where(s)} unhealthy (health check failed 3x)`, target: s.id };
    }
    if (roll < 0.65) {
      const d = pick(disks);
      anomalies.set(d.id, {
        id: d.id,
        status: 'warn',
        until,
        recover: { source: 'smart', text: `${d.label} cooled down`, target: d.id },
      });
      return {
        source: 'smart',
        level: 'warn',
        text: `${d.label} temperature ${Math.round(d.temp.v + 18)} °C`,
        target: d.id,
      };
    }
    if (roll < 0.85) {
      const h = pick(HOSTS);
      const id = hostEid(h.name);
      anomalies.set(id, {
        id,
        status: 'warn',
        until,
        recover: { source: h.name, text: `cpu back to normal`, target: id },
      });
      return { source: h.name, level: 'warn', text: `cpu above 90% for 2 minutes`, target: id };
    }
    const p = pick(probes);
    anomalies.set(p.id, {
      id: p.id,
      status: 'crit',
      until,
      recover: { source: 'uptime-kuma', text: `${p.label} probe recovered`, target: p.id },
    });
    return { source: 'uptime-kuma', level: 'crit', text: `${p.label} probe failing (timeout)`, target: p.id };
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    id: 'demo',
    label: 'Demo lab',
    intervalMs: 2000,
    poll,
    start(emit) {
      let nextAnomaly = Date.now() + 25000 + live() * 20000; // first one soon so a short visit sees it
      const pending: Anomaly[] = [];
      const tick = () => {
        const now = Date.now();
        if (now >= nextAnomaly) {
          const ev = startAnomaly(now);
          emit(ev);
          const a = anomalies.get(ev.target!);
          if (a) pending.push(a);
          nextAnomaly = now + 60000 + live() * 60000;
        } else {
          emit(nextEvent());
        }
        for (let i = pending.length - 1; i >= 0; i--) {
          if (pending[i].until <= now) {
            emit(pending[i].recover);
            pending.splice(i, 1);
          }
        }
        timer = setTimeout(tick, 600 + live() * 2400);
      };
      timer = setTimeout(tick, 800);
    },
    stop() {
      clearTimeout(timer);
    },
  };
}
