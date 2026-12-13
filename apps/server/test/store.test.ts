import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Delta, Entity } from '@labsky/model';
import { Store } from '../src/store.ts';

const ent = (id: string, cpu = 0.1): Entity => ({ id, kind: 'service', label: id, status: 'ok', source: 'x', metrics: { cpu } });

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
  assert.deepEqual(d2.upsert?.map((e) => e.id), ['a:1']);
  assert.equal(d2.upsert?.[0].metrics?.cpu, 0.5);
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
  assert.deepEqual(s.snapshot().entities.map((e) => e.id).sort(), ['a:1', 'b:1'], 'other sources untouched');
});

test('edges are only sent when they change', () => {
  const s = new Store('lab');
  const e = [{ id: 'e1', from: 'a', to: 'b', kind: 'net' as const, rate: 1 }];
  s.applyResult('a', [ent('a'), ent('b')], e);
  assert.deepEqual(s.flush()!.edges, e);
  s.applyResult('a', [ent('a'), ent('b')], [...e]);
  assert.equal(s.flush(), null);
});

test('events ring keeps the newest and snapshots skip unflushed events', () => {
  const s = new Store('lab');
  for (let i = 0; i < 250; i++) s.addEvent({ source: 't', text: `e${i}` });
  assert.equal(s.snapshot().events.length, 0, 'not flushed yet: they arrive with the next delta');
  const d = s.flush()!;
  assert.equal(d.events?.length, 250);
  const snap = s.snapshot();
  assert.equal(snap.events.length, 60);
  assert.equal(snap.events.at(-1)?.text, 'e249');
  s.applyResult('t', [ent('x')]);
  s.addEvent({ source: 't', text: 'late', level: 'warn', target: 'x' });
  assert.equal(s.snapshot().events.at(-1)?.text, 'e249');
  const d2 = s.flush()!;
  assert.equal(d2.events?.[0].level, 'warn');
  assert.equal(d2.events?.[0].target, 'x');
  assert.ok(d2.events![0].id > snap.events.at(-1)!.id, 'event ids increase');
});

test('subscribers receive each delta; unsubscribe stops it', () => {
  const s = new Store('lab');
  const got: Delta[] = [];
  const off = s.subscribe((d) => got.push(d));
  assert.equal(s.watchers, 1);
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
  const up = new Map(d.upsert!.map((e) => [e.id, e]));
  assert.equal(up.get('prometheus:vega')!.metrics!.cpu, 0.5);
  assert.equal(up.get('docker:vega/plex')!.parent, 'prometheus:vega');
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
  assert.deepEqual(s.flush()!.upsert!.map((e) => e.metrics), [{ cpu: 0.5, temp: 40 }]);
});

test('sources not in the registration list are ordered by first report', () => {
  const s = new Store('lab');
  s.applyResult('late', [host('late:vega', 'late')]);
  s.applyResult('later', [host('later:vega', 'later')]);
  assert.deepEqual(s.snapshot().entities.map((e) => e.id), ['late:vega']);
});

test('edges are resolved against the merged view', () => {
  const s = new Store('lab', ['a', 'b']);
  s.applyResult('a', [host('a:vega', 'a'), { id: 'a:gw', kind: 'core', label: 'gw', status: 'ok', source: 'a', keys: ['core'] }]);
  s.applyResult('b', [host('b:vega', 'b', { weak: true })], [{ id: 'b:up', from: 'b:vega', to: 'key:core', kind: 'net' }]);
  assert.deepEqual(s.flush()!.edges, [{ id: 'b:up', from: 'a:vega', to: 'a:gw', kind: 'net' }]);
});

test('event actor/target refs resolve to merged ids; unresolvable ones are dropped', () => {
  const s = new Store('lab', ['a', 'b']);
  s.applyResult('a', [host('a:vega', 'a'), { id: 'agent:jarvis', kind: 'agent', label: 'jarvis', status: 'ok', source: 'a', keys: ['agent:jarvis'] }]);
  s.applyResult('b', [host('b:vega', 'b', { weak: true })]);
  const e1 = s.addEvent({ source: 'x', text: 'a', actor: 'key:agent:jarvis', target: 'b:vega' });
  assert.equal(e1.actor, 'agent:jarvis');
  assert.equal(e1.target, 'a:vega');
  const e2 = s.addEvent({ source: 'x', text: 'b', actor: 'agent:nobody', target: '~VEGA' });
  assert.ok(!('actor' in e2), 'unknown actor dropped');
  assert.equal(e2.target, 'a:vega');
  assert.equal(e2.text, 'b', 'the line is still printed');
});
