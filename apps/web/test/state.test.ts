/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Snapshot } from '@labsky/model';
import { Store, connect, Desync, STALL_MS, type Change } from '../src/state.ts';

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  rev: 1,
  site: 'lab',
  entities: [
    { id: 'h', kind: 'host', label: 'h', status: 'ok', source: 'd' },
    { id: 's', kind: 'stack', label: 's', status: 'ok', source: 'd', parent: 'h' },
  ],
  edges: [],
  events: [{ id: 1, ts: 0, source: 'd', level: 'info', text: 'hello' }],
  sources: [{ id: 'd', label: 'd', ok: true }],
  ...over,
});

test('snapshot then deltas: topology vs metric changes are told apart', () => {
  const st = new Store();
  const seen: Change[] = [];
  st.on((c) => seen.push(c));
  st.applySnapshot(snap());
  assert.equal(seen[0].topo, true);
  assert.equal(seen[0].events.length, 1);

  st.applyDelta({ rev: 2, upsert: [{ id: 's', kind: 'stack', label: 's', status: 'warn', source: 'd', parent: 'h' }] });
  assert.equal(seen[1].topo, false);
  assert.equal(seen[1].metrics, true);
  assert.equal(st.entities.get('s')!.status, 'warn');

  st.applyDelta({ rev: 3, remove: ['s'] });
  assert.equal(seen[2].topo, true);
  assert.equal(st.entities.has('s'), false);
});

test('reconnect snapshot does not replay already printed events; stale deltas are ignored', () => {
  const st = new Store();
  const seen: Change[] = [];
  st.on((c) => seen.push(c));
  st.applySnapshot(snap());
  st.applyDelta({ rev: 2, events: [{ id: 2, ts: 0, source: 'd', level: 'warn', text: 'x', target: 'h' }] });
  st.applySnapshot(
    snap({
      rev: 5,
      events: [
        { id: 1, ts: 0, source: 'd', level: 'info', text: 'hello' },
        { id: 2, ts: 0, source: 'd', level: 'warn', text: 'x' },
        { id: 3, ts: 0, source: 'd', level: 'info', text: 'new' },
      ],
    }),
  );
  assert.deepEqual(
    seen[2].events.map((e) => e.id),
    [3],
  );
  assert.equal(seen[2].topo, false, 'same entity set: no rebuild');

  st.applyDelta({ rev: 4, upsert: [{ id: 'z', kind: 'service', label: 'z', status: 'ok', source: 'd' }] });
  assert.equal(st.entities.has('z'), false);
});

test('a restarted server (rev and event ids reset) still prints its events', () => {
  const st = new Store();
  const seen: Change[] = [];
  st.on((c) => seen.push(c));
  st.applySnapshot(snap({ rev: 5, events: [{ id: 40, ts: 0, source: 'd', level: 'info', text: 'old' }] }));
  st.applySnapshot(snap({ rev: 1, events: [{ id: 1, ts: 0, source: 'd', level: 'info', text: 'fresh' }] }));
  assert.deepEqual(
    seen[1].events.map((e) => e.text),
    ['fresh'],
  );
});

test('recent keeps the newest events for late subscribers (scene replay), capped', () => {
  const st = new Store();
  st.applySnapshot(
    snap({
      events: Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        ts: i,
        source: 'd',
        level: 'info' as const,
        text: 't' + i,
      })),
    }),
  );
  assert.equal(st.recent.length, 30);
  assert.equal(st.recent[0].id, 11);
  st.applyDelta({ rev: 2, events: [{ id: 41, ts: 41, source: 'd', level: 'warn', text: 'x', target: 'h' }] });
  assert.equal(st.recent.length, 30);
  assert.equal(st.recent[29].id, 41);
  // A reconnect snapshot with the same events adds nothing.
  st.applySnapshot(snap({ rev: 3, events: [{ id: 41, ts: 41, source: 'd', level: 'warn', text: 'x', target: 'h' }] }));
  assert.equal(st.recent.length, 30);
});

test('applyDelta applies patches: metrics merge, drops, unset, topology on parent change', () => {
  const st = new Store();
  st.applySnapshot({
    rev: 1,
    site: 'x',
    entities: [
      {
        id: 'a',
        kind: 'service',
        label: 'a',
        status: 'ok',
        source: 'd',
        parent: 'h',
        detail: 'd',
        metrics: { cpu: 0.1, qps: 2 },
      },
    ],
    edges: [],
    events: [],
    sources: [],
  });
  const seen: boolean[] = [];
  st.on((c) => seen.push(c.topo));
  st.applyDelta({
    rev: 2,
    patch: [{ id: 'a', status: 'warn', metrics: { cpu: 0.5 }, dropMetrics: ['qps'], unset: ['detail'] }],
  });
  assert.deepEqual(st.entities.get('a'), {
    id: 'a',
    kind: 'service',
    label: 'a',
    status: 'warn',
    source: 'd',
    parent: 'h',
    metrics: { cpu: 0.5 },
  });
  // A patch for an unknown entity is a desync: the rest still applies and is emitted, then the caller is told.
  assert.throws(
    () =>
      st.applyDelta({
        rev: 3,
        patch: [
          { id: 'ghost', status: 'down' },
          { id: 'a', parent: 'g' },
        ],
      }),
    Desync,
  );
  assert.equal(st.entities.get('a')!.parent, 'g');
  assert.equal(st.entities.has('ghost'), false);
  assert.deepEqual(seen, [false, true]);
});

test('connect: a silent stream is treated as dead after STALL_MS and reconnects with backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const made: FakeES[] = [];
  class FakeES {
    handlers: Record<string, (m?: unknown) => void> = {};
    closed = false;
    constructor() {
      made.push(this);
    }
    addEventListener(n: string, f: (m?: unknown) => void) {
      this.handlers[n] = f;
    }
    close() {
      this.closed = true;
    }
  }
  const g = globalThis as unknown as { EventSource: unknown };
  const prev = g.EventSource;
  g.EventSource = FakeES;
  try {
    const links: boolean[] = [];
    connect(new Store(), (up) => links.push(up));
    made[0].handlers.open();
    assert.deepEqual(links, [true]);
    t.mock.timers.tick(STALL_MS - 1);
    made[0].handlers.ping(); // a ping re-arms the watchdog
    t.mock.timers.tick(STALL_MS - 1);
    assert.deepEqual(links, [true], 'still alive');
    t.mock.timers.tick(2);
    assert.deepEqual(links, [true, false], 'stall detected');
    assert.ok(made[0].closed);
    t.mock.timers.tick(2000);
    assert.equal(made.length, 2, 'reconnected');
  } finally {
    g.EventSource = prev;
  }
});
