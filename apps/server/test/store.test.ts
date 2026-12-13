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
  s.applyResult('a', [], e);
  assert.deepEqual(s.flush()!.edges, e);
  s.applyResult('a', [], [...e]);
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
