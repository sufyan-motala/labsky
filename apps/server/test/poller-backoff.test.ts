import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import type { Adapter } from '../src/adapters/types.ts';
import { Poller } from '../src/poller.ts';
import { Store } from '../src/store.ts';

const ent = (id: string): Entity => ({ id, kind: 'host', label: id, status: 'ok', source: 'a' });
/** Let the poller's awaited promise chain finish (setImmediate is not faked). */
const settle = () => new Promise<void>((r) => setImmediate(r));
const FIVE_MIN = 5 * 60_000;

/** One adapter whose polls fail while `state.fail` is set; counts calls. Timers are mocked. */
function rig(intervalMs: number, idleFactor: number) {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warn = mock.method(console, 'warn', () => {});
  const state = { calls: 0, fail: true };
  const adapter: Adapter = {
    id: 'a',
    label: 'A',
    intervalMs,
    poll() {
      state.calls++;
      return state.fail ? Promise.reject(new Error('ECONNREFUSED')) : Promise.resolve({ entities: [ent('a:x')] });
    },
  };
  const store = new Store('lab', ['a']);
  const poller = new Poller([adapter], store, idleFactor);
  const done = () => {
    poller.stop();
    mock.timers.reset();
    warn.mock.restore();
  };
  return { store, state, poller, done };
}

/** Advance the fake clock by `ms`, then let any poll it triggered finish. */
async function tick(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await settle();
}

/** Assert the next poll fires after exactly `ms`: not at ms - 1, yes at ms. */
async function expectNextAfter(state: { calls: number }, ms: number, why: string): Promise<void> {
  const before = state.calls;
  await tick(ms - 1);
  assert.equal(state.calls, before, `${why}: not yet at ${ms - 1}ms`);
  await tick(1);
  assert.equal(state.calls, before + 1, `${why}: polled at ${ms}ms`);
}

test('backoff: repeated failures double the delay (interval, 2x, 4x, 8x)', async () => {
  const { state, poller, done } = rig(1000, 1);
  try {
    poller.start();
    await settle(); // failure 1
    assert.equal(state.calls, 1);
    await expectNextAfter(state, 1000, 'after 1 failure'); // failure 2
    await expectNextAfter(state, 2000, 'after 2 failures'); // failure 3
    await expectNextAfter(state, 4000, 'after 3 failures');
    await expectNextAfter(state, 8000, 'after 4 failures');
  } finally {
    done();
  }
});

test('backoff: the delay is capped at 5 minutes, and never shorter than a long interval', async () => {
  const { state, poller, done } = rig(10_000, 1);
  try {
    poller.start();
    await settle();
    // 10s, 20s, 40s, 80s, 160s, then 320s would exceed the cap
    for (const ms of [10_000, 20_000, 40_000, 80_000, 160_000]) await expectNextAfter(state, ms, `step ${ms}`);
    await expectNextAfter(state, FIVE_MIN, 'capped');
    await expectNextAfter(state, FIVE_MIN, 'still capped');
  } finally {
    done();
  }

  const slow = rig(10 * 60_000, 1); // an interval above the cap is the floor, not cut down to it
  try {
    slow.poller.start();
    await settle();
    await expectNextAfter(slow.state, 10 * 60_000, 'long interval, 1 failure');
    await expectNextAfter(slow.state, 10 * 60_000, 'long interval, 2 failures');
  } finally {
    slow.done();
  }
});

test('backoff: a success resets to the normal interval and keeps last-good data/status semantics', async () => {
  const { store, state, poller, done } = rig(1000, 1);
  try {
    state.fail = false;
    poller.start();
    await settle();
    const lastOk = store.getSource('a')!.lastOk;
    state.fail = true;
    await expectNextAfter(state, 1000, 'ok -> fail'); // failure 1
    await expectNextAfter(state, 1000, 'after 1 failure'); // failure 2
    await expectNextAfter(state, 2000, 'after 2 failures'); // failure 3
    assert.equal(store.getSource('a')!.ok, false);
    assert.equal(store.getSource('a')!.error, 'ECONNREFUSED');
    assert.equal(store.getSource('a')!.lastOk, lastOk, 'lastOk survives');
    assert.deepEqual(
      store.snapshot().entities.map((e) => e.id),
      ['a:x'],
    );

    state.fail = false;
    await expectNextAfter(state, 4000, 'after 3 failures'); // success
    assert.equal(store.getSource('a')!.ok, true);
    await expectNextAfter(state, 1000, 'reset after success');
    await expectNextAfter(state, 1000, 'still normal');
  } finally {
    done();
  }
});

test('backoff: wake() and wakeOne() poll at once even while backed off', async () => {
  const { state, poller, done } = rig(1000, 1);
  try {
    poller.start();
    await settle();
    await tick(1000);
    await tick(2000);
    assert.equal(state.calls, 3); // next would be 4 s away
    poller.wake();
    await settle();
    assert.equal(state.calls, 4, 'wake bypasses the backoff');
    await poller.wakeOne('a');
    assert.equal(state.calls, 5, 'wakeOne bypasses the backoff');
    // the failure streak carries on: 5 failures -> 16 s
    await expectNextAfter(state, 16_000, 'streak continues after a failed wake');
  } finally {
    done();
  }
});

test('backoff: the idle factor still multiplies the backed-off delay', async () => {
  const { store, state, poller, done } = rig(1000, 5);
  try {
    poller.start();
    await settle(); // idle, failure 1
    await expectNextAfter(state, 5000, 'idle, 1 failure');
    await expectNextAfter(state, 10_000, 'idle, 2 failures');
    const off = store.subscribe(() => {}); // a watcher: the next delay drops the idle factor
    await expectNextAfter(state, 20_000, 'idle, 3 failures (scheduled before the watcher)');
    await expectNextAfter(state, 8000, 'watched, 4 failures');
    off();
  } finally {
    done();
  }
});
