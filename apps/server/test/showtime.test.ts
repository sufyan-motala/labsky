import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import { AgentRegistry } from '../src/adapters/agents.ts';
import { mulberry32 } from '../src/adapters/demo.ts';
import { createApp } from '../src/http.ts';
import { SCENES, Showtime, buildCast, hash01, profileScene, swarmScene, synthMetrics } from '../src/showtime.ts';
import { Store } from '../src/store.ts';

const e = (o: Partial<Entity> & Pick<Entity, 'id' | 'kind' | 'label'>): Entity => ({
  status: 'ok',
  source: 'docker',
  ...o,
});
const LAB: Entity[] = [
  e({
    id: 'docker:orion',
    kind: 'host',
    label: 'orion',
    keys: ['host:orion'],
    metrics: { cpu: 0.02, rx: 5, tx: 5, gpu: 0, power: 20, mem: 0.5 },
  }),
  e({
    id: 'docker:orion/plex',
    kind: 'service',
    label: 'binhex-plex',
    parent: 'docker:orion',
    keys: ['svc:binhex-plex'],
    metrics: { cpu: 0, mem: 0.01 },
  }),
  e({ id: 'docker:orion/sabnzbd', kind: 'service', label: 'sabnzbd', parent: 'docker:orion', metrics: { cpu: 0 } }),
  e({ id: 'docker:orion/radarr', kind: 'service', label: 'radarr', parent: 'docker:orion' }),
  e({ id: 'docker:orion/sonarr', kind: 'service', label: 'sonarr', parent: 'docker:orion' }),
  e({ id: 'docker:orion/seerr', kind: 'service', label: 'seerr', parent: 'docker:orion' }),
  e({ id: 'docker:orion/hermes', kind: 'service', label: 'hermes', parent: 'docker:orion' }),
  e({ id: 'prom:core', kind: 'core', label: 'UDM-Pro', keys: ['core'] }),
  e({ id: 'agent:jarvis', kind: 'agent', label: 'jarvis', source: 'agents', keys: ['agent:jarvis'] }),
];

test('showtime: numbers are deterministic, bounded and only replace keys the body has', () => {
  assert.equal(hash01('x'), hash01('x'));
  assert.notEqual(hash01('x'), hash01('y'));
  const host = synthMetrics(LAB[0], 12.5)!;
  assert.deepEqual(host, synthMetrics(LAB[0], 12.5));
  assert.ok(host.cpu >= 0 && host.cpu <= 1);
  assert.ok(host.gpu >= 0 && host.gpu <= 1 && host.power >= 20);
  assert.equal(host.mem, undefined, 'memory is left as it really is');
  assert.equal(synthMetrics(e({ id: 'h2', kind: 'host', label: 'x', metrics: { mem: 0.4 } }), 3), undefined);
  const plex = synthMetrics(LAB[1], 100)!;
  assert.ok(plex.streams >= 0 && plex.streams <= 3 && plex.tx >= 0);
  assert.ok(synthMetrics(LAB[2], 50)!.dl >= 0);
  assert.equal(synthMetrics(LAB[7], 5)!.rx > 0, true);
  assert.equal(synthMetrics(LAB[8], 5), undefined, 'agents and disks are untouched');
});

test('showtime: the cast finds real bodies by name and ignores its own agents', () => {
  const cast = buildCast([...LAB, e({ id: 'agent:showtime-scout', kind: 'agent', label: 'scout' })]);
  assert.equal(cast.plex, 'docker:orion/plex');
  assert.equal(cast.radarr, 'docker:orion/radarr');
  assert.equal(cast.core, 'prom:core');
  assert.equal(cast.gpuHost, 'docker:orion');
  assert.equal(cast.jarvis, 'agent:jarvis');
  assert.equal(buildCast([]).plex, undefined);
});

test('showtime: every scene makes valid lines, with a full cast and with none', () => {
  const rnd = (() => {
    let s = 7;
    return () => (s = (s * 48271) % 2147483647) / 2147483647;
  })();
  for (const cast of [buildCast(LAB), {}]) {
    for (const scene of [...SCENES, { name: 'swarm', run: swarmScene }, { name: 'profile', run: profileScene }]) {
      const agents = new AgentRegistry();
      for (const b of scene.run({ cast, rnd, agents, spawned: new Set() })) {
        assert.ok(b.at >= 0 && b.at < 60_000, `${scene.name}: beat time`);
        assert.ok(b.ev.text.length >= 1 && b.ev.text.length <= 300, `${scene.name}: text`);
        assert.ok(['info', 'warn', 'crit'].includes(b.ev.level ?? 'info'));
        assert.doesNotMatch(b.ev.text, /undefined|NaN/, `${scene.name}: ${b.ev.text}`);
      }
    }
  }
});

test('showtime: the swarm registers short-lived agents under the main one and talks between them', () => {
  const agents = new AgentRegistry();
  const spawned = new Set<string>();
  const beats = swarmScene({ cast: buildCast(LAB), rnd: () => 0.5, agents, spawned });
  assert.ok(spawned.size >= 3);
  const names = agents.specs().map((a) => a.name);
  for (const n of spawned) assert.ok(names.includes(n));
  assert.equal(agents.specs()[0].parent, 'key:agent:jarvis');
  assert.ok(
    beats.some((b) => b.ev.actor?.startsWith('agent:showtime-') && b.ev.target?.startsWith('agent:showtime-')),
    'agent to agent',
  );
  assert.ok(
    beats.some((b) => b.ev.actor?.startsWith('agent:showtime-') && b.ev.target === 'agent:jarvis'),
    'reports back',
  );
  assert.deepEqual(
    swarmScene({ cast: {}, rnd: () => 0.5, agents: new AgentRegistry(), spawned: new Set() }),
    [],
    'no main agent, no swarm',
  );
});

test('showtime: swarm events carry a tool class, subagents start working and go idle on their report', () => {
  const agents = new AgentRegistry();
  let seed = 11;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const beats = swarmScene({ cast: buildCast(LAB), rnd, agents, spawned: new Set() });
  const fromCrew = beats.filter((b) => b.ev.actor?.startsWith('agent:showtime-') && b.ev.target !== 'agent:jarvis');
  assert.ok(fromCrew.length >= 12, 'long runs for constellations');
  for (const b of fromCrew) assert.ok(['read', 'write', 'shell', 'net', 'agent', 'other'].includes(b.ev.tool ?? ''));
  assert.ok(new Set(fromCrew.map((b) => b.ev.tool)).size >= 3, 'varied classes');
  const name = agents.specs()[0].name;
  assert.equal(agents.stateOf(name), 'working');
  const back = beats.filter((b) => b.after);
  assert.ok(back.length >= 3);
  for (const b of back) b.after?.();
  assert.equal(agents.stateOf(name), 'idle');
  assert.equal(agents.specs()[0].parent, 'key:agent:jarvis', 'the report keeps the subagent under its parent');
  assert.equal(agents.specs()[0].label, 'scout');
});

test('showtime: a run plays scenes, overlays numbers on real bodies, and leaves nothing behind', () => {
  let now = 1_000_000;
  const store = new Store('lab', ['showtime', 'docker', 'agents']);
  store.applyResult(
    'docker',
    LAB.filter((x) => x.source === 'docker'),
  );
  store.applyResult(
    'agents',
    LAB.filter((x) => x.source === 'agents'),
  );
  const agents = new AgentRegistry([], () => now);
  // Seeded: with no agents poll here, swarm/profile beams lose their (not yet existing) actor, so an unlucky
  // Math.random draw of mostly swarm/profile or target-only scenes left no beam at all (~0.4% of runs).
  const st = new Showtime({ store, agents, now: () => now, rnd: mulberry32(1), timer: false });
  assert.deepEqual(st.status(), { active: false });
  const before = store.snapshot();
  assert.equal(before.entities.find((x) => x.id === 'docker:orion')!.metrics!.cpu, 0.02);

  st.start(120, 2);
  assert.equal(st.status().active, true);
  const overlaid = new Set<number>();
  for (let i = 0; i < 4 * 90; i++) {
    now += 250;
    st.tick();
    store.flush();
    const orion = store.snapshot().entities.find((x) => x.id === 'docker:orion')!;
    overlaid.add(Math.round(orion.metrics!.cpu * 50));
    if (i === 40) assert.ok(store.snapshot().sources.some((s) => s.id === 'showtime'));
  }
  const mid = store.snapshot();
  assert.ok(mid.events.length >= 15, `events: ${mid.events.length}`);
  assert.ok(overlaid.size > 5, 'cpu moves over time');
  assert.equal(mid.entities.filter((x) => x.id === 'docker:orion').length, 1, 'same body, not a second one');
  assert.ok(mid.entities.find((x) => x.id === 'docker:orion/plex')!.metrics!.streams !== undefined);
  assert.ok(
    mid.events.some((x) => x.actor && x.target),
    'at least one beam',
  );

  now += 60_000;
  st.tick(); // past the end: stops itself
  assert.equal(st.status().active, false);
  const after = store.snapshot();
  assert.equal(
    after.sources.some((s) => s.id === 'showtime'),
    false,
  );
  assert.equal(after.entities.find((x) => x.id === 'docker:orion')!.metrics!.cpu, 0.02, 'real numbers are back');
  assert.equal(after.entities.find((x) => x.id === 'docker:orion/plex')!.metrics!.streams, undefined);
  now += 400_000;
  assert.deepEqual(agents.specs(), [], 'its agents are gone');
});

test('showtime: the overlay never hides the real state of the lab', () => {
  let now = 1_000_000;
  const store = new Store('lab', ['showtime', 'docker', 'arr', 'node']);
  const sab = e({ id: 'docker:orion/sab', kind: 'service', label: 'sabnzbd', parent: 'docker:orion' });
  store.applyResult('docker', [LAB[0], LAB[1], sab]);
  // a dead *arr app with no container of its own: a weak `down`, and a weak `unknown`
  store.applyResult('arr', [
    e({ id: 'arr:radarr', kind: 'service', label: 'radarr', source: 'arr', status: 'down', weak: true }),
    e({ id: 'arr:sonarr', kind: 'service', label: 'sonarr', source: 'arr', status: 'unknown', weak: true }),
  ]);
  store.applyResult('node', [e({ id: 'node:pi', kind: 'host', label: 'pi', source: 'node', metrics: { cpu: 0.3 } })]);
  store.setSource({ id: 'node', label: 'node', ok: false, error: 'timeout' });
  const st = new Showtime({
    store,
    agents: new AgentRegistry([], () => now),
    now: () => now,
    rnd: () => 0.5,
    timer: false,
  });
  const run = (ms: number) => {
    for (let i = 0; i < ms / 250; i++) {
      now += 250;
      st.tick();
    }
  };
  const get = (id: string) => store.snapshot().entities.find((x) => x.id === id);
  st.start(120);
  run(3000);
  assert.ok(get('docker:orion/plex')!.metrics!.streams !== undefined, 'live bodies are overlaid');
  assert.equal(get('docker:orion/plex')!.source, 'showtime');
  const radarr = get('arr:radarr')!;
  assert.equal(radarr.status, 'down', 'a weak down stays down');
  assert.equal(radarr.metrics?.queue, undefined, 'a dead app gets no synthetic queue');
  assert.equal(radarr.source, 'arr');
  assert.equal(get('arr:sonarr')!.status, 'unknown', 'a weak unknown is not turned ok');
  assert.equal(get('arr:sonarr')!.metrics?.queue, undefined, 'an unreachable app gets no synthetic queue');
  assert.equal(get('arr:sonarr')!.source, 'arr');
  const pi = get('node:pi')!;
  assert.equal(pi.source, 'node', 'a failing source keeps its bodies (so the page dims them)');
  assert.equal(pi.metrics!.cpu, 0.3, 'and their real numbers');

  assert.ok(get('docker:orion/sab')!.metrics!.dl !== undefined, 'the downloader is overlaid');
  store.applyResult('docker', [LAB[0], LAB[1]]); // the downloader container is removed mid-show
  run(1000);
  assert.equal(get('docker:orion/sab'), undefined, 'a removed body is not kept alive by the overlay');
  st.stop();
});

test('http: agents and showtime need the token; agents come and go; showtime starts and stops', async () => {
  const store = new Store('lab', ['showtime', 'docker']);
  const agents = new AgentRegistry();
  const showtime = new Showtime({ store, agents, timer: false });
  const woke: string[] = [];
  const mk = (token: string) =>
    createApp({
      store,
      poller: { wake() {}, wakeOne: (id) => void woke.push(id) },
      config: { eventToken: token, webDist: '/nonexistent' },
      agents,
      showtime,
    });
  const post = (app: ReturnType<typeof mk>, path: string, body: unknown, auth = 'Bearer tok', method = 'POST') =>
    app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  assert.equal(
    (await mk('').request('/api/agents', { method: 'POST', body: '{}' })).status,
    404,
    'off without a token',
  );
  const app = mk('tok');
  assert.equal((await post(app, '/api/agents', { name: 'a' }, 'Bearer wrong')).status, 401);
  assert.equal((await post(app, '/api/agents', { name: 'bad name' })).status, 400);
  const ok = await post(app, '/api/agents', { name: 'sub-1', parent: 'agent:jarvis', label: 'Sub 1', ttl: 30 });
  assert.equal(ok.status, 200);
  assert.deepEqual(agents.specs(), [{ name: 'sub-1', parent: 'key:agent:jarvis', label: 'Sub 1' }]);
  assert.ok(woke.includes('agents'));
  assert.equal((await post(app, '/api/agents/sub-1', undefined, 'Bearer tok', 'DELETE')).status, 204);
  assert.equal((await post(app, '/api/agents/sub-1', undefined, 'Bearer tok', 'DELETE')).status, 404);
  assert.equal((await post(app, '/api/showtime', { seconds: 20 })).status, 202);
  assert.equal(
    (
      (await (await app.request('/api/showtime', { headers: { authorization: 'Bearer tok' } })).json()) as {
        active: boolean;
      }
    ).active,
    true,
  );
  assert.equal(
    ((await (await post(app, '/api/showtime', undefined, 'Bearer tok', 'DELETE')).json()) as { active: boolean })
      .active,
    false,
  );
  assert.equal((await app.request('/api/showtime')).status, 401);
});

test('agents: registry caps short-lived agents, expires them and keeps permanent ones', () => {
  let now = 0;
  const r = new AgentRegistry([{ name: 'jarvis' }], () => now);
  for (let i = 0; i < 32; i++) assert.ok(r.upsert({ name: `a${i}`, ttl: 10 }).ok);
  assert.equal(r.upsert({ name: 'overflow' }).ok, false);
  assert.equal(r.upsert({ name: 'jarvis', ttl: 10 }).ok, true);
  assert.equal(r.specs().length, 33);
  now = 11_000;
  assert.deepEqual(r.specs(), [{ name: 'jarvis' }]);
  assert.equal(r.upsert({ name: 'x', ttl: 'soon' }).ok, false);
  assert.equal(r.upsert({ name: 'x', parent: 5 }).ok, false);
});
