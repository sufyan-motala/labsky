// Idle slow-down, edge cases: who counts as a viewer, and what wake() does to each source.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import type { Adapter } from '../src/adapters/types.ts';
import { Poller } from '../src/poller.ts';
import { type Flushed, Store } from '../src/store.ts';

const START = 1_700_000_000_000;
const FACTOR = 10;
const STEP = 50;

/**
 * Timers run on elapsed time and the wall clock is separate, as in Node: setting the system clock does not move a
 * pending setTimeout. `at` holds the elapsed time of every poll.
 */
function rig(intervals: Record<string, number>) {
  mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0;
  let offset = 0;
  const clock = mock.method(Date, 'now', () => START + elapsed + offset);
  const warn = mock.method(console, 'warn', () => {});
  const at: Record<string, number[]> = {};
  const failing = new Set<string>();
  const adapters = Object.entries(intervals).map(([id, intervalMs]): Adapter => {
    at[id] = [];
    return {
      id,
      label: id,
      intervalMs,
      poll() {
        at[id].push(elapsed);
        if (failing.has(id)) return Promise.reject(new Error('fixture failure'));
        const entity: Entity = { id: `${id}:x`, kind: 'host', label: id, status: 'ok', source: id };
        return Promise.resolve({ entities: [entity] });
      },
    };
  });
  const store = new Store('lab', Object.keys(intervals));
  const poller = new Poller(adapters, store, FACTOR);
  const settle = () => new Promise<void>((r) => setImmediate(r));
  return {
    at,
    failing,
    store,
    poller,
    settle,
    async start() {
      poller.start();
      await settle();
    },
    async advance(ms: number) {
      for (let left = ms; left > 0; left -= STEP) {
        const step = Math.min(STEP, left);
        elapsed += step;
        mock.timers.tick(step);
        await settle();
      }
    },
    shiftClock(ms: number) {
      offset += ms;
    },
    /** What /api/stream does for a viewer that finds nobody else watching. */
    async view() {
      const off = store.subscribe(() => {});
      poller.wake();
      await settle();
      return off;
    },
    done() {
      poller.stop();
      mock.timers.reset();
      clock.mock.restore();
      warn.mock.restore();
    },
  };
}

test('idle: an observer gets the same flushed deltas as a subscriber, but is not a watcher', () => {
  const store = new Store('lab', ['a']);
  const observed: Flushed[] = [];
  const seen: Flushed[] = [];
  const stop = store.observe((f) => observed.push(f));
  assert.equal(store.watchers, 0);

  store.addEvent({ text: 'nobody watching', source: 'a' });
  store.flush();
  assert.deepEqual(
    observed.flatMap((f) => f.delta.events ?? []).map((e) => e.text),
    ['nobody watching'],
  );

  const off = store.subscribe((f) => seen.push(f));
  assert.equal(store.watchers, 1);
  store.addEvent({ text: 'one watching', source: 'a' });
  store.flush();
  assert.equal(seen.length, 1);
  assert.deepEqual(observed[1].delta, seen[0].delta);
  assert.equal(observed[1].json(), seen[0].json());

  off();
  assert.equal(store.watchers, 0);
  stop();
  store.addEvent({ text: 'nobody left', source: 'a' });
  store.flush();
  assert.equal(observed.length, 2, 'unobserved');
  assert.equal(seen.length, 1, 'unsubscribed');
});

test('idle: an observer does not keep polls at full speed; a viewer does, until it leaves', async () => {
  const r = rig({ a: 1000 });
  try {
    r.store.observe(() => {});
    await r.start();
    await r.advance(25_000);
    assert.deepEqual(r.at.a, [0, 10_000, 20_000]);
    const off = await r.view();
    await r.advance(2000);
    assert.deepEqual(r.at.a.slice(3), [25_000, 26_000, 27_000]);
    off();
    await r.advance(11_000);
    assert.deepEqual(r.at.a.slice(6), [28_000, 38_000], 'the poll already due, then idle');
  } finally {
    r.done();
  }
});

test('idle: the first viewer polls stale and failed sources at once, a fresh one an interval after its last poll', async () => {
  const r = rig({ stale: 1000, fresh: 5000, failed: 5000 });
  try {
    r.failing.add('failed');
    await r.start();
    await r.advance(2000);
    const off = await r.view();
    assert.deepEqual(r.at, { stale: [0, 2000], fresh: [0], failed: [0, 2000] });
    await r.advance(2950);
    assert.deepEqual(r.at.fresh, [0], 'not before its interval is up');
    await r.advance(50);
    assert.deepEqual(r.at.fresh, [0, 5000], 'one interval after the last poll, not ten');
    off();
  } finally {
    r.done();
  }
});

test('idle: a source that succeeded once and then failed counts as failed', async () => {
  const r = rig({ a: 1000 });
  try {
    await r.start();
    r.failing.add('a');
    await r.advance(10_000);
    assert.deepEqual(r.at.a, [0, 10_000]);
    r.failing.clear();
    await r.advance(100);
    const off = await r.view();
    assert.deepEqual(r.at.a, [0, 10_000, 10_100]);
    await r.advance(1000);
    assert.deepEqual(r.at.a.slice(3), [11_100], 'recovered: normal pace');
    off();
  } finally {
    r.done();
  }
});

test('idle: a lone viewer reloading every 100 ms neither hammers nor starves a healthy source', async () => {
  const r = rig({ a: 1000 });
  try {
    await r.start();
    await r.advance(3000);
    for (let i = 0; i < 100; i++) {
      const off = await r.view();
      await r.advance(50);
      off();
      await r.advance(50);
    }
    const polls = r.at.a.filter((t) => t >= 3000);
    assert.ok(polls.length >= 9 && polls.length <= 11, `${polls.length} polls in 10 intervals of reloading`);
    for (let i = 1; i < polls.length; i++) assert.ok(polls[i] - polls[i - 1] >= 1000, `polls at ${polls.join(', ')}`);
  } finally {
    r.done();
  }
});

for (const [name, shift] of [
  ['a day back', -86_400_000],
  ['slightly back', -1500],
  ['a day forward', 86_400_000],
] as const) {
  test(`idle: the clock set ${name} does not stall polls after wake()`, async () => {
    const r = rig({ a: 1000 });
    try {
      await r.start();
      await r.advance(2000);
      r.shiftClock(shift);
      const off = await r.view();
      await r.advance(1000);
      assert.ok(r.at.a.length >= 2, 'polled within one interval of the viewer arriving');
      const n = r.at.a.length;
      await r.advance(3000);
      assert.equal(r.at.a.length, n + 3, 'and at the normal pace from there');
      off();
    } finally {
      r.done();
    }
  });
}

test('idle: the clock set back while watched does not stall the next viewer either', async () => {
  const r = rig({ a: 1000 });
  try {
    await r.start();
    await r.advance(2000);
    const off = await r.view();
    r.shiftClock(-3_600_000);
    await r.advance(300);
    off();
    const off2 = await r.view();
    const n = r.at.a.length;
    await r.advance(3000);
    assert.equal(r.at.a.length, n + 3);
    off2();
  } finally {
    r.done();
  }
});
