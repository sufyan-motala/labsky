import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Kind } from '@labsky/model';
import { demoAdapter } from '../src/adapters/demo.ts';
import { stitch } from '../src/stitch.ts';
import type { NewEvent } from '../src/store.ts';

test('demo lab: rich, consistent and stable across instances', async () => {
  const a = await demoAdapter().poll(AbortSignal.timeout(1000));
  const b = await demoAdapter().poll(AbortSignal.timeout(1000));
  const ids = a.entities.map((e) => e.id);
  assert.deepEqual(
    ids,
    b.entities.map((e) => e.id),
    'same structure every start',
  );
  assert.equal(new Set(ids).size, ids.length, 'ids unique');
  const count = (k: Kind) => a.entities.filter((e) => e.kind === k).length;
  assert.equal(count('core'), 1);
  assert.equal(count('host'), 3);
  assert.equal(count('device'), 3);
  assert.ok(count('client') >= 20);
  assert.equal(count('disk'), 6);
  assert.equal(count('agent'), 1);
  assert.ok(count('stack') >= 8 && count('service') >= 30);
  for (const e of a.entities) if (e.parent) assert.ok(ids.includes(e.parent), `${e.id} -> ${e.parent}`);
  for (const ed of a.edges ?? []) assert.ok(ids.includes(ed.from) && ids.includes(ed.to), ed.id);
  const core = a.entities.find((e) => e.kind === 'core')!;
  assert.ok(core.metrics!.rx > 0 && core.metrics!.tx > 0);
});

test('demo events flow with actors and targets that exist', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const ad = demoAdapter();
  const { entities } = await ad.poll(AbortSignal.timeout(1000));
  const ids = new Set(entities.map((e) => e.id));
  const got: NewEvent[] = [];
  ad.start!((e) => got.push(e));
  for (let i = 0; i < 400; i++) t.mock.timers.tick(1000); // ~6.5 simulated minutes
  ad.stop!();
  assert.ok(got.length > 100, `got ${got.length}`);
  for (const e of got) {
    assert.ok(e.text.length > 0 && e.source.length > 0);
    if (e.actor) assert.ok(ids.has(e.actor), `actor ${e.actor}`);
    if (e.target) assert.ok(ids.has(e.target), `target ${e.target}`);
  }
  assert.ok(
    got.some((e) => e.actor === 'demo:agent'),
    'agent fires beams',
  );
  assert.ok(
    got.some((e) => e.level === 'warn' || e.level === 'crit'),
    'incidents happen',
  );
});

test('demo keys never merge two demo bodies', async () => {
  const { entities, edges } = await demoAdapter().poll(AbortSignal.timeout(1000));
  const v = stitch([{ source: 'demo', entities, edges: edges ?? [] }]);
  assert.equal(v.entities.length, entities.length);
  assert.equal(v.edges.length, (edges ?? []).length);
  assert.equal(v.resolve('key:host:atlas'), 'demo:atlas');
  assert.equal(v.resolve('key:app:plex'), 'demo:atlas/media/plex');
});
