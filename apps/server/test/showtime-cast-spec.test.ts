// Spec tests: Showtime scenes only cast bodies that are really working. A body that is down or unknown, or whose
// source is failing (ok === false), never appears as an event actor/target or in a scene line; warn/crit bodies still
// work. A working namesake of lower rank stands in. In a live run the cast is rebuilt from the real lab (without the
// show's own overlay) whenever a scene starts, so it follows status changes mid-show. Fixtures are generic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity, LabEvent, Status } from '@labsky/model';
import { AgentRegistry } from '../src/adapters/agents.ts';
import { SCENES, Showtime, buildCast, profileScene, swarmScene } from '../src/showtime.ts';
import type { NewEvent } from '../src/store.ts';
import { Store } from '../src/store.ts';

const e = (o: Partial<Entity> & Pick<Entity, 'id' | 'kind' | 'label'>): Entity => ({
  status: 'ok',
  source: 'docker',
  ...o,
});

/** Seeded Lehmer generator: every run of a test sees the same sequence. */
function lcg(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}

const ALL_SCENES = [...SCENES, { name: 'swarm', run: swarmScene }, { name: 'profile', run: profileScene }];

// ---------------------------------------------------------------------------------------------------------------
// buildCast (pure)
// ---------------------------------------------------------------------------------------------------------------
test('cast: down and unknown bodies are never cast, ok/warn/crit ones are, for every kind', () => {
  const kinds: Entity['kind'][] = ['service', 'stack', 'device', 'probe', 'host'];
  const statuses: [Status, boolean][] = [
    ['ok', true],
    ['warn', true],
    ['crit', true],
    ['down', false],
    ['unknown', false],
  ];
  for (const kind of kinds) {
    for (const [status, castable] of statuses) {
      const cast = buildCast([e({ id: `x:${kind}`, kind, label: 'sonarr', status })]);
      assert.equal(cast.sonarr, castable ? `x:${kind}` : undefined, `${kind} ${status}`);
    }
  }
});

test('cast: bodies of a failing source are never cast; other sources are untouched', () => {
  const lab = [
    e({ id: 'docker:alpha/grafana', kind: 'service', label: 'grafana' }),
    e({ id: 'node:alpha/grafana-probe', kind: 'probe', label: 'grafana', source: 'probe' }),
    e({ id: 'node:alpha/plex', kind: 'service', label: 'plex', source: 'node' }),
    e({ id: 'docker:alpha/sabnzbd', kind: 'service', label: 'sabnzbd', status: 'warn' }),
  ];
  const asked = new Set<string>();
  const failing = (s: string) => {
    asked.add(s);
    return s === 'docker';
  };
  const cast = buildCast(lab, failing);
  assert.equal(cast.grafana, 'node:alpha/grafana-probe', 'the probe from a healthy source stands in');
  assert.equal(cast.plex, 'node:alpha/plex');
  assert.equal(cast.sabnzbd, undefined, 'warn but from a failing source: not cast');
  assert.ok(asked.has('docker') && asked.has('node'), `failing() is asked by source id: ${[...asked]}`);
  // the default predicate treats every source as healthy
  assert.equal(buildCast(lab).grafana, 'docker:alpha/grafana');
  assert.equal(buildCast(lab).sabnzbd, 'docker:alpha/sabnzbd');
});

test('cast: the rank ladder service > stack > other > probe, skipping excluded rungs', () => {
  const svc = (status: Status) => e({ id: 'docker:alpha/radarr', kind: 'service', label: 'radarr', status });
  const stack = (status: Status) => e({ id: 'docker:alpha/stack-radarr', kind: 'stack', label: 'radarr', status });
  const dev = (status: Status) =>
    e({ id: 'net:radarr-box', kind: 'device', label: 'radarr-box', source: 'net', status });
  const probe = (status: Status) => e({ id: 'probe:radarr', kind: 'probe', label: 'radarr', source: 'probe', status });
  // listed worst-rank first, so a "first match wins" implementation would fail
  const lab = (s: Status, st: Status, d: Status, p: Status) => [probe(p), dev(d), stack(st), svc(s)];
  assert.equal(buildCast(lab('ok', 'ok', 'ok', 'ok')).radarr, 'docker:alpha/radarr', 'service first');
  assert.equal(buildCast(lab('crit', 'ok', 'ok', 'ok')).radarr, 'docker:alpha/radarr', 'a crit service still wins');
  assert.equal(buildCast(lab('down', 'ok', 'ok', 'ok')).radarr, 'docker:alpha/stack-radarr', 'then the stack');
  assert.equal(buildCast(lab('down', 'unknown', 'ok', 'ok')).radarr, 'net:radarr-box', 'then another kind');
  assert.equal(buildCast(lab('unknown', 'down', 'down', 'warn')).radarr, 'probe:radarr', 'the probe last');
  assert.equal(buildCast(lab('down', 'down', 'unknown', 'down')).radarr, undefined, 'nobody working: nobody cast');
  // failing sources fall down the ladder the same way
  assert.equal(
    buildCast(lab('ok', 'ok', 'ok', 'ok'), (s) => s === 'docker').radarr,
    'net:radarr-box',
    'service and stack of a failing source are skipped',
  );
  assert.equal(
    buildCast(lab('ok', 'ok', 'down', 'ok'), (s) => s === 'docker').radarr,
    'probe:radarr',
    'only the probe of a healthy source is left',
  );
});

test('cast: host and gpuHost only use working hosts', () => {
  const alpha = (o: Partial<Entity> = {}) =>
    e({ id: 'docker:alpha', kind: 'host', label: 'alpha', metrics: { cpu: 0.1 }, ...o });
  const beta = (o: Partial<Entity> = {}) =>
    e({ id: 'node:beta', kind: 'host', label: 'beta', source: 'node', metrics: { cpu: 0.1, gpu: 0.2 }, ...o });
  const gamma = (o: Partial<Entity> = {}) =>
    e({ id: 'node:gamma', kind: 'host', label: 'gamma', source: 'node2', metrics: { cpu: 0.1, gpu: 0.1 }, ...o });

  let c = buildCast([alpha(), beta(), gamma()]);
  assert.equal(c.gpuHost, 'node:beta', 'the first working host with a gpu');
  assert.equal(c.host, 'node:beta', 'host prefers the gpu host over an earlier plain one');

  c = buildCast([alpha(), beta({ status: 'down' }), gamma()]);
  assert.equal(c.gpuHost, 'node:gamma', 'a dead gpu host is skipped for the next working one');
  assert.equal(c.host, 'node:gamma');

  c = buildCast([alpha(), beta(), gamma()], (s) => s === 'node');
  assert.equal(c.gpuHost, 'node:gamma', 'a gpu host of a failing source is skipped');

  c = buildCast([alpha(), beta({ status: 'unknown' }), gamma({ status: 'down' })]);
  assert.equal(c.gpuHost, undefined, 'no working gpu host: no gpuHost');
  assert.equal(c.host, 'docker:alpha', 'host falls back to the first working host');

  c = buildCast([alpha({ status: 'down' }), beta({ metrics: { cpu: 0.1 } }), gamma({ status: 'down' })]);
  assert.equal(c.host, 'node:beta', 'the first WORKING host, not the first host');
  assert.equal(c.gpuHost, undefined);

  c = buildCast([alpha({ status: 'down' }), beta({ status: 'unknown' })], (s) => s === 'node2');
  assert.equal(c.host, undefined, 'no working host at all');
  assert.equal(c.gpuHost, undefined);

  c = buildCast([alpha(), beta({ status: 'crit' })]);
  assert.equal(c.gpuHost, 'node:beta', 'a crit gpu host is still working');
  assert.equal(c.host, 'node:beta');
});

test('cast: core and the main agent follow the same rule; showtime bodies are never cast', () => {
  const lab = [
    e({ id: 'prom:core', kind: 'core', label: 'gateway', status: 'down' }),
    e({ id: 'agent:main', kind: 'agent', label: 'main', source: 'agents', status: 'unknown' }),
    e({ id: 'agent:second', kind: 'agent', label: 'second', source: 'agents' }),
    e({ id: 'showtime:grafana', kind: 'service', label: 'grafana', source: 'showtime' }),
  ];
  const c = buildCast(lab);
  assert.equal(c.core, undefined, 'a down core is not cast');
  assert.equal(c.jarvis, 'agent:second', 'the first WORKING agent leads');
  assert.equal(c.grafana, undefined, "showtime's own bodies are not the lab");
  assert.equal(buildCast(lab, (s) => s === 'agents').jarvis, undefined, 'agents of a failing source are not cast');
  // without a working agent there is no swarm/profile scene at all
  const noLead = buildCast(lab.slice(0, 2));
  for (const run of [swarmScene, profileScene]) {
    const agents = new AgentRegistry();
    const spawned = new Set<string>();
    assert.deepEqual(run({ cast: noLead, rnd: lcg(3), agents, spawned }), []);
    assert.equal(spawned.size, 0, 'nobody spawned under a dead lead');
  }
});

test('cast: buildCast does not change the entities it is given', () => {
  const lab = [
    e({ id: 'docker:alpha', kind: 'host', label: 'alpha', status: 'down', metrics: { gpu: 0.1 } }),
    e({ id: 'docker:alpha/plex', kind: 'service', label: 'plex', status: 'unknown' }),
    e({ id: 'probe:plex', kind: 'probe', label: 'plex', source: 'probe' }),
  ];
  const before = structuredClone(lab);
  buildCast(lab, (s) => s === 'probe');
  assert.deepEqual(lab, before);
});

test('scenes: no beat of any scene aims at an excluded body, over many seeds', () => {
  const excluded = new Set<string>();
  const lab: Entity[] = [];
  // every role name, each as a dead service, an unknown stack and a probe of a failing source; one working generic
  for (const name of ['plex', 'sonarr', 'radarr', 'prowlarr', 'sabnzbd', 'seerr', 'tautulli', 'ollama', 'honcho']) {
    lab.push(e({ id: `docker:alpha/${name}`, kind: 'service', label: name, status: 'down' }));
    lab.push(e({ id: `docker:alpha/stack-${name}`, kind: 'stack', label: name, status: 'unknown' }));
    lab.push(e({ id: `probe:${name}`, kind: 'probe', label: name, source: 'probe' }));
    excluded.add(`docker:alpha/${name}`).add(`docker:alpha/stack-${name}`).add(`probe:${name}`);
  }
  for (const name of ['hermes', 'grafana', 'prometheus', 'home-assistant', 'scrypted', 'pihole', 'komodo']) {
    lab.push(e({ id: `node:${name}`, kind: 'service', label: name, source: 'node', status: 'crit' }));
  }
  lab.push(e({ id: 'docker:alpha', kind: 'host', label: 'alpha', status: 'down', metrics: { gpu: 0.4 } }));
  lab.push(e({ id: 'node:beta', kind: 'host', label: 'beta', source: 'node', metrics: { cpu: 0.1 } }));
  lab.push(e({ id: 'prom:core', kind: 'core', label: 'gateway', source: 'probe' }));
  lab.push(e({ id: 'agent:main', kind: 'agent', label: 'main', source: 'agents' }));
  excluded.add('docker:alpha').add('prom:core');
  const cast = buildCast(lab, (s) => s === 'probe');
  for (const [role, id] of Object.entries(cast)) {
    assert.ok(!id || !excluded.has(id), `role ${role} cast as excluded ${id}`);
  }
  assert.equal(cast.host, 'node:beta');
  assert.equal(cast.grafana, 'node:grafana', 'crit bodies stay in the cast');
  let aimedAtWorking = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const rnd = lcg(seed);
    for (const scene of ALL_SCENES) {
      for (const b of scene.run({ cast, rnd, agents: new AgentRegistry(), spawned: new Set() })) {
        for (const id of [b.ev.actor, b.ev.target]) {
          assert.ok(!id || !excluded.has(id), `${scene.name} (seed ${seed}) aims at excluded ${id}: ${b.ev.text}`);
          if (id?.startsWith('node:')) aimedAtWorking++;
        }
      }
    }
  }
  assert.ok(aimedAtWorking > 0, 'scenes still aim at the working bodies');
});

// ---------------------------------------------------------------------------------------------------------------
// Live runs
// ---------------------------------------------------------------------------------------------------------------
interface Fired {
  ev: LabEvent;
  input: NewEvent;
  /** Clock time the scene that queued this beat started (the moment its cast was built). */
  start: number;
  at: number;
}

const ORDER = ['showtime', 'docker', 'node', 'arr', 'probe', 'agents'];

/**
 * A live show over a store with a fake clock. Every event is attributed to the tick its scene started: beats due
 * later sit in the show's queue right after that tick; beats due at once fire within it.
 */
function liveShow(seed: number) {
  let now = 1_000_000;
  const store = new Store('lab', ORDER);
  const st = new Showtime({
    store,
    agents: new AgentRegistry([], () => now),
    now: () => now,
    rnd: lcg(seed),
    timer: false,
  });
  const started = new WeakMap<object, number>();
  const fired: Fired[] = [];
  const addEvent = store.addEvent.bind(store);
  store.addEvent = (input: NewEvent) => {
    const ev = addEvent(input);
    fired.push({ ev, input, start: started.get(input) ?? now, at: now });
    return ev;
  };
  const queue = () => {
    const q = (st as unknown as { queue: unknown }).queue;
    assert.ok(Array.isArray(q), 'test harness: Showtime keeps its pending beats in `queue`');
    return q as { ev: object }[];
  };
  return {
    store,
    st,
    fired,
    now: () => now,
    run(ms: number, each?: () => void) {
      for (let i = 0; i < ms / 250; i++) {
        each?.();
        now += 250;
        st.tick();
        for (const q of queue()) if (!started.has(q.ev)) started.set(q.ev, now);
        store.flush();
      }
    },
  };
}

const aims = (f: Fired, id: string) => f.ev.actor === id || f.ev.target === id;

/** A generic lab with every role the scenes use, on two hosts and four sources. */
function labFor(o: { radarr?: Status; alpha?: Status; plexOnNode?: Status } = {}) {
  return {
    docker: [
      e({
        id: 'docker:alpha',
        kind: 'host',
        label: 'alpha',
        status: o.alpha ?? 'ok',
        keys: ['host:alpha'],
        metrics: { cpu: 0.1, gpu: 0.05, power: 30 },
      }),
      ...['radarr', 'sonarr', 'sabnzbd', 'seerr', 'grafana', 'komodo', 'prometheus', 'ollama', 'hermes', 'honcho'].map(
        (name) =>
          e({
            id: `docker:alpha/${name}`,
            kind: 'service',
            label: name,
            parent: 'docker:alpha',
            status: name === 'radarr' ? (o.radarr ?? 'ok') : 'ok',
            keys: [`svc:${name}`],
            metrics: { cpu: 0.01 },
          }),
      ),
    ],
    node: [
      e({ id: 'node:beta', kind: 'host', label: 'beta', source: 'node', metrics: { cpu: 0.2 } }),
      e({
        id: 'node:beta/plex',
        kind: 'service',
        label: 'plex',
        source: 'node',
        parent: 'node:beta',
        status: o.plexOnNode ?? 'ok',
        metrics: { cpu: 0.01 },
      }),
      e({ id: 'node:beta/home-assistant', kind: 'service', label: 'home-assistant', source: 'node' }),
      e({ id: 'node:beta/scrypted', kind: 'service', label: 'scrypted', source: 'node' }),
    ],
    probe: [
      e({ id: 'probe:radarr', kind: 'probe', label: 'radarr', source: 'probe' }),
      e({ id: 'probe:gateway', kind: 'core', label: 'gateway', source: 'probe' }),
    ],
    agents: [e({ id: 'agent:main', kind: 'agent', label: 'main', source: 'agents' })],
  };
}

function load(store: Store, lab: ReturnType<typeof labFor>) {
  for (const [source, ents] of Object.entries(lab)) store.applyResult(source, ents);
}

test('live: a body that goes down mid-show is not targeted by scenes started afterwards, and is again once it recovers', () => {
  const h = liveShow(11);
  load(h.store, labFor());
  h.st.start(1800, 3);
  h.run(120_000);
  const down = h.now();
  load(h.store, labFor({ radarr: 'down' }));
  h.run(180_000);
  const up = h.now();
  load(h.store, labFor());
  h.run(180_000);
  h.st.stop();

  const before = h.fired.filter((f) => f.start <= down);
  const during = h.fired.filter((f) => f.start > down && f.start <= up);
  const after = h.fired.filter((f) => f.start > up);
  const R = 'docker:alpha/radarr';
  assert.ok(
    before.some((f) => aims(f, R)),
    'non-vacuous: radarr is aimed at while it works',
  );
  const bad = during.filter((f) => aims(f, R));
  assert.deepEqual(
    bad.map((f) => `${f.ev.text} (scene at +${f.start - down} ms)`),
    [],
    'no scene started while radarr is down aims at it',
  );
  assert.ok(
    during.some((f) => aims(f, 'probe:radarr')),
    'the working probe namesake stands in',
  );
  assert.ok(
    after.some((f) => aims(f, R)),
    'radarr is a target again after it recovers',
  );
  assert.ok(!after.some((f) => aims(f, 'probe:radarr')), 'and the service outranks the probe again');
});

test('live: an unknown or failing gpu host stops being host/gpuHost; a plain working host takes host', () => {
  const h = liveShow(23);
  load(h.store, labFor());
  h.st.start(1800, 3);
  h.run(120_000);
  const t1 = h.now();
  load(h.store, labFor({ alpha: 'unknown' }));
  h.run(150_000);
  const t2 = h.now();
  load(h.store, labFor());
  h.store.setSource({ id: 'docker', label: 'docker', ok: false, error: 'timeout' });
  h.run(150_000);
  const t3 = h.now();
  h.store.setSource({ id: 'docker', label: 'docker', ok: true });
  h.run(150_000);
  h.st.stop();

  const A = 'docker:alpha';
  const gpuLines = (fs: Fired[]) => fs.filter((f) => /GPU/.test(f.ev.text));
  assert.ok(
    h.fired.some((f) => f.start <= t1 && aims(f, A)),
    'non-vacuous: alpha is aimed at while it works',
  );
  for (const [from, to, why] of [
    [t1, t2, 'unknown'],
    [t2, t3, 'its source failing'],
  ] as const) {
    const win = h.fired.filter((f) => f.start > from && f.start <= to);
    assert.deepEqual(
      win.filter((f) => aims(f, A)).map((f) => f.ev.text),
      [],
      `alpha (${why}) is not aimed at`,
    );
    assert.ok(
      win.some((f) => aims(f, 'node:beta') && /mover|backup|pulled/.test(f.ev.text)),
      `beta takes over as host while alpha is ${why}`,
    );
    assert.ok(
      gpuLines(win).every((f) => f.ev.target === undefined || f.ev.target !== A),
      'GPU lines aim at no dead gpu host',
    );
  }
  assert.ok(
    h.fired.some((f) => f.start > t3 && aims(f, A) && /GPU/.test(f.ev.text)),
    'alpha is the gpu host again once its source recovers',
  );
});

test('live: a source that starts failing mid-show takes its bodies out of the cast; ok:true or no status keeps them', () => {
  const h = liveShow(37);
  load(h.store, labFor());
  // node reports ok, probe and agents have no source status at all: all castable
  h.store.setSource({ id: 'node', label: 'node', ok: true });
  h.st.start(1800, 3);
  h.run(150_000);
  const fail = h.now();
  h.store.setSource({ id: 'node', label: 'node', ok: false, error: 'timeout' });
  h.run(180_000);
  const ok = h.now();
  h.store.setSource({ id: 'node', label: 'node', ok: true });
  h.run(150_000);
  h.st.stop();

  const nodeIds = labFor().node.map((x) => x.id);
  const aimsNode = (f: Fired) => nodeIds.some((id) => aims(f, id));
  assert.ok(
    h.fired.some((f) => f.start <= fail && aimsNode(f)),
    'node bodies are aimed at while node is ok',
  );
  assert.ok(
    h.fired.some((f) => aims(f, 'probe:gateway') || f.input.actor === 'agent:main'),
    'bodies of a source with no status are cast',
  );
  assert.deepEqual(
    h.fired.filter((f) => f.start > fail && f.start <= ok && aimsNode(f)).map((f) => f.ev.text),
    [],
    'no scene started while node fails aims at its bodies',
  );
  assert.ok(
    h.fired.some((f) => f.start > ok && aimsNode(f)),
    'node bodies are cast again after it recovers',
  );
});

test('live: warn and crit bodies keep being cast', () => {
  for (const status of ['warn', 'crit'] as Status[]) {
    const h = liveShow(41);
    load(h.store, labFor({ radarr: status, alpha: status, plexOnNode: status }));
    h.st.start(1800, 3);
    h.run(240_000);
    h.st.stop();
    for (const id of ['docker:alpha/radarr', 'docker:alpha', 'node:beta/plex']) {
      assert.ok(
        h.fired.some((f) => aims(f, id)),
        `${status} ${id} is still aimed at`,
      );
    }
    assert.ok(!h.fired.some((f) => aims(f, 'probe:radarr')), `a ${status} service is not replaced by its probe`);
  }
});

test('live: under constant flapping, every beam aims at a body that was working when its scene started', () => {
  const h = liveShow(97);
  const rnd = lcg(1234); // separate stream: the lab's flapping does not shift the show's own choices
  type State = { radarr: Status; alpha: Status; plex: Status; node: boolean; probe: boolean };
  const timeline: { t: number; s: State }[] = [];
  const pickStatus = (): Status => (['ok', 'warn', 'crit', 'down', 'unknown'] as Status[])[Math.floor(rnd() * 5)];
  const apply = () => {
    const s: State = {
      radarr: pickStatus(),
      alpha: pickStatus(),
      plex: pickStatus(),
      node: rnd() < 0.3,
      probe: rnd() < 0.3,
    };
    load(h.store, labFor({ radarr: s.radarr, alpha: s.alpha, plexOnNode: s.plex }));
    h.store.setSource({ id: 'node', label: 'node', ok: !s.node });
    h.store.setSource({ id: 'probe', label: 'probe', ok: !s.probe });
    timeline.push({ t: h.now(), s });
  };
  apply();
  h.st.start(1800, 3);
  let nextFlip = h.now();
  h.run(600_000, () => {
    // flip at irregular moments, often between two overlay refreshes (every 4 ticks)
    if (h.now() >= nextFlip) {
      apply();
      nextFlip = h.now() + 250 * (1 + Math.floor(rnd() * 12));
    }
  });
  h.st.stop();

  const stateAt = (t: number) => {
    let s = timeline[0].s;
    for (const x of timeline) if (x.t < t) s = x.s;
    return s;
  };
  const dead = (st: Status) => st === 'down' || st === 'unknown';
  const excluded = (id: string, s: State): boolean => {
    if (id === 'docker:alpha/radarr') return dead(s.radarr);
    if (id === 'docker:alpha') return dead(s.alpha);
    if (id === 'node:beta/plex') return dead(s.plex) || s.node;
    if (id.startsWith('node:')) return s.node;
    if (id.startsWith('probe:')) return s.probe;
    return false;
  };
  const bad: string[] = [];
  let checked = 0;
  for (const f of h.fired) {
    const s = stateAt(f.start);
    for (const id of [f.ev.actor, f.ev.target]) {
      if (!id) continue;
      checked++;
      if (excluded(id, s)) bad.push(`${id} <- "${f.ev.text}" scene@${f.start} state=${JSON.stringify(s)}`);
    }
  }
  assert.ok(checked > 500, `non-vacuous: ${checked} beams checked`);
  assert.deepEqual(bad.slice(0, 10), [], `${bad.length} beams aimed at a body not working when its scene started`);
});

test('live: the cast follows merged bodies: a dead strong member wins, a failing weak member does not matter', () => {
  const run = (o: { strong: Status; weak: Status; failing?: string }) => {
    const h = liveShow(59);
    const lab = labFor({ radarr: o.strong });
    load(h.store, lab);
    h.store.applyResult('arr', [
      e({
        id: 'arr:radarr',
        kind: 'service',
        label: 'radarr',
        source: 'arr',
        weak: true,
        status: o.weak,
        keys: ['svc:radarr'],
      }),
    ]);
    h.store.applyResult(
      'probe',
      lab.probe.filter((x) => x.id !== 'probe:radarr'),
    );
    if (o.failing) h.store.setSource({ id: o.failing, label: o.failing, ok: false, error: 'timeout' });
    h.st.start(1800, 3);
    h.run(240_000);
    h.st.stop();
    return h.fired.filter((f) => aims(f, 'docker:alpha/radarr') || f.input.actor === 'arr:radarr').length;
  };
  assert.ok(run({ strong: 'ok', weak: 'down' }) > 0, 'a weak down member does not hide a working app');
  assert.ok(run({ strong: 'ok', weak: 'ok', failing: 'arr' }) > 0, 'a failing weak source does not hide it');
  assert.equal(run({ strong: 'down', weak: 'ok' }), 0, 'a dead container is not revived by a weak ok member');
  assert.equal(run({ strong: 'ok', weak: 'ok', failing: 'docker' }), 0, 'the primary source failing hides it');
});

test('live: the overlay still leaves dead and failing-source bodies alone while scenes run', () => {
  const h = liveShow(71);
  load(h.store, labFor({ radarr: 'down', alpha: 'unknown' }));
  h.store.setSource({ id: 'node', label: 'node', ok: false, error: 'timeout' });
  const real = new Store('lab', ORDER);
  load(real, labFor({ radarr: 'down', alpha: 'unknown' }));
  h.st.start(1800, 3);
  h.run(30_000);
  const get = (s: Store, id: string) => s.snapshot().entities.find((x) => x.id === id);
  for (const id of ['docker:alpha/radarr', 'docker:alpha', 'node:beta', 'node:beta/plex']) {
    assert.deepEqual(get(h.store, id), get(real, id), `${id} exactly as it really is`);
    assert.notEqual(get(h.store, id)?.source, 'showtime', `${id} keeps its own source`);
  }
  assert.equal(get(h.store, 'docker:alpha/sonarr')?.source, 'showtime', 'working bodies are overlaid');
  assert.ok(get(h.store, 'docker:alpha/sabnzbd')?.metrics?.dl !== undefined, 'with synthetic numbers');
  h.st.stop();
});

// ---------------------------------------------------------------------------------------------------------------
// Scene lines
// ---------------------------------------------------------------------------------------------------------------
test('live: no scene line names a body that is not working (text or source)', () => {
  const h = liveShow(5);
  // radarr exists only as a dead container: no namesake can stand in
  const lab = labFor({ radarr: 'down' });
  load(h.store, { ...lab, probe: lab.probe.filter((x) => x.id !== 'probe:radarr') });
  h.st.start(1800, 3);
  h.run(600_000);
  h.st.stop();
  const lines = h.fired.filter((f) => /radarr/i.test(f.ev.text) || f.ev.source === 'radarr');
  assert.deepEqual(
    [...new Set(lines.map((f) => `[${f.ev.source}] ${f.ev.text.replace(/\d+/g, 'N')}`))],
    [],
    'lines claiming activity on a dead radarr',
  );
});
