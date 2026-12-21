// Showtime scenes aim only at bodies that are really working: no scene line or beam on a dead app, an unreachable
// body or one from a failing source (the overlay already leaves those alone).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import { AgentRegistry } from '../src/adapters/agents.ts';
import { Showtime, buildCast } from '../src/showtime.ts';
import { Store } from '../src/store.ts';

const e = (o: Partial<Entity> & Pick<Entity, 'id' | 'kind' | 'label'>): Entity => ({
  status: 'ok',
  source: 'docker',
  ...o,
});

test('cast: down, unknown and failing-source bodies are not cast; a working namesake is', () => {
  const lab = [
    e({ id: 'docker:radarr', kind: 'service', label: 'radarr', status: 'down' }),
    e({ id: 'probe:radarr', kind: 'probe', label: 'radarr', source: 'probe' }),
    e({ id: 'docker:sonarr', kind: 'service', label: 'sonarr', status: 'unknown' }),
    e({ id: 'node:plex', kind: 'service', label: 'plex', source: 'node' }),
    e({ id: 'docker:gpu', kind: 'host', label: 'gpu', status: 'down', metrics: { gpu: 0.1 } }),
    e({ id: 'docker:cpu', kind: 'host', label: 'cpu', metrics: { cpu: 0.1 } }),
    e({ id: 'prom:core', kind: 'core', label: 'router', source: 'node' }),
  ];
  const cast = buildCast(lab, (s) => s === 'node');
  assert.equal(cast.radarr, 'probe:radarr', 'the live probe stands in for the dead container');
  assert.equal(cast.sonarr, undefined);
  assert.equal(cast.plex, undefined, 'failing source');
  assert.equal(cast.core, undefined, 'failing source');
  assert.equal(cast.gpuHost, undefined);
  assert.equal(cast.host, 'docker:cpu');
  // without a failing predicate, warn/crit bodies are still working ones
  const warn = buildCast([e({ id: 'docker:plex', kind: 'service', label: 'plex', status: 'crit' })]);
  assert.equal(warn.plex, 'docker:plex');
});

test('showtime run: no event aims at or names a dead body, or aims at one from a failing source', () => {
  const run = (radarrStatus: Entity['status'] | 'absent', plexFailing: boolean) => {
    let now = 1_000_000;
    let seed = 5;
    const store = new Store('lab', ['showtime', 'docker', 'node', 'agents']);
    store.applyResult('docker', [
      e({ id: 'docker:h', kind: 'host', label: 'h', metrics: { cpu: 0.1, gpu: 0.1 } }),
      ...(radarrStatus === 'absent'
        ? []
        : [e({ id: 'docker:h/radarr', kind: 'service', label: 'radarr', parent: 'docker:h', status: radarrStatus })]),
      e({ id: 'docker:h/sonarr', kind: 'service', label: 'sonarr', parent: 'docker:h' }),
      e({ id: 'docker:h/sabnzbd', kind: 'service', label: 'sabnzbd', parent: 'docker:h' }),
      e({ id: 'docker:h/seerr', kind: 'service', label: 'seerr', parent: 'docker:h' }),
    ]);
    store.applyResult('node', [e({ id: 'node:plex', kind: 'service', label: 'plex', source: 'node' })]);
    if (plexFailing) store.setSource({ id: 'node', label: 'node', ok: false, error: 'timeout' });
    store.applyResult('agents', [e({ id: 'agent:jarvis', kind: 'agent', label: 'jarvis', source: 'agents' })]);
    const st = new Showtime({
      store,
      agents: new AgentRegistry([], () => now),
      now: () => now,
      rnd: () => (seed = (seed * 48271) % 2147483647) / 2147483647,
      timer: false,
    });
    st.start(600, 3);
    for (let i = 0; i < 4 * 500; i++) {
      now += 250;
      st.tick();
      store.flush();
    }
    const events = store.snapshot().events;
    st.stop();
    const aims = (id: string) => events.filter((x) => x.actor === id || x.target === id).length;
    const named = events.filter((x) => x.source === 'radarr' || /radarr/.test(x.text)).length;
    return { radarr: aims('docker:h/radarr'), plex: aims('node:plex'), named };
  };
  const healthy = run('ok', false);
  assert.ok(
    healthy.radarr > 0 && healthy.plex > 0,
    `the scenes do aim at them when healthy: ${JSON.stringify(healthy)}`,
  );
  const broken = run('down', true);
  assert.deepEqual(broken, { radarr: 0, plex: 0, named: 0 }, 'no beam and no line about a dead radarr');
  assert.ok(healthy.named > 0);
  assert.ok(run('absent', false).named > 0, 'a lab without radarr still gets the scripted radarr lines');
});

test('showtime run: scenes about a benched role do not play, even when their text does not name it', () => {
  // Every role the scenes use is present and down (or, for the core, from a failing source); only the agent works.
  let now = 1_000_000;
  let seed = 9;
  const store = new Store('lab', ['showtime', 'docker', 'node', 'agents']);
  const dead = (id: string, label: string, kind: Entity['kind'] = 'service', metrics?: Record<string, number>) =>
    e({ id, kind, label, status: 'down', ...(metrics ? { metrics } : {}) });
  store.applyResult('docker', [
    dead('docker:h', 'h', 'host', { cpu: 0.1, gpu: 0.1 }),
    ...['plex', 'tautulli', 'seerr', 'radarr', 'sonarr', 'sabnzbd', 'hermes', 'ollama', 'honcho', 'grafana'].map((n) =>
      dead(`docker:h/${n}`, n),
    ),
    ...['pihole', 'komodo', 'scrypted', 'home-assistant'].map((n) => dead(`docker:h/${n}`, n)),
  ]);
  store.applyResult('node', [e({ id: 'node:core', kind: 'core', label: 'gateway', source: 'node' })]);
  store.setSource({ id: 'node', label: 'node', ok: false, error: 'timeout' });
  store.applyResult('agents', [e({ id: 'agent:main', kind: 'agent', label: 'main', source: 'agents' })]);
  const st = new Showtime({
    store,
    agents: new AgentRegistry([], () => now),
    now: () => now,
    rnd: () => (seed = (seed * 48271) % 2147483647) / 2147483647,
    timer: false,
  });
  st.start(600, 3);
  for (let i = 0; i < 4 * 300; i++) {
    now += 250;
    st.tick();
    store.flush();
  }
  const texts = store.snapshot().events.map((x) => `[${x.source}] ${x.text}`);
  st.stop();
  assert.ok(texts.length > 20, 'the agent scenes still play');
  const lab = texts.filter((t) => !t.startsWith('[jarvis]'));
  assert.deepEqual(lab, [], 'no lab scene plays when every body it is about is down');
});
