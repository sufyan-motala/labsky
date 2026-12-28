import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Edge, Entity } from '@labsky/model';
import { type SourceData, stitch } from '../src/stitch.ts';

const e = (over: Partial<Entity> & { id: string; source: string }): Entity => ({
  kind: 'service',
  label: over.id,
  status: 'ok',
  ...over,
});
const src = (source: string, entities: Entity[], edges: Edge[] = []): SourceData => ({ source, entities, edges });
const byId = (list: Entity[]) => new Map(list.map((x) => [x.id, x]));

// A Docker host (weak: its cpu is a sum of containers) and node_exporter's view of the same machine.
const dockerHost = e({
  id: 'docker:Vega',
  source: 'docker',
  kind: 'host',
  label: 'Vega',
  keys: ['host:vega'],
  weak: true,
  metrics: { cpu: 0.1, memBytes: 100, ncpu: 8 },
  detail: 'Docker 29',
});
const promHost = e({
  id: 'prometheus:vega',
  source: 'prometheus',
  kind: 'host',
  label: 'vega.lan',
  keys: ['HOST:vega', 'ip:10.0.0.2'],
  metrics: { cpu: 0.4, temp: 51 },
  detail: 'node_exporter',
});

test('weak docker host + prometheus host merge; non-weak is primary even when registered later', () => {
  const v = stitch([src('docker', [dockerHost]), src('prometheus', [promHost])]);
  assert.equal(v.entities.length, 1);
  const h = v.entities[0];
  assert.equal(h.id, 'prometheus:vega', 'docker is weak, so prometheus is primary');
  assert.equal(h.label, 'vega.lan');
  assert.equal(h.source, 'prometheus');
  assert.deepEqual(h.metrics, { cpu: 0.4, temp: 51, memBytes: 100, ncpu: 8 }, 'non-weak cpu wins, weak fills gaps');
  assert.deepEqual(h.keys, ['host:vega', 'ip:10.0.0.2'], 'keys lower-cased, union, deduped');
  assert.equal(h.detail, 'node_exporter');
  assert.equal(h.weak, undefined, 'weak is an input hint, not shown');
  assert.equal(v.resolve('docker:Vega'), 'prometheus:vega');
  assert.equal(v.resolve('key:host:vega'), 'prometheus:vega');
  assert.equal(v.resolve('key:HOST:Vega'), 'prometheus:vega', 'key refs are case-insensitive');
});

test('earliest non-weak adapter in registration order is primary', () => {
  const a = e({ id: 'a:x', source: 'a', keys: ['svc:x'], label: 'from-a' });
  const b = e({ id: 'b:x', source: 'b', keys: ['svc:x'], label: 'from-b', detail: 'b detail', category: 'media' });
  const v = stitch([src('a', [a]), src('b', [b])]);
  assert.equal(v.entities[0].id, 'a:x');
  assert.equal(v.entities[0].detail, 'b detail', 'primary has no detail: first defined');
  assert.equal(v.entities[0].category, 'media');
  const all = stitch([src('a', [{ ...a, weak: true }]), src('b', [{ ...b, weak: true }])]);
  assert.equal(all.entities[0].id, 'a:x', 'all weak: earliest wins');
});

test('children of any member follow the primary id', () => {
  const ctr = e({ id: 'docker:Vega/plex', source: 'docker', parent: 'docker:Vega' });
  const disk = e({ id: 'scrutiny:disk/1', source: 'scrutiny', kind: 'disk', parent: 'key:host:vega' });
  const v = stitch([src('docker', [dockerHost, ctr]), src('prometheus', [promHost]), src('scrutiny', [disk])]);
  const m = byId(v.entities);
  assert.equal(m.get('docker:Vega/plex')!.parent, 'prometheus:vega');
  assert.equal(m.get('scrutiny:disk/1')!.parent, 'prometheus:vega');
});

test('transitive merge: a shares a key with b, b with c', () => {
  const v = stitch([
    src('a', [e({ id: 'a:1', source: 'a', keys: ['k1'] })]),
    src('b', [e({ id: 'b:1', source: 'b', keys: ['k1', 'k2'] })]),
    src('c', [e({ id: 'c:1', source: 'c', keys: ['k2'] })]),
  ]);
  assert.equal(v.entities.length, 1);
  assert.equal(v.resolve('c:1'), 'a:1');
});

test('status precedence: worst wins, but weak down/unknown never override non-weak', () => {
  const st = (primary: Entity['status'], weak: Entity['status'], weakFlag = true) =>
    stitch([
      src('a', [e({ id: 'a:1', source: 'a', keys: ['k'], status: primary })]),
      src('b', [e({ id: 'b:1', source: 'b', keys: ['k'], status: weak, weak: weakFlag })]),
    ]).entities[0].status;
  assert.equal(st('ok', 'down'), 'ok', 'weak down ignored');
  assert.equal(st('ok', 'unknown'), 'ok', 'weak unknown ignored');
  assert.equal(st('ok', 'warn'), 'warn', 'weak warn still counts');
  assert.equal(st('warn', 'crit'), 'crit', 'weak crit still counts');
  assert.equal(st('ok', 'down', false), 'down', 'non-weak down counts');
  assert.equal(st('down', 'warn', false), 'warn', 'warn beats down');
  assert.equal(st('unknown', 'down', false), 'down', 'down beats unknown');
  assert.equal(st('ok', 'unknown', false), 'unknown', 'unknown beats ok');
  // every member weak: their statuses all count
  const allWeak = stitch([
    src('a', [e({ id: 'a:1', source: 'a', keys: ['k'], status: 'ok', weak: true })]),
    src('b', [e({ id: 'b:1', source: 'b', keys: ['k'], status: 'down', weak: true })]),
  ]);
  assert.equal(allWeak.entities[0].status, 'down');
});

test('parent: first member whose parent resolves; unresolvable parent = root', () => {
  const v = stitch([
    src('a', [
      e({ id: 'a:host', source: 'a', kind: 'host' }),
      e({ id: 'a:svc', source: 'a', keys: ['k'], parent: 'key:nope' }),
    ]),
    src('b', [e({ id: 'b:svc', source: 'b', keys: ['k'], parent: 'a:host' })]),
    src('c', [
      e({ id: 'c:lost', source: 'c', parent: '~does-not-exist' }),
      e({ id: 'c:lost2', source: 'c', parent: 'gone:id' }),
    ]),
  ]);
  const m = byId(v.entities);
  assert.equal(m.get('a:svc')!.parent, 'a:host', "primary's parent fails, the next member's is used");
  assert.ok(!('parent' in m.get('c:lost')!), 'unresolvable ~ref -> root');
  assert.ok(!('parent' in m.get('c:lost2')!), 'unknown id -> root');
});

test('~text refs: case-insensitive contains, exact label first, parents prefer host > stack > service', () => {
  const v = stitch([
    src('a', [
      e({ id: 'a:svc-atlas', source: 'a', kind: 'service', label: 'atlas-backup' }),
      e({ id: 'a:stack-atlas', source: 'a', kind: 'stack', label: 'Atlas-stack' }),
      e({ id: 'a:host-atlas', source: 'a', kind: 'host', label: 'ATLAS-01' }),
      e({ id: 'a:media', source: 'a', kind: 'stack', label: 'media' }),
      e({ id: 'a:mediahost', source: 'a', kind: 'host', label: 'media-box' }),
      e({ id: 'a:plex', source: 'a', kind: 'service', label: 'plex' }),
      e({ id: 'a:plexmm', source: 'a', kind: 'service', label: 'plex-meta-manager' }),
    ]),
    src('b', [
      e({ id: 'b:agent', source: 'b', kind: 'agent', parent: '~atlas' }),
      e({ id: 'b:x', source: 'b', kind: 'service', parent: '~MEDIA' }),
    ]),
  ]);
  const m = byId(v.entities);
  assert.equal(m.get('b:agent')!.parent, 'a:host-atlas', 'host before stack before service');
  assert.equal(m.get('b:x')!.parent, 'a:media', 'an exact label beats a contains match');
  assert.equal(v.resolve('~PLEX'), 'a:plex');
  assert.equal(v.resolve('~meta'), 'a:plexmm');
  assert.equal(v.resolve('~'), undefined, 'empty text matches nothing');
  assert.equal(v.resolve('~zzz'), undefined);
});

test('an entity never orbits itself or its own merged group; cycles are broken', () => {
  const v = stitch([
    src('a', [
      e({ id: 'a:1', source: 'a', label: 'loop', parent: '~loop' }),
      e({ id: 'a:2', source: 'a', parent: 'a:3' }),
      e({ id: 'a:3', source: 'a', parent: 'a:2' }),
    ]),
  ]);
  const m = byId(v.entities);
  assert.ok(!m.get('a:1')!.parent);
  assert.ok(!m.get('a:2')!.parent || !m.get('a:3')!.parent, 'one of the cycle is cut loose');
});

test('edges: ends resolved, unresolvable or self edges dropped, deduped by id', () => {
  const v = stitch([
    src('docker', [dockerHost]),
    src(
      'prometheus',
      [promHost, e({ id: 'prometheus:core', source: 'prometheus', kind: 'core', keys: ['core'] })],
      [
        { id: 'n1', from: 'docker:Vega', to: 'key:core', kind: 'net', rate: 5 },
        { id: 'n2', from: 'docker:Vega', to: 'nowhere', kind: 'net' },
        { id: 'n3', from: 'docker:Vega', to: 'prometheus:vega', kind: 'link' },
      ],
    ),
    src('c', [], [{ id: 'n1', from: 'x', to: 'y', kind: 'flow' }]),
  ]);
  assert.deepEqual(v.edges, [{ id: 'n1', from: 'prometheus:vega', to: 'prometheus:core', kind: 'net', rate: 5 }]);
});

test('resolve: exact id, member id, key:, ~text; unknown -> undefined', () => {
  const v = stitch([src('docker', [dockerHost]), src('prometheus', [promHost])]);
  assert.equal(v.resolve('prometheus:vega'), 'prometheus:vega');
  assert.equal(v.resolve('docker:Vega'), 'prometheus:vega');
  assert.equal(v.resolve('~VEGA'), 'prometheus:vega');
  assert.equal(v.resolve('key:ip:10.0.0.2'), 'prometheus:vega');
  assert.equal(v.resolve('key:ip:10.0.0.3'), undefined);
  assert.equal(v.resolve('nope'), undefined);
});

test('entities without keys pass through untouched (apart from dropping weak)', () => {
  const a = e({ id: 'a:1', source: 'a', metrics: { cpu: 0.5 }, detail: 'd', category: 'web' });
  const v = stitch([src('a', [a])]);
  assert.deepEqual(v.entities, [a]);
});

test('hundreds of entities stitch quickly', () => {
  const many: Entity[] = [];
  for (let i = 0; i < 600; i++)
    many.push(e({ id: `a:${i}`, source: 'a', keys: [`svc:${i}`], parent: `~host${i % 7}` }));
  const other: Entity[] = [];
  for (let i = 0; i < 300; i++) other.push(e({ id: `b:${i}`, source: 'b', keys: [`svc:${i}`], weak: true }));
  for (let i = 0; i < 7; i++) other.push(e({ id: `b:h${i}`, source: 'b', kind: 'host', label: `host${i}` }));
  // CPU time of this thread, so time spent waiting for a core does not count; best of 10, as a busy machine only ever
  // adds time (about 4 ms here, against the unchanged 50 ms bound).
  let per = Number.POSITIVE_INFINITY;
  for (let k = 0; k < 10; k++) {
    const t = process.threadCpuUsage();
    stitch([src('a', many), src('b', other)]);
    const d = process.threadCpuUsage(t);
    per = Math.min(per, (d.user + d.system) / 1000);
  }
  assert.ok(per < 50, `stitch took ${per.toFixed(1)} ms`);
  assert.equal(stitch([src('a', many), src('b', other)]).entities.length, 607);
});
