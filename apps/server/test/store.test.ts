import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Delta, Entity } from '@labsky/model';
import { Store, diffEntity } from '../src/store.ts';
import { Store as WebStore, applyPatch } from '../../web/src/state.ts';

const ent = (id: string, cpu = 0.1): Entity => ({
  id,
  kind: 'service',
  label: id,
  status: 'ok',
  source: 'x',
  metrics: { cpu },
});

test('flush returns null when nothing changed', () => {
  const s = new Store('lab');
  assert.equal(s.flush(), null);
});

test('upserts only on a real change', () => {
  const s = new Store('lab');
  s.applyResult('a', [ent('a:1'), ent('a:2')]);
  const d1 = s.flush()!;
  assert.equal(d1.rev, 1);
  assert.deepEqual(d1.upsert?.map((e) => e.id).sort(), ['a:1', 'a:2']);
  s.applyResult('a', [ent('a:1'), ent('a:2')]);
  assert.equal(s.flush(), null, 'identical result -> no delta');
  s.applyResult('a', [ent('a:1', 0.5), ent('a:2')]);
  const d2 = s.flush()!;
  assert.equal(d2.upsert, undefined, 'known entities go out as patches');
  assert.deepEqual(d2.patch, [{ id: 'a:1', metrics: { cpu: 0.5 } }]);
});

test('entities a source stops reporting are removed', () => {
  const s = new Store('lab');
  s.applyResult('a', [ent('a:1'), ent('a:2')]);
  s.applyResult('b', [ent('b:1')]);
  s.flush();
  s.applyResult('a', [ent('a:1')]);
  const d = s.flush()!;
  assert.deepEqual(d.remove, ['a:2']);
  assert.equal(d.upsert, undefined);
  assert.deepEqual(
    s
      .snapshot()
      .entities.map((e) => e.id)
      .sort(),
    ['a:1', 'b:1'],
    'other sources untouched',
  );
});

test('a client that snapshots between flushes gets an entity dropped and back in that gap', () => {
  for (const cpu of [0.1, 0.5]) {
    const s = new Store('lab');
    s.applyResult('a', [ent('a:1'), ent('a:2')]);
    s.flush();
    s.applyResult('a', [ent('a:2')]);
    const client = new WebStore();
    client.applySnapshot(s.snapshot()); // taken while a:1 is gone
    s.applyResult('a', [ent('a:1', cpu), ent('a:2')]);
    client.applyDelta(s.flush()!);
    assert.deepEqual(client.entities.get('a:1'), { ...ent('a:1', cpu), source: 'a' });
  }
});

test('edges are only sent when they change', () => {
  const s = new Store('lab');
  const e = [{ id: 'e1', from: 'a', to: 'b', kind: 'net' as const, rate: 1 }];
  s.applyResult('a', [ent('a'), ent('b')], e);
  assert.deepEqual(s.flush()!.edges, e);
  s.applyResult('a', [ent('a'), ent('b')], [...e]);
  assert.equal(s.flush(), null);
});

test('events ring keeps the newest; a snapshot flushes pending events so a new client sees each once', () => {
  const s = new Store('lab');
  const live: Delta[] = [];
  s.subscribe(({ delta }) => live.push(delta));
  for (let i = 0; i < 250; i++) s.addEvent({ source: 't', text: `e${i}` });
  const snap = s.snapshot();
  assert.equal(live.length, 1, 'watchers got the pending events before the snapshot was taken');
  assert.equal(live[0].events?.length, 250);
  assert.equal(snap.rev, live[0].rev);
  assert.equal(snap.events.length, 60);
  assert.equal(snap.events.at(-1)?.text, 'e249');
  assert.equal(s.flush(), null, 'nothing left for the next delta');
  s.applyResult('t', [ent('x')]);
  s.addEvent({ source: 't', text: 'late', level: 'warn', target: 'x' });
  const d2 = s.flush()!;
  assert.equal(d2.events?.[0].level, 'warn');
  assert.equal(d2.events?.[0].target, 'x');
  assert.ok(d2.events![0].id > snap.events.at(-1)!.id, 'event ids increase');
});

test('subscribers receive each delta; unsubscribe stops it', () => {
  const s = new Store('lab');
  const got: Delta[] = [];
  const off = s.subscribe((f) => got.push(f.delta));
  assert.equal(s.watchers, 1);
  const seen: unknown[] = [];
  const unobserve = s.observe((f) => seen.push(f.delta));
  assert.equal(s.watchers, 1, 'an observer is not a viewer');
  unobserve();
  s.addEvent({ source: 't', text: 'hi' });
  s.flush();
  off();
  assert.equal(s.watchers, 0);
  s.addEvent({ source: 't', text: 'again' });
  s.flush();
  assert.equal(got.length, 1);
});

// ---- stitching inside the store ----

const host = (id: string, source: string, over: Partial<Entity> = {}): Entity => ({
  id,
  kind: 'host',
  label: id.split(':')[1],
  status: 'ok',
  source,
  keys: ['host:vega'],
  ...over,
});

test('the store sends the merged view; registration order decides the primary, not arrival order', () => {
  const s = new Store('lab', ['docker', 'prometheus']);
  s.applyResult('prometheus', [host('prometheus:vega', 'prometheus', { metrics: { cpu: 0.5 } })]);
  s.applyResult('docker', [
    host('docker:vega', 'docker', { metrics: { cpu: 0.1, ncpu: 4 } }),
    { id: 'docker:vega/plex', kind: 'service', label: 'plex', status: 'ok', source: 'docker', parent: 'docker:vega' },
  ]);
  const d = s.flush()!;
  const ids = d.upsert!.map((e) => e.id).sort();
  assert.deepEqual(ids, ['docker:vega', 'docker:vega/plex'], 'docker registered first and is not weak here');
  const h = d.upsert!.find((e) => e.id === 'docker:vega')!;
  assert.deepEqual(h.metrics, { cpu: 0.1, ncpu: 4 });
  assert.equal(s.snapshot().entities.length, 2);
});

test('weak docker host: prometheus host is primary and the container follows it', () => {
  const s = new Store('lab', ['docker', 'prometheus']);
  s.applyResult('docker', [
    host('docker:vega', 'docker', { weak: true, metrics: { cpu: 0.1 } }),
    { id: 'docker:vega/plex', kind: 'service', label: 'plex', status: 'ok', source: 'docker', parent: 'docker:vega' },
  ]);
  s.flush();
  s.applyResult('prometheus', [host('prometheus:vega', 'prometheus', { metrics: { cpu: 0.5 } })]);
  const d = s.flush()!;
  assert.deepEqual(d.remove, ['docker:vega'], 'the weak body is replaced by the merged one');
  assert.equal(d.upsert!.find((e) => e.id === 'prometheus:vega')!.metrics!.cpu, 0.5, 'new body in full');
  assert.deepEqual(d.patch, [{ id: 'docker:vega/plex', parent: 'prometheus:vega' }]);
});

test('unchanged merged entities produce no upserts even when a raw member changes invisibly', () => {
  const s = new Store('lab', ['a', 'b']);
  const strong = host('a:vega', 'a', { metrics: { cpu: 0.5 } });
  s.applyResult('a', [strong]);
  s.applyResult('b', [host('b:vega', 'b', { weak: true, metrics: { cpu: 0.1 } })]);
  s.flush();
  s.applyResult('a', [{ ...strong }]);
  s.applyResult('b', [host('b:vega', 'b', { weak: true, metrics: { cpu: 0.9 } })]); // shadowed by the strong cpu
  assert.equal(s.flush(), null);
  s.applyResult('b', [host('b:vega', 'b', { weak: true, metrics: { cpu: 0.9, temp: 40 } })]); // fills a gap
  assert.deepEqual(s.flush()!.patch, [{ id: 'a:vega', metrics: { temp: 40 } }]);
});

test('quantised-equal metrics produce no delta', () => {
  const s = new Store('lab');
  const e = (cpu: number, rx: number, uptime: number): Entity => ({
    id: 'a:1',
    kind: 'host',
    label: 'h',
    status: 'ok',
    source: 'a',
    metrics: { cpu, rx, uptime },
  });
  s.applyResult('a', [e(0.401, 123456, 3600)]);
  s.flush();
  s.applyResult('a', [e(0.402, 123400, 3659)]); // same 0.5% step, same 3 sig digits, same minute
  assert.equal(s.flush(), null);
  assert.deepEqual(
    s.snapshot().entities[0].metrics,
    { cpu: 0.4, rx: 123000, uptime: 3600 },
    'snapshot carries the quantised values',
  );
  s.applyResult('a', [e(0.43, 123400, 3660)]);
  assert.deepEqual(s.flush()!.patch, [{ id: 'a:1', metrics: { cpu: 0.43, uptime: 3660 } }]);
});

test('patch carries only changed fields; removals and unsets are explicit', () => {
  const s = new Store('lab');
  const base: Entity = {
    id: 'a:1',
    kind: 'service',
    label: 'one',
    status: 'ok',
    source: 'a',
    parent: 'a:h',
    detail: 'x',
    keys: ['svc:one'],
    metrics: { cpu: 0.1, qps: 5 },
  };
  s.applyResult('a', [base]);
  s.flush();
  s.applyResult('a', [{ ...base, status: 'warn', detail: undefined, metrics: { cpu: 0.1 } }]);
  assert.deepEqual(s.flush()!.patch, [{ id: 'a:1', status: 'warn', unset: ['detail'], dropMetrics: ['qps'] }]);
});

test('diffEntity patches reproduce the target entity', () => {
  const a: Entity = {
    id: 'x',
    kind: 'host',
    label: 'a',
    status: 'ok',
    source: 's',
    keys: ['k'],
    metrics: { cpu: 0.1, temp: 40 },
  };
  const b: Entity = {
    id: 'x',
    kind: 'host',
    label: 'b',
    status: 'crit',
    source: 's',
    parent: 'p',
    category: 'infra',
    metrics: { cpu: 0.2 },
  };
  assert.equal(diffEntity(a, a), null);
  assert.deepEqual(applyPatch(a, diffEntity(a, b)!), b);
});

test('sources not in the registration list are ordered by first report', () => {
  const s = new Store('lab');
  s.applyResult('late', [host('late:vega', 'late')]);
  s.applyResult('later', [host('later:vega', 'later')]);
  assert.deepEqual(
    s.snapshot().entities.map((e) => e.id),
    ['late:vega'],
  );
});

test('edges are resolved against the merged view', () => {
  const s = new Store('lab', ['a', 'b']);
  s.applyResult('a', [
    host('a:vega', 'a'),
    { id: 'a:gw', kind: 'core', label: 'gw', status: 'ok', source: 'a', keys: ['core'] },
  ]);
  s.applyResult(
    'b',
    [host('b:vega', 'b', { weak: true })],
    [{ id: 'b:up', from: 'b:vega', to: 'key:core', kind: 'net' }],
  );
  assert.deepEqual(s.flush()!.edges, [{ id: 'b:up', from: 'a:vega', to: 'a:gw', kind: 'net' }]);
});

test('event actor/target refs resolve to merged ids; unresolvable ones are dropped', () => {
  const s = new Store('lab', ['a', 'b']);
  s.applyResult('a', [
    host('a:vega', 'a'),
    { id: 'agent:jarvis', kind: 'agent', label: 'jarvis', status: 'ok', source: 'a', keys: ['agent:jarvis'] },
  ]);
  s.applyResult('b', [host('b:vega', 'b', { weak: true })]);
  const e1 = s.addEvent({ source: 'x', text: 'a', actor: 'key:agent:jarvis', target: 'b:vega' });
  assert.equal(e1.actor, 'agent:jarvis');
  assert.equal(e1.target, 'a:vega');
  const e2 = s.addEvent({ source: 'x', text: 'b', actor: 'agent:nobody', target: '~VEGA' });
  assert.ok(!('actor' in e2), 'unknown actor dropped');
  assert.equal(e2.target, 'a:vega');
  assert.equal(e2.text, 'b', 'the line is still printed');
});

test('snapshot carries a boot id: stable for one store, new for another (a restart)', () => {
  const s = new Store('lab');
  const b = s.snapshot().boot;
  assert.ok(b);
  assert.equal(s.snapshot().boot, b);
  assert.notEqual(new Store('lab').snapshot().boot, b);
});

test('diffEntity unsets metrics when the whole object goes; applyPatch then leaves no metrics field', () => {
  const { metrics: _m, ...bare } = ent('a:1');
  for (const a of [ent('a:1'), { ...bare, metrics: {} }]) {
    const p = diffEntity(a, bare)!;
    assert.deepEqual(p.unset, ['metrics']);
    assert.deepEqual(p.dropMetrics, Object.keys(a.metrics!));
    assert.deepEqual(applyPatch(a, p), bare);
  }
  const back = diffEntity(bare, ent('a:1', 0.3))!;
  assert.equal(back.unset, undefined);
  assert.deepEqual(applyPatch(bare, back), ent('a:1', 0.3));
});
