// Spec-driven regression tests for the showtime overlay: synthetic numbers on top of the real lab must never hide
// what the real sources say (bodies that went away, statuses, dead bodies, failing sources).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity, SourceStatus, Status } from '@labsky/model';
import { AgentRegistry } from '../src/adapters/agents.ts';
import { Showtime, hash01 } from '../src/showtime.ts';
import { Store } from '../src/store.ts';

const ORDER = ['showtime', 'docker', 'arr', 'node'];
const STATUSES: Status[] = ['ok', 'warn', 'crit', 'down', 'unknown'];

const e = (o: Partial<Entity> & Pick<Entity, 'id' | 'kind' | 'label'>): Entity => ({
  status: 'ok',
  source: 'docker',
  ...o,
});

/**
 * Two stores fed the same real data: `live` runs a show, `real` never does. Whatever the show does, `real` is what the
 * lab looks like without it.
 */
function harness() {
  let now = 1_000_000;
  const live = new Store('lab', ORDER);
  const real = new Store('lab', ORDER);
  const st = new Showtime({
    store: live,
    agents: new AgentRegistry([], () => now),
    now: () => now,
    rnd: () => 0.5,
    timer: false,
  });
  return {
    live,
    real,
    st,
    apply(source: string, ents: Entity[]) {
      live.applyResult(source, ents);
      real.applyResult(source, ents);
    },
    setSource(s: SourceStatus) {
      live.setSource(s);
      real.setSource(s);
    },
    run(ms: number) {
      for (let i = 0; i < ms / 250; i++) {
        now += 250;
        st.tick();
        live.flush();
      }
    },
    get: (store: Store, id: string) => store.snapshot().entities.find((x) => x.id === id),
  };
}

// Fixture ids for generic containers are picked by their hash: below 0.65 they are overlaid (when they report
// cpu/rx/tx). Guard the choice so a changed hash cannot quietly make these tests vacuous.
const GENERIC = 'docker:alpha/queue';
const HOST = 'docker:alpha';
test('overlay fixtures: the generic ids chosen are ones the overlay touches', () => {
  assert.ok(hash01(GENERIC) < 0.65, `hash01(${GENERIC}) = ${hash01(GENERIC)}`);
});

const HOST_E = e({
  id: HOST,
  kind: 'host',
  label: 'alpha',
  keys: ['host:alpha'],
  metrics: { cpu: 0.02, rx: 5, tx: 5 },
});
const PLEX = e({
  id: 'docker:alpha/plex',
  kind: 'service',
  label: 'plex',
  parent: HOST,
  metrics: { cpu: 0, mem: 0.1 },
});
const SAB = e({ id: 'docker:alpha/sab', kind: 'service', label: 'sabnzbd', parent: HOST, metrics: { cpu: 0 } });
const QUEUE = e({ id: GENERIC, kind: 'service', label: 'queue', parent: HOST, metrics: { cpu: 0.001, rx: 1, tx: 1 } });
const BETA = e({ id: 'node:beta', kind: 'host', label: 'beta', source: 'node', metrics: { cpu: 0.03 } });
const WIDGET = e({
  id: 'arr:widget',
  kind: 'service',
  label: 'radarr',
  source: 'arr',
  weak: true,
  keys: ['svc:widget'],
  metrics: { queue: 0 },
});

test('overlay: bodies the real sources stop reporting disappear within ~1 s (services, hosts, weak-only)', () => {
  const h = harness();
  h.apply('docker', [HOST_E, PLEX, SAB, QUEUE]);
  h.apply('node', [BETA]);
  h.apply('arr', [WIDGET]);
  h.st.start(120);
  h.run(3000);
  // non-vacuous: every one of these is being overlaid right now
  for (const id of [HOST, PLEX.id, SAB.id, GENERIC, BETA.id, WIDGET.id]) {
    assert.equal(h.get(h.live, id)?.source, 'showtime', `${id} is overlaid before it goes away`);
  }

  h.apply('docker', [HOST_E, PLEX]); // the downloader and a generic container are removed
  h.apply('node', []); // a whole host goes away
  h.apply('arr', []); // a weak-only body goes away
  h.run(1000);
  for (const id of [SAB.id, GENERIC, BETA.id, WIDGET.id]) {
    assert.equal(h.get(h.live, id), undefined, `${id} is not kept alive by the overlay`);
  }
  assert.ok(h.get(h.live, PLEX.id), 'bodies still reported stay');

  h.apply('docker', []); // the docker host and everything on it
  h.run(1000);
  assert.equal(h.get(h.live, HOST), undefined, 'a removed host is not kept alive');
  assert.equal(h.get(h.live, PLEX.id), undefined);
  assert.deepEqual(
    h.live.snapshot().entities.map((x) => x.id),
    [],
    'nothing left that the real sources do not report',
  );
  h.st.stop();
});

test('overlay: a removed body is sent to clients as a removal while the show runs', () => {
  const h = harness();
  h.apply('docker', [HOST_E, PLEX, SAB]);
  h.st.start(120);
  h.run(2000);
  assert.equal(h.get(h.live, PLEX.id)?.source, 'showtime');
  const removed: string[] = [];
  const unsub = h.live.subscribe((f) => removed.push(...(f.delta.remove ?? [])));
  h.apply('docker', [HOST_E, SAB]); // run() flushes after every tick
  h.run(1000);
  unsub();
  assert.ok(removed.includes(PLEX.id), `plex removal sent (got ${JSON.stringify(removed)})`);
  assert.equal(h.get(h.live, PLEX.id), undefined);
  h.st.stop();
});

/** Every status a real source can report, for strong-only, weak-only and mixed strong+weak bodies. */
function statusMatrix(): { docker: Entity[]; arr: Entity[]; ids: string[] } {
  const docker: Entity[] = [];
  const arr: Entity[] = [];
  const ids: string[] = [];
  for (const s of STATUSES) {
    // strong only: a plex container (always overlaid when healthy)
    const id = `docker:alpha/plex-${s}`;
    docker.push(e({ id, kind: 'service', label: `plex ${s}`, status: s, metrics: { cpu: 0.01 } }));
    ids.push(id);
    // strong only: a host with cpu
    const hid = `docker:host-${s}`;
    docker.push(e({ id: hid, kind: 'host', label: `host ${s}`, status: s, metrics: { cpu: 0.01 } }));
    ids.push(hid);
    // weak only: an *arr app with no container (always overlaid when healthy)
    const wid = `arr:sonarr-${s}`;
    arr.push(e({ id: wid, kind: 'service', label: `sonarr ${s}`, source: 'arr', status: s, weak: true }));
    ids.push(wid);
    // mixed: a strong container plus a weak app, sharing a key, every combination
    for (const w of STATUSES) {
      const sid = `docker:alpha/radarr-${s}-${w}`;
      const key = `svc:radarr-${s}-${w}`;
      docker.push(e({ id: sid, kind: 'service', label: `radarr ${s} ${w}`, status: s, keys: [key] }));
      arr.push(
        e({
          id: `arr:radarr-${s}-${w}`,
          kind: 'service',
          label: 'radarr',
          source: 'arr',
          status: w,
          weak: true,
          keys: [key],
        }),
      );
      ids.push(sid);
    }
    // weak only, two weak members merged
    for (const w of STATUSES) {
      const key = `svc:weakpair-${s}-${w}`;
      const a = `arr:pair-${s}-${w}-a`;
      arr.push(
        e({ id: a, kind: 'service', label: `radarr pair ${s}`, source: 'arr', status: s, weak: true, keys: [key] }),
      );
      arr.push(
        e({
          id: `arr:pair-${s}-${w}-b`,
          kind: 'service',
          label: 'radarr',
          source: 'arr',
          status: w,
          weak: true,
          keys: [key],
        }),
      );
      ids.push(a);
    }
  }
  return { docker, arr, ids };
}

test('overlay: the displayed status of every body equals its status without the show', () => {
  const h = harness();
  const m = statusMatrix();
  h.apply('docker', m.docker);
  h.apply('arr', m.arr);
  const without = new Map(h.real.snapshot().entities.map((x) => [x.id, x.status]));
  for (const id of m.ids) assert.ok(without.has(id), `fixture ${id} is a body of its own`);
  // the matrix really has every status on display, so a status-changing overlay cannot hide in it
  for (const s of STATUSES) assert.ok([...without.values()].includes(s), `some body shows ${s}`);

  h.st.start(120);
  let overlaid = 0;
  for (let step = 0; step < 6; step++) {
    h.run(500);
    const snap = h.live.snapshot().entities;
    assert.equal(snap.length, without.size, 'same bodies, no extra ones');
    for (const x of snap) {
      assert.equal(x.status, without.get(x.id), `${x.id}: status during the show`);
      if (x.source === 'showtime') overlaid++;
    }
  }
  assert.ok(overlaid > 0, 'the show did overlay some of these bodies');
  // healthy ones of each shape are overlaid (mixed strong-ok + weak-unknown groups keep this non-vacuous);
  // an unknown body is left as it really is, like a down one
  assert.equal(h.get(h.live, 'arr:sonarr-unknown')?.source, 'arr', 'weak-only unknown is not overlaid');
  assert.equal(h.get(h.live, 'docker:alpha/radarr-ok-unknown')?.source, 'showtime', 'mixed ok+unknown is overlaid');
  assert.equal(h.get(h.live, 'arr:sonarr-unknown')?.status, 'unknown', 'weak-only unknown is not turned ok');
  assert.equal(h.get(h.live, 'docker:alpha/radarr-ok-unknown')?.status, 'ok');
  assert.equal(h.get(h.live, 'docker:alpha/radarr-ok-crit')?.status, 'crit');
  h.st.stop();
});

test('overlay: a status that changes mid-show is shown as the real one within ~1 s', () => {
  const h = harness();
  const plex = (status: Status) => e({ ...PLEX, status });
  const weak = (status: Status) => e({ ...WIDGET, status });
  h.apply('docker', [HOST_E, plex('warn')]);
  h.apply('arr', [weak('unknown')]);
  h.st.start(120);
  h.run(2000);
  for (const [next, w] of [
    ['ok', 'ok'],
    ['crit', 'warn'],
    ['ok', 'unknown'],
    ['unknown', 'ok'],
    ['warn', 'crit'],
    ['ok', 'ok'],
  ] as [Status, Status][]) {
    h.apply('docker', [HOST_E, plex(next)]);
    h.apply('arr', [weak(w)]);
    h.run(1250);
    for (const id of [PLEX.id, WIDGET.id, HOST]) {
      assert.equal(h.get(h.live, id)?.status, h.get(h.real, id)?.status, `${id} after -> ${next}/${w}`);
    }
  }
  h.st.stop();
});

test('overlay: down bodies are left exactly as they really are', () => {
  const h = harness();
  const deadPlex = e({ ...PLEX, status: 'down', metrics: { cpu: 0, mem: 0.1 } });
  const deadHost = e({
    id: 'docker:gamma',
    kind: 'host',
    label: 'gamma',
    status: 'down',
    metrics: { cpu: 0.4, rx: 7, tx: 9 },
  });
  const deadSab = e({ ...SAB, status: 'down' });
  const deadQueue = e({ ...QUEUE, status: 'down' });
  // a weak down app alone, and a strong down container merged with a weak ok app
  const weakDown = e({ ...WIDGET, status: 'down' });
  const mixed = e({
    id: 'docker:alpha/sonarr',
    kind: 'service',
    label: 'sonarr',
    status: 'down',
    keys: ['svc:sonarr'],
  });
  const mixedWeak = e({
    id: 'arr:sonarr',
    kind: 'service',
    label: 'sonarr',
    source: 'arr',
    status: 'ok',
    weak: true,
    keys: ['svc:sonarr'],
    metrics: { queue: 2 },
  });
  h.apply('docker', [HOST_E, deadPlex, deadHost, deadSab, deadQueue, mixed]);
  h.apply('arr', [weakDown, mixedWeak]);
  h.st.start(120);
  h.run(3000);
  assert.equal(h.get(h.live, HOST)?.source, 'showtime', 'the show is overlaying the live host');
  for (const id of [deadPlex.id, deadHost.id, deadSab.id, deadQueue.id, weakDown.id, mixed.id]) {
    assert.deepEqual(h.get(h.live, id), h.get(h.real, id), `${id}: exactly as it really is`);
    assert.notEqual(h.get(h.live, id)?.source, 'showtime', `${id}: keeps its real source`);
  }

  // a body that dies mid-show goes back to its real self within ~1 s
  h.apply('docker', [HOST_E, PLEX, deadHost, deadSab, deadQueue, mixed]);
  h.run(2000);
  assert.equal(h.get(h.live, PLEX.id)?.source, 'showtime', 'plex alive again: overlaid');
  h.apply('docker', [HOST_E, deadPlex, deadHost, deadSab, deadQueue, mixed]);
  h.run(1000);
  assert.deepEqual(h.get(h.live, PLEX.id), h.get(h.real, PLEX.id), 'plex died mid-show: real again');
  h.st.stop();
});

test('overlay: bodies of a failing source keep their real numbers and their own source', () => {
  const h = harness();
  const plexOnNode = e({ id: 'node:beta/plex', kind: 'service', label: 'plex', source: 'node', metrics: { cpu: 0.2 } });
  h.apply('docker', [HOST_E, PLEX]);
  h.apply('node', [BETA, plexOnNode]);
  h.setSource({ id: 'docker', label: 'docker', ok: true });
  h.setSource({ id: 'node', label: 'node', ok: false, error: 'timeout' });
  h.st.start(120);
  h.run(3000);
  assert.equal(h.get(h.live, HOST)?.source, 'showtime', 'healthy source: overlaid');
  for (const id of [BETA.id, plexOnNode.id]) {
    assert.deepEqual(h.get(h.live, id), h.get(h.real, id), `${id}: exactly as it really is`);
    assert.equal(h.get(h.live, id)?.source, 'node');
  }

  // the source recovers: overlaid again; it fails mid-show: real again within ~1 s
  h.setSource({ id: 'node', label: 'node', ok: true });
  h.run(2000);
  assert.equal(h.get(h.live, BETA.id)?.source, 'showtime', 'recovered source: overlaid');
  h.setSource({ id: 'docker', label: 'docker', ok: false, error: 'refused' });
  h.run(1000);
  for (const id of [HOST, PLEX.id]) {
    assert.deepEqual(h.get(h.live, id), h.get(h.real, id), `${id}: failing mid-show, back to real`);
    assert.equal(h.get(h.live, id)?.source, 'docker');
  }
  h.st.stop();
});

test('overlay: healthy live bodies get synthetic numbers on one body each', () => {
  const h = harness();
  // plex also seen by a weak source under a shared key: still one body
  const plexKeyed = e({ ...PLEX, keys: ['svc:plex'] });
  const plexWeak = e({
    id: 'arr:plex',
    kind: 'service',
    label: 'plex',
    source: 'arr',
    weak: true,
    keys: ['svc:plex'],
    metrics: { cpu: 0.9 },
  });
  h.apply('docker', [HOST_E, plexKeyed, SAB, QUEUE]);
  h.apply('arr', [plexWeak, WIDGET]);
  h.apply('node', [BETA]);
  const realIds = h.real.snapshot().entities.map((x) => x.id);
  h.st.start(120);
  const cpu = { host: new Set<number>(), beta: new Set<number>(), queue: new Set<number>() };
  for (let i = 0; i < 40; i++) {
    h.run(1000);
    const snap = h.live.snapshot().entities;
    const ids = snap.map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length, 'no duplicate ids');
    assert.deepEqual([...ids].sort(), [...realIds].sort(), 'the same bodies as without the show');
    cpu.host.add(h.get(h.live, HOST)!.metrics!.cpu);
    cpu.beta.add(h.get(h.live, BETA.id)!.metrics!.cpu);
    cpu.queue.add(h.get(h.live, GENERIC)!.metrics!.cpu);
  }
  const plex = h.get(h.live, PLEX.id)!;
  assert.ok(plex.metrics?.streams !== undefined, 'plex gets streams');
  assert.equal(h.get(h.real, PLEX.id)!.metrics?.streams, undefined, 'which it does not really have');
  assert.equal(h.get(h.live, 'arr:plex'), undefined, 'the weak member stays folded into plex');
  assert.ok(h.get(h.live, SAB.id)!.metrics?.dl !== undefined, 'sabnzbd gets dl');
  assert.ok(h.get(h.live, WIDGET.id)!.metrics?.queue !== undefined, 'a weak-only *arr app gets a queue');
  assert.ok(cpu.host.size > 5, `docker host cpu moves (${cpu.host.size} values)`);
  assert.ok(cpu.beta.size > 5, `node host cpu moves (${cpu.beta.size} values)`);
  assert.ok(cpu.queue.size > 1, `generic container cpu moves (${cpu.queue.size} values)`);
  assert.equal(h.get(h.live, HOST)!.metrics!.rx === 5, false, 'host rx is synthetic');
  h.st.stop();
});

test('store: entitiesWithout(source) is the merged view without that source and does not touch the store', () => {
  const store = new Store('lab', ['showtime', 'docker', 'arr']);
  store.applyResult('docker', [HOST_E, e({ ...PLEX, keys: ['svc:plex'] })]);
  store.applyResult('arr', [
    e({
      id: 'arr:plex',
      kind: 'service',
      label: 'plex',
      source: 'arr',
      weak: true,
      keys: ['svc:plex'],
      metrics: { q: 1 },
    }),
  ]);
  const baseline = store.snapshot().entities;
  // a source that owns an extra body and overrides numbers of an existing one
  store.applyResult('showtime', [
    e({ id: HOST, kind: 'host', label: 'alpha', source: 'showtime', keys: ['host:alpha'], metrics: { cpu: 0.9 } }),
    e({ id: 'showtime:extra', kind: 'service', label: 'extra', source: 'showtime' }),
  ]);
  store.flush();
  const snapBefore = structuredClone(store.snapshot());
  assert.equal(snapBefore.entities.find((x) => x.id === HOST)!.metrics!.cpu, 0.9, 'the store shows the override');

  const without = store.entitiesWithout('showtime');
  const byId = new Map(without.map((x) => [x.id, x]));
  assert.equal(byId.has('showtime:extra'), false, "the source's own bodies are gone");
  assert.equal(byId.get(HOST)!.metrics!.cpu, 0.02, 'real numbers');
  assert.equal(byId.get(HOST)!.source, 'docker');
  assert.equal(byId.has('arr:plex'), false, 'still merged');
  assert.deepEqual(byId.get(PLEX.id)!.metrics, { cpu: 0, mem: 0.1, q: 1 }, 'merged metrics');
  assert.deepEqual(
    without.map((x) => x.id).sort(),
    baseline.map((x) => x.id).sort(),
    'the same bodies as before the source reported',
  );
  assert.deepEqual(
    store
      .entitiesWithout('nobody')
      .map((x) => x.id)
      .sort(),
    snapBefore.entities.map((x) => x.id).sort(),
    'an unknown source removes nothing',
  );

  // the store's own view is untouched
  assert.deepEqual(store.snapshot(), snapBefore, 'snapshot unchanged');
  assert.equal(store.flush(), null, 'nothing queued for clients');
});

test('store: entitiesWithout(source) returns copies, so a caller changing them cannot change the store', () => {
  const store = new Store('lab', ['showtime', 'docker']);
  store.applyResult('docker', [structuredClone(HOST_E)]);
  store.applyResult('showtime', [
    e({ id: HOST, kind: 'host', label: 'alpha', source: 'showtime', keys: ['host:alpha'], metrics: { cpu: 0.9 } }),
  ]);
  const before = structuredClone(store.snapshot().entities);
  const host = store.entitiesWithout('showtime').find((x) => x.id === HOST)!;
  host.metrics!.cpu = 0.5;
  host.status = 'crit';
  assert.deepEqual(store.snapshot().entities, before, 'snapshot unchanged');
  const again = store.entitiesWithout('showtime').find((x) => x.id === HOST)!;
  assert.equal(again.status, 'ok', 'real status');
  assert.equal(again.metrics!.cpu, 0.02, 'real numbers, not what the last caller wrote');
  store.applyResult('showtime', []); // view rebuilt from the raw data
  assert.equal(store.snapshot().entities.find((x) => x.id === HOST)!.metrics!.cpu, 0.02, 'raw data intact');
});

test('overlay: after stop() the snapshot is the real lab again', () => {
  const h = harness();
  const m = statusMatrix();
  h.apply('docker', [HOST_E, PLEX, SAB, QUEUE, ...m.docker]);
  h.apply('arr', [WIDGET, ...m.arr]);
  h.apply('node', [BETA]);
  h.setSource({ id: 'node', label: 'node', ok: false, error: 'timeout' });
  h.st.start(120);
  h.run(5000);
  assert.notDeepEqual(h.live.snapshot().entities, h.real.snapshot().entities, 'the show changed something');
  h.st.stop();
  assert.deepEqual(h.live.snapshot().entities, h.real.snapshot().entities, 'every body back to the real one');
  assert.deepEqual(h.live.snapshot().sources, h.real.snapshot().sources, 'no showtime source left');
  h.live.flush();
  h.run(2000); // ticks after stop do nothing
  assert.deepEqual(h.live.snapshot().entities, h.real.snapshot().entities);
});
