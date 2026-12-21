// Showtime: a scripted, clearly synthetic busy-ness laid over the REAL lab, for screenshots and screen recordings.
// Off by default and only reachable with the event token (POST /api/showtime). While it runs it
//   - overrides the metrics of bodies that already exist (cpu waves, WAN surges, GPU load, streams, downloads), and
//   - plays scenes into the activity log: media requests that flow through the *arr apps to the downloader to Plex,
//     deploys, hardware transcodes, network surges, slow probes, and an agent swarm that delegates, hands work
//     to each other and reports back.
// It never touches the lab itself (read-only, like everything here), it lists itself in the sources while active,
// and it stops by itself (default 3 minutes, at most 30). Everything it adds vanishes when it ends.
import type { Entity } from '@labsky/model';
import type { AgentRegistry } from './adapters/agents.ts';
import type { NewEvent, Store } from './store.ts';

export const SOURCE_ID = 'showtime';
export const DEFAULT_SECONDS = 180;
export const MAX_SECONDS = 1800;

// ---------------------------------------------------------------------------------------------------------------
// Synthetic numbers
// ---------------------------------------------------------------------------------------------------------------
/** Small stable hash -> [0, 1): gives every body its own phase, so they do not all pulse together. */
export function hash01(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 100000) / 100000;
}

const wave = (t: number, period: number, phase: number) =>
  0.5 + 0.5 * Math.sin((2 * Math.PI * t) / period + phase * 2 * Math.PI);
/** Mostly quiet, sometimes a sharp burst: a container waking up. */
const burst = (t: number, period: number, phase: number) =>
  Math.pow(Math.max(0, Math.sin((2 * Math.PI * t) / period + phase * 2 * Math.PI)), 5);

const MB = 1e6;

/**
 * Metrics for one existing body at time `t` (seconds). Only keys the body already reports are replaced, so a body never
 * gains a bar it does not have; the few extras (streams, downloads) are decided by name and added on purpose.
 */
export function synthMetrics(e: Entity, t: number): Record<string, number> | undefined {
  const m = e.metrics ?? {};
  const p = hash01(e.id);
  const out: Record<string, number> = {};
  const name = e.label.toLowerCase();
  const has = (k: string) => m[k] !== undefined;
  switch (e.kind) {
    case 'host': {
      if (has('cpu')) out.cpu = 0.18 + 0.6 * wave(t, 21 + p * 20, p) * (0.65 + 0.35 * wave(t, 6 + p * 5, p * 3));
      if (has('rx')) out.rx = 0.2 * MB + 3 * MB * Math.pow(wave(t, 17 + p * 9, p), 3);
      if (has('tx')) out.tx = 0.1 * MB + 2 * MB * Math.pow(wave(t, 13 + p * 9, p + 0.3), 3);
      if (has('gpu')) {
        out.gpu = 0.08 + 0.82 * burst(t, 29, p);
        if (has('power')) out.power = 20 + 130 * out.gpu;
        if (has('gpuTemp')) out.gpuTemp = 46 + 30 * out.gpu;
        if (has('gpuMem')) out.gpuMem = 0.2 + 0.5 * wave(t, 41, p);
      }
      // temperatures are never faked: a real warning (a host running hot) must stay true on screen
      break;
    }
    case 'core': {
      out.rx = 0.8 * MB + 14 * MB * Math.pow(wave(t, 19, p), 4) + 1.5 * MB * wave(t, 5, p);
      out.tx = 0.3 * MB + 3 * MB * Math.pow(wave(t, 23, p + 0.4), 3);
      break;
    }
    case 'service': {
      if (/plex/.test(name)) {
        // 0..3 streams in slow shifts, a transcode while there are two or more, bandwidth to match.
        const streams = Math.floor(3.99 * wave(t, 70, p));
        out.streams = streams;
        out.transcodes = streams >= 2 ? 1 : 0;
        out.tx = streams * 1.1 * MB;
        if (has('cpu')) out.cpu = 0.05 + 0.12 * streams;
        break;
      }
      if (/sabnzbd/.test(name)) {
        const down = Math.pow(wave(t, 45, p), 2);
        out.dl = down * 28 * MB;
        out.queue = Math.round(1 + 6 * wave(t, 90, p));
        break;
      }
      if (/radarr|sonarr|prowlarr|bazarr/.test(name)) {
        out.queue = Math.round(4 * burst(t, 52, p));
        break;
      }
      // Containers: about two in three get bursts of their own, the rest stay as they really are.
      if (p < 0.65) {
        if (has('cpu')) out.cpu = 0.01 + 0.55 * burst(t, 11 + p * 30, p);
        if (has('rx')) out.rx = 0.02 * MB + 1.2 * MB * burst(t, 9 + p * 25, p + 0.2);
        if (has('tx')) out.tx = 0.02 * MB + 0.9 * MB * burst(t, 12 + p * 20, p + 0.5);
      }
      break;
    }
    default:
      return undefined;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// The cast: which real bodies the scenes can aim at
// ---------------------------------------------------------------------------------------------------------------
/** A body showtime may animate: not down or unknown, and its source is not failing. Shared by the cast and the overlay. */
function isWorking(e: Entity, failing: (source: string) => boolean): boolean {
  return e.status !== 'down' && e.status !== 'unknown' && !failing(e.source);
}

/** Entities of the real lab by what they are called; anything missing is simply not in the scenes. */
export interface Cast {
  [role: string]: string | undefined; // role -> entity id
}

const ROLES: Record<string, RegExp> = {
  plex: /plex/,
  sonarr: /sonarr/,
  radarr: /radarr/,
  prowlarr: /prowlarr/,
  sabnzbd: /sabnzbd/,
  seerr: /seerr|overseerr|jellyseerr/,
  tautulli: /tautulli/,
  ollama: /ollama/,
  honcho: /honcho-api|honcho/,
  hermes: /^hermes$|hermes-agent/,
  grafana: /grafana/,
  prometheus: /^prometheus$/,
  homeassistant: /home.?assistant/,
  scrypted: /scrypted/,
  cloudflared: /cloudflared|cloudflare/,
  dns: /technitium|pi-?hole|adguard/,
  komodo: /komodo/,
  wireguard: /wg-easy|wireguard/,
  mediacms: /^mediacms$/,
};

/**
 * Roles the lab has but could not cast, because none of those bodies is working (a dead radarr, a GPU host that is
 * down). Scenes that need one are skipped, so the log never claims activity next to a dimmed body. A role the lab
 * simply lacks is not benched: its scenes still play, they just have nothing to aim at.
 */
export function benchedRoles(entities: Entity[], cast: Cast): Set<string> {
  const real = entities.filter((e) => !e.id.startsWith(`${SOURCE_ID}:`));
  const has: Record<string, (e: Entity) => boolean> = {
    core: (e) => e.kind === 'core',
    host: (e) => e.kind === 'host',
    gpuHost: (e) => e.kind === 'host' && e.metrics?.gpu !== undefined,
  };
  for (const [role, re] of Object.entries(ROLES)) has[role] = (e) => re.test(e.label.toLowerCase());
  const out = new Set<string>();
  for (const [role, test] of Object.entries(has)) if (cast[role] === undefined && real.some(test)) out.add(role);
  return out;
}

/**
 * Pass the real lab (`store.entitiesWithout(SOURCE_ID)`) and whether a source is failing. Bodies that are down, unknown
 * or from a failing source are left out: no scene line or beam claims activity on something that is not working.
 */
export function buildCast(entities: Entity[], failing: (source: string) => boolean = () => false): Cast {
  const cast: Cast = {};
  const real = entities.filter((e) => !e.id.startsWith(`${SOURCE_ID}:`) && isWorking(e, failing));
  for (const [role, re] of Object.entries(ROLES)) {
    // services first (a moon), then anything else with that name; probes are the last resort
    const rank = (e: Entity) => (e.kind === 'service' ? 0 : e.kind === 'stack' ? 1 : e.kind === 'probe' ? 3 : 2);
    const hit = real.filter((e) => re.test(e.label.toLowerCase())).sort((a, b) => rank(a) - rank(b))[0];
    if (hit) cast[role] = hit.id;
  }
  cast.core = real.find((e) => e.kind === 'core')?.id;
  const hosts = real.filter((e) => e.kind === 'host');
  cast.host = hosts.find((e) => e.metrics?.gpu !== undefined)?.id ?? hosts[0]?.id;
  cast.gpuHost = hosts.find((e) => e.metrics?.gpu !== undefined)?.id;
  cast.jarvis = real.find((e) => e.kind === 'agent' && !e.id.startsWith('agent:showtime-'))?.id;
  return cast;
}

// ---------------------------------------------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------------------------------------------
/** An event `at` ms after the scene starts. Beams only draw when actor/target resolve to bodies that exist. */
export interface Beat {
  at: number;
  ev: NewEvent;
  /** Runs right after the event is added (the swarm uses it to flip an agent's published state). */
  after?: () => void;
}

export interface SceneCtx {
  cast: Cast;
  rnd: () => number;
  agents: AgentRegistry;
  /** Names of agents this show registered, so stop() can remove them. */
  spawned: Set<string>;
  /** Roles present but not working (see benchedRoles): scenes that pick a role at random leave these out. */
  benched?: ReadonlySet<string>;
}

const pick = <T>(rnd: () => number, xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length) % xs.length];
/** A role to talk about, never a benched one (a dead app does not get "slow" or "unhealthy, then healthy" lines). */
const pickWorking = (
  rnd: () => number,
  roles: readonly string[],
  benched?: ReadonlySet<string>,
): string | undefined => {
  const ok = benched ? roles.filter((r) => !benched.has(r)) : roles;
  return ok.length ? pick(rnd, ok) : undefined;
};
const ev = (source: string, text: string, o: Partial<NewEvent> = {}): NewEvent => ({
  source,
  level: 'info',
  text,
  ...o,
});
/** Tool classes a synthetic subagent cycles through (class only, as the real feed sends). */
const WORK_TOOLS = ['read', 'read', 'shell', 'net', 'write', 'other'] as const;
const num = (rnd: () => number, lo: number, hi: number) => Math.round(lo + rnd() * (hi - lo));

type Scene = (c: SceneCtx) => Beat[];

/** Images the deploy scene pulls, by role. */
const IMAGES: Record<string, string> = {
  sonarr: 'linuxserver/sonarr:latest',
  grafana: 'grafana/grafana:latest',
  homeassistant: 'ghcr.io/home-assistant/home-assistant:stable',
};
const MOVIES = ['a new release', 'a 4K remux', "a director's cut", 'a film from the watchlist'];
const SHOWS = ['a new episode', 'a season finale', 'a back-catalogue season'];

/** `needs`: the roles a scene is about or reported by (its line's source); it is skipped while any is benched. */
export const SCENES: { weight: number; name: string; run: Scene; needs?: readonly string[] }[] = [
  {
    name: 'stream',
    needs: ['plex', 'tautulli'],
    weight: 4,
    run: ({ cast, rnd }) => {
      const how = pick(rnd, [
        'direct play, 1080p',
        'direct play, 4k',
        'transcode, 4k → 1080p',
        'transcode, 1080p → 720p',
      ]);
      const beats: Beat[] = [
        {
          at: 0,
          ev: ev('tautulli', `stream started (${how})`, {
            target: cast.plex,
            ...(rnd() < 0.4 ? { actor: cast.core } : {}),
          }),
        },
      ];
      if (how.startsWith('transcode') && cast.gpuHost)
        beats.push({
          at: 1800,
          ev: ev('tautulli', 'hardware transcode on the GPU', { actor: cast.plex, target: cast.gpuHost }),
        });
      if (rnd() < 0.5)
        beats.push({
          at: 6000 + num(rnd, 0, 4000),
          ev: ev('tautulli', pick(rnd, ['stream paused', 'stream resumed', 'stream buffering']), { target: cast.plex }),
        });
      beats.push({ at: 14000 + num(rnd, 0, 8000), ev: ev('tautulli', 'stream ended', { target: cast.plex }) });
      return beats;
    },
  },
  {
    name: 'movie-request',
    needs: ['seerr', 'radarr', 'sabnzbd', 'plex', 'tautulli'],
    weight: 3,
    run: ({ cast, rnd }) => [
      { at: 0, ev: ev('seerr', 'new request: movie', { target: cast.seerr }) },
      { at: 1500, ev: ev('radarr', `grabbed ${pick(rnd, MOVIES)}`, { actor: cast.radarr, target: cast.sabnzbd }) },
      { at: 3500, ev: ev('sabnzbd', 'download started', { target: cast.sabnzbd }) },
      {
        at: 9000 + num(rnd, 0, 4000),
        ev: ev('sabnzbd', `download finished (${(1 + rnd() * 18).toFixed(1)} GB)`, { target: cast.sabnzbd }),
      },
      {
        at: 11000 + num(rnd, 0, 4000),
        ev: ev('radarr', 'imported 1 movie', { actor: cast.sabnzbd, target: cast.radarr }),
      },
      {
        at: 14000 + num(rnd, 0, 4000),
        ev: ev('tautulli', 'new movie added to Plex', { actor: cast.radarr, target: cast.plex }),
      },
    ],
  },
  {
    name: 'episode',
    needs: ['sonarr', 'sabnzbd', 'plex', 'tautulli'],
    weight: 3,
    run: ({ cast, rnd }) => [
      { at: 0, ev: ev('sonarr', `grabbed ${pick(rnd, SHOWS)}`, { actor: cast.sonarr, target: cast.sabnzbd }) },
      { at: 2500, ev: ev('sabnzbd', 'download started', { target: cast.sabnzbd }) },
      {
        at: 8000 + num(rnd, 0, 3000),
        ev: ev('sabnzbd', `download finished (${(0.4 + rnd() * 4).toFixed(1)} GB)`, { target: cast.sabnzbd }),
      },
      {
        at: 10000 + num(rnd, 0, 3000),
        ev: ev('sonarr', 'imported 1 episode', { actor: cast.sabnzbd, target: cast.sonarr }),
      },
      {
        at: 12500 + num(rnd, 0, 3000),
        ev: ev('tautulli', 'new episode added to Plex', { actor: cast.sonarr, target: cast.plex }),
      },
    ],
  },
  {
    name: 'wan-surge',
    needs: ['core', 'prometheus'],
    weight: 2,
    run: ({ cast, rnd }) => {
      const hi = num(rnd, 220, 780);
      return [
        { at: 0, ev: ev('prometheus-queries', `WAN download ${num(rnd, 2, 40)} → ${hi} Mb/s`, { target: cast.core }) },
        {
          at: 9000,
          ev: ev('prometheus-queries', `WAN download ${hi} → ${num(rnd, 5, 60)} Mb/s`, { target: cast.core }),
        },
      ];
    },
  },
  {
    name: 'gpu-burst',
    needs: ['gpuHost', 'prometheus'],
    weight: 2,
    run: ({ cast, rnd }) => [
      {
        at: 0,
        ev: ev('prometheus-queries', `GPU busy ${num(rnd, 1, 8)}% → ${num(rnd, 55, 96)}%`, { target: cast.gpuHost }),
      },
      {
        at: 1500,
        ev: ev('prometheus-queries', `GPU draw ${num(rnd, 18, 30)} W → ${num(rnd, 110, 170)} W`, {
          target: cast.gpuHost,
        }),
      },
      {
        at: 9000,
        ev: ev('prometheus-queries', `GPU ${num(rnd, 58, 66)}°C → ${num(rnd, 68, 78)}°C`, { target: cast.gpuHost }),
      },
    ],
  },
  {
    name: 'dns',
    needs: ['dns', 'prometheus'],
    weight: 2,
    run: ({ cast, rnd }) => [
      {
        at: 0,
        ev: ev('prometheus-queries', `DNS load ${num(rnd, 1, 4)} → ${num(rnd, 25, 60)} queries/s`, {
          target: cast.dns,
        }),
      },
    ],
  },
  {
    name: 'deploy',
    needs: ['komodo', 'host'],
    weight: 1,
    run: ({ cast, rnd, benched }) => {
      // the apps it names are picked among working ones (same draws as a plain pick when nothing is benched)
      const image = pickWorking(rnd, Object.keys(IMAGES), benched);
      const app = pickWorking(rnd, ['sonarr', 'grafana', 'prowlarr'], benched);
      const to = pickWorking(rnd, ['sonarr', 'grafana'], benched);
      const beats: Beat[] = [{ at: 0, ev: ev('komodo', 'ops: deploy started', { target: cast.komodo }) }];
      if (image)
        beats.push({
          at: 3000,
          ev: ev('docker', `pulled ${IMAGES[image]}`, { actor: cast.komodo, target: cast.host, fx: 'deploy' }),
        });
      if (app)
        beats.push({
          at: 5500,
          ev: ev('docker', `${app} recreated`, {
            actor: cast.komodo,
            target: to ? cast[to] : undefined,
            fx: 'deploy',
          }),
        });
      beats.push({
        at: 9000,
        ev: ev('komodo', 'ops: deployed', { actor: cast.komodo, target: cast.komodo, fx: 'deploy' }),
      });
      return beats;
    },
  },
  {
    name: 'slow-probe',
    needs: ['prometheus'],
    weight: 1,
    run: ({ cast, rnd, benched }) => {
      const who = pickWorking(rnd, ['plex', 'sonarr', 'radarr', 'grafana'], benched);
      if (!who) return [];
      return [
        {
          at: 0,
          ev: ev('prometheus-queries', `${who} slow: ${num(rnd, 800, 2400)} ms`, { level: 'warn', target: cast[who] }),
        },
        { at: 8000, ev: ev('prometheus-queries', `${who} back to normal`, { target: cast[who] }) },
      ];
    },
  },
  {
    // A critical moment: the target goes supernova, then comes back.
    name: 'incident',
    weight: 1,
    run: ({ cast, rnd, benched }) => {
      const who = pickWorking(rnd, ['plex', 'sonarr', 'radarr', 'ollama'], benched);
      if (!who) return [];
      return [
        { at: 0, ev: ev('docker', `${who} unhealthy`, { level: 'crit', target: cast[who] }) },
        { at: 9000, ev: ev('docker', `${who} healthy`, { target: cast[who] }) },
      ];
    },
  },
  {
    name: 'home',
    needs: ['scrypted', 'homeassistant'],
    weight: 1,
    run: ({ cast, rnd }) => [
      {
        at: 0,
        ev: ev('scrypted', pick(rnd, ['motion: driveway', 'motion: front door', 'doorbell pressed']), {
          target: cast.scrypted,
        }),
      },
      {
        at: 1200,
        ev: ev('home-assistant', pick(rnd, ['light.porch on', 'light.hallway on', 'binary_sensor.front_door open']), {
          actor: cast.scrypted,
          target: cast.homeassistant,
        }),
      },
    ],
  },
  {
    name: 'mover',
    needs: ['host'],
    weight: 1,
    run: ({ cast, rnd }) => [
      { at: 0, ev: ev('unraid', 'mover started: cache to array', { target: cast.host }) },
      {
        at: 12000 + num(rnd, 0, 4000),
        ev: ev('unraid', `mover finished (${num(rnd, 3, 25)}m)`, { target: cast.host }),
      },
    ],
  },
  {
    name: 'backup',
    needs: ['host'],
    weight: 1,
    run: ({ cast, rnd }) => [
      { at: 0, ev: ev('cron', `nightly backup finished (${num(rnd, 12, 70)} GB)`, { target: cast.host }) },
    ],
  },
  {
    name: 'container-cpu',
    needs: ['prometheus'],
    weight: 2,
    run: ({ cast, rnd, benched }) => {
      const who = pickWorking(rnd, ['ollama', 'hermes', 'honcho', 'plex', 'grafana'], benched);
      if (!who) return [];
      return [
        {
          at: 0,
          ev: ev('prometheus-queries', `${who} CPU ${num(rnd, 2, 9)}% → ${num(rnd, 90, 240)}%`, { target: cast[who] }),
        },
      ];
    },
  },
];

/** Agent swarm: the headline scene. Names are fixed vocabulary, never anything from real work. */
const ROLE_NAMES = ['scout', 'builder', 'reviewer', 'tester', 'archivist'] as const;
const TASK: Record<(typeof ROLE_NAMES)[number], string> = {
  scout: 'surveying the stack',
  builder: 'drafting a change',
  reviewer: 'reviewing the diff',
  tester: 'running the checks',
  archivist: 'writing it up',
};

export const swarmScene: Scene = ({ cast, rnd, agents, spawned }) => {
  const jarvis = cast.jarvis;
  if (!jarvis) return [];
  const n = 3 + Math.floor(rnd() * 3);
  const crew = ROLE_NAMES.slice(0, n);
  const ttl = 70;
  const beats: Beat[] = [];
  const id = (name: string) => `agent:showtime-${name}`;
  for (const name of crew) {
    // working from the start: the crew strip shows the dot and a run constellation grows until the report back
    agents.upsert({ name: `showtime-${name}`, parent: jarvis, label: name, ttl, state: 'working' });
    spawned.add(`showtime-${name}`);
  }
  // Bodies need a poll to exist before their first beam: start the choreography a little later.
  const base = 2200;
  beats.push({
    at: base - 200,
    ev: ev('jarvis', `delegating to ${n} subagents`, { actor: jarvis, target: cast.hermes }),
  });
  crew.forEach((name, i) =>
    beats.push({ at: base + i * 700, ev: ev('jarvis', `${name}: ${TASK[name]}`, { actor: jarvis, target: id(name) }) }),
  );
  // Everyone does a little work on real services...
  const targets = [cast.prometheus, cast.grafana, cast.komodo, cast.plex, cast.sonarr, cast.homeassistant].filter(
    Boolean,
  ) as string[];
  const verbs = ['queried', 'inspected', 'read the config of', 'checked'];
  for (let round = 0; round < 3; round++) {
    crew.forEach((name, i) => {
      if (!targets.length) return;
      beats.push({
        at: base + 5000 + round * 6500 + i * 900 + num(rnd, 0, 600),
        ev: ev('jarvis', `${name} ${pick(rnd, verbs)} a service`, {
          actor: id(name),
          target: pick(rnd, targets),
          tool: pick(rnd, WORK_TOOLS),
        }),
      });
    });
  }
  // A longer run per subagent, varied by class, so each leaves a constellation behind when it reports back.
  crew.forEach((name, i) => {
    const calls = 6 + Math.floor(rnd() * 4);
    for (let k = 0; k < calls; k++)
      beats.push({
        at: base + 2500 + k * 2600 + i * 450 + num(rnd, 0, 400),
        ev: ev('jarvis', `${name} ${pick(rnd, verbs)} a service`, {
          actor: id(name),
          target: targets.length ? pick(rnd, targets) : undefined,
          tool: pick(rnd, WORK_TOOLS),
        }),
      });
  });
  // ...and talk to each other: findings go forward along the crew.
  for (let i = 0; i + 1 < crew.length; i++) {
    beats.push({
      at: base + 12000 + i * 3500,
      ev: ev('jarvis', `${crew[i]} handed findings to ${crew[i + 1]}`, {
        actor: id(crew[i]),
        target: id(crew[i + 1]),
        tool: 'agent',
      }),
    });
  }
  if (crew.length >= 3)
    beats.push({
      at: base + 24000,
      ev: ev('jarvis', `${crew[2]} sent feedback to ${crew[1]}`, {
        actor: id(crew[2]),
        target: id(crew[1]),
        tool: 'agent',
      }),
    });
  // Reports back, one by one.
  crew.forEach((name, i) =>
    beats.push({
      at: base + 30000 + i * 1500,
      ev: ev('jarvis', `${name} reported back`, { actor: id(name), target: jarvis, tool: 'agent' }),
      after: () =>
        void agents.upsert({ name: `showtime-${name}`, parent: jarvis, label: name, ttl: 40, state: 'idle' }),
    }),
  );
  beats.push({
    at: base + 30000 + crew.length * 1500 + 600,
    ev: ev('jarvis', 'all subagents finished', { actor: jarvis, target: cast.hermes }),
  });
  return beats;
};

/** Profiles talking: the main agent asks a specialist, who answers. */
const SPECIALISTS = [
  { name: 'homelab', ask: 'asked homelab to check the stack', answer: 'homelab answered', work: 'komodo' as const },
  {
    name: 'coder',
    ask: 'asked coder to run the test suite',
    answer: 'coder reported a green build',
    work: 'hermes' as const,
  },
  { name: 'career', ask: 'asked career to refresh the shortlist', answer: 'career finished', work: 'honcho' as const },
];

export const profileScene: Scene = ({ cast, rnd, agents, spawned }) => {
  const jarvis = cast.jarvis;
  if (!jarvis) return [];
  const s = pick(rnd, SPECIALISTS);
  const name = `showtime-${s.name}`;
  agents.upsert({ name, parent: jarvis, label: s.name, ttl: 40 });
  spawned.add(name);
  const id = `agent:${name}`;
  return [
    { at: 2200, ev: ev('jarvis', s.ask, { actor: jarvis, target: id }) },
    { at: 4500, ev: ev('jarvis', `${s.name} working`, { actor: id, target: cast[s.work], tool: 'read' }) },
    { at: 8000, ev: ev('jarvis', `${s.name} working`, { actor: id, target: cast[s.work], tool: 'shell' }) },
    { at: 12000, ev: ev('jarvis', s.answer, { actor: id, target: jarvis }) },
  ];
};

const ALL_SCENES = [
  ...SCENES,
  { name: 'swarm', weight: 3, run: swarmScene },
  { name: 'profile', weight: 3, run: profileScene },
];

export function pickScene(rnd: () => number): { name: string; run: Scene; needs?: readonly string[] } {
  const total = ALL_SCENES.reduce((n, s) => n + s.weight, 0);
  let r = rnd() * total;
  for (const s of ALL_SCENES) {
    r -= s.weight;
    if (r <= 0) return s;
  }
  return ALL_SCENES[0];
}

// ---------------------------------------------------------------------------------------------------------------
// The director
// ---------------------------------------------------------------------------------------------------------------
export interface ShowtimeDeps {
  store: Store;
  agents: AgentRegistry;
  /** Poll the agents adapter now, so a fresh body exists before its first beam. */
  wakeAgents?: () => void;
  now?: () => number;
  rnd?: () => number;
  /** Test hook: when false, no timer is created and the caller drives `tick()`. */
  timer?: boolean;
}

export interface ShowtimeStatus {
  active: boolean;
  secondsLeft?: number;
  intensity?: number;
}

const TICK_MS = 250;
const OVERLAY_EVERY = 4; // ticks: the numbers move every second, the scenes are timed to the quarter second

export class Showtime {
  private deps: ShowtimeDeps;
  private now: () => number;
  private rnd: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private endsAt = 0;
  private intensity = 1;
  private t0 = 0;
  private queue: { due: number; ev: NewEvent; after?: () => void }[] = [];
  private nextScene = 0;
  private ticks = 0;
  private spawned = new Set<string>();

  private failing = (source: string) => this.deps.store.getSource(source)?.ok === false;

  constructor(deps: ShowtimeDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.rnd = deps.rnd ?? Math.random;
  }

  status(): ShowtimeStatus {
    if (!this.running) return { active: false };
    return {
      active: true,
      secondsLeft: Math.max(0, Math.round((this.endsAt - this.now()) / 1000)),
      intensity: this.intensity,
    };
  }

  start(seconds = DEFAULT_SECONDS, intensity = 1): ShowtimeStatus {
    const s = Number.isFinite(seconds) ? Math.min(MAX_SECONDS, Math.max(10, seconds)) : DEFAULT_SECONDS;
    this.intensity = Number.isFinite(intensity) ? Math.min(3, Math.max(0.3, intensity)) : 1;
    const wasActive = this.running;
    this.endsAt = this.now() + s * 1000;
    if (!wasActive) {
      this.t0 = this.now();
      this.nextScene = this.now() + 500;
      this.ticks = 0;
      this.queue = [];
      this.running = true;
      if (this.deps.timer !== false) this.timer = setInterval(() => this.tick(), TICK_MS);
    }
    this.tick();
    return this.status();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    this.endsAt = 0;
    this.queue = [];
    for (const name of this.spawned) this.deps.agents.remove(name);
    this.spawned.clear();
    this.deps.store.applyResult(SOURCE_ID, [], []);
    this.deps.store.dropSource(SOURCE_ID);
    this.deps.wakeAgents?.();
  }

  /** One step of the show; public so tests can drive it with a fake clock. */
  tick(): void {
    if (!this.running) return;
    const now = this.now();
    if (now >= this.endsAt) return this.stop();
    const store = this.deps.store;

    // Scenes
    if (now >= this.nextScene) {
      const lab = store.entitiesWithout(SOURCE_ID);
      const cast = buildCast(lab, this.failing);
      const benched = benchedRoles(lab, cast);
      const scene = pickScene(this.rnd);
      if (!scene.needs?.some((r) => benched.has(r)))
        for (const b of scene.run({ cast, rnd: this.rnd, agents: this.deps.agents, spawned: this.spawned, benched }))
          this.queue.push({ due: now + b.at, ev: b.ev, after: b.after });
      if (this.spawned.size) this.deps.wakeAgents?.();
      this.nextScene = now + (1200 + this.rnd() * 2600) / this.intensity;
    }
    const ready = this.queue.filter((q) => q.due <= now).sort((a, b) => a.due - b.due);
    if (ready.length) {
      this.queue = this.queue.filter((q) => q.due > now);
      for (const q of ready) {
        store.addEvent(q.ev);
        q.after?.();
      }
    }

    // Numbers + source chip, once a second
    if (this.ticks++ % OVERLAY_EVERY === 0) this.overlay((now - this.t0) / 1000, now);
  }

  private overlay(t: number, now: number): void {
    const store = this.deps.store;
    const out: Entity[] = [];
    // The lab as the real sources see it: a body they stop reporting goes away, it is not kept alive by this overlay.
    for (const e of store.entitiesWithout(SOURCE_ID)) {
      // A dead or unreachable body, or one from a failing source, stays exactly as it is (dim, still numbers, its own
      // source): no fake activity on something that is not working.
      if (!isWorking(e, this.failing)) continue;
      const metrics = synthMetrics(e, t);
      if (!metrics) continue;
      // Same id, kind, label and keys as the real body, so the stitcher folds this into it. Registered first, so these
      // numbers win over the real ones. It carries the real merged status: as a strong member, an `ok` here would hide
      // a weak source's `unknown`.
      out.push({
        id: e.id,
        kind: e.kind,
        label: e.label,
        status: e.status,
        source: SOURCE_ID,
        ...(e.keys ? { keys: e.keys } : {}),
        metrics,
      });
    }
    store.applyResult(SOURCE_ID, out, []);
    store.setSource({ id: SOURCE_ID, label: 'Showtime (synthetic data)', ok: true, lastOk: now });
  }
}
