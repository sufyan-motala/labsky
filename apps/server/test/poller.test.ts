import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import type { Adapter } from '../src/adapters/types.ts';
import { Poller } from '../src/poller.ts';
import { Store } from '../src/store.ts';

const ent = (id: string): Entity => ({ id, kind: 'host', label: id, status: 'ok', source: 'a' });
/** Let the poller's awaited promise chain finish (setImmediate is not faked). */
const settle = () => new Promise<void>((r) => setImmediate(r));

/** An adapter whose next poll result is scripted; counts calls and records the signals it was given. */
function scripted(intervalMs = 1000) {
  const state = {
    calls: 0,
    next: (): Promise<{ entities: Entity[] }> => Promise.resolve({ entities: [ent('a:x')] }),
    signals: [] as AbortSignal[],
  };
  const adapter: Adapter = {
    id: 'a',
    label: 'A',
    intervalMs,
    poll(signal) {
      state.calls++;
      state.signals.push(signal);
      return state.next();
    },
  };
  return { adapter, state };
}

function rig(intervalMs = 1000, idleFactor = 5) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const store = new Store('lab', ['a']);
  const { adapter, state } = scripted(intervalMs);
  const poller = new Poller([adapter], store, idleFactor);
  return { store, state, poller, done: () => (poller.stop(), mock.timers.reset()) };
}

test('poller: first poll marks the source starting, then ok with the entities', async () => {
  const { store, state, poller, done } = rig();
  try {
    poller.start();
    assert.equal(store.getSource('a')?.error, 'starting');
    await settle();
    assert.equal(state.calls, 1);
    assert.equal(store.getSource('a')?.ok, true);
    assert.deepEqual(
      store.snapshot().entities.map((e) => e.id),
      ['a:x'],
    );
  } finally {
    done();
  }
});

test('poller: a failing poll keeps the last good entities, marks the source failed, and recovers', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { store, state, poller, done } = rig();
  try {
    poller.start();
    await settle();
    const lastOk = store.getSource('a')!.lastOk;
    assert.ok(lastOk);

    state.next = () => Promise.reject(new Error('boom'));
    mock.timers.tick(5000); // idle (no watchers): interval * idleFactor
    await settle();
    assert.equal(state.calls, 2);
    const failed = store.getSource('a')!;
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'boom');
    assert.equal(failed.lastOk, lastOk, 'lastOk survives the failure');
    assert.deepEqual(
      store.snapshot().entities.map((e) => e.id),
      ['a:x'],
      'last-good data stays',
    );
    assert.equal(warn.mock.callCount(), 1, 'logged once, on the ok -> failed edge');

    mock.timers.tick(5000);
    await settle();
    assert.equal(state.calls, 3);
    assert.equal(warn.mock.callCount(), 1, 'a repeat failure is not logged again');

    state.next = () => Promise.resolve({ entities: [ent('a:y')] });
    mock.timers.tick(10000); // two failures in a row: the delay has doubled (backoff)
    await settle();
    assert.equal(store.getSource('a')!.ok, true);
    assert.equal(store.getSource('a')!.error, undefined);
    assert.deepEqual(
      store.snapshot().entities.map((e) => e.id),
      ['a:y'],
      'recovered data replaces the old',
    );
  } finally {
    done();
    warn.mock.restore();
  }
});

test('poller: error text is truncated to 160 chars and non-Errors are stringified', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { store, state, poller, done } = rig();
  try {
    state.next = () => Promise.reject('x'.repeat(500));
    poller.start();
    await settle();
    assert.equal(store.getSource('a')!.error, 'x'.repeat(160));
  } finally {
    done();
    warn.mock.restore();
  }
});

test('poller: with nobody watching the next poll waits interval * idleFactor; with a watcher, one interval', async () => {
  const { store, state, poller, done } = rig(1000, 5);
  try {
    poller.start();
    await settle();
    mock.timers.tick(4999);
    await settle();
    assert.equal(state.calls, 1, 'idle: not yet');
    mock.timers.tick(1);
    await settle();
    assert.equal(state.calls, 2);

    const off = store.subscribe(() => {});
    // the idle timer scheduled after poll 2 is already 5 s long; the watcher shortens the one scheduled after poll 3
    mock.timers.tick(5000);
    await settle();
    assert.equal(state.calls, 3);
    mock.timers.tick(999);
    await settle();
    assert.equal(state.calls, 3);
    mock.timers.tick(1);
    await settle();
    assert.equal(state.calls, 4, 'watched: one interval');
    off();
  } finally {
    done();
  }
});

test('poller: idleFactor below 1 is clamped to 1', async () => {
  const { state, poller, done } = rig(1000, 0.1);
  try {
    poller.start();
    await settle();
    mock.timers.tick(1000);
    await settle();
    assert.equal(state.calls, 2);
    mock.timers.tick(999);
    await settle();
    assert.equal(state.calls, 2, 'never faster than the interval');
  } finally {
    done();
  }
});

test('poller: wake() polls now instead of waiting out the idle delay, and skips an adapter mid-poll', async () => {
  const { state, poller, done } = rig(1000, 5);
  try {
    poller.start();
    await settle();
    assert.equal(state.calls, 1);
    mock.timers.tick(1000); // the last answer is one interval old: no longer fresh
    poller.wake();
    await settle();
    assert.equal(state.calls, 2, 'immediate');
    mock.timers.tick(4999);
    await settle();
    assert.equal(state.calls, 2, 'the old timer was cancelled; the new one is a full delay');

    let release!: () => void;
    state.next = () => new Promise((r) => (release = () => r({ entities: [] })));
    mock.timers.tick(1);
    await settle();
    assert.equal(state.calls, 3);
    poller.wake(); // still running
    await settle();
    assert.equal(state.calls, 3, 'no overlapping polls');
    release();
    await settle();
  } finally {
    done();
  }
});

test('poller: wake() does not repeat a poll that succeeded within its interval, but drops the idle delay', async () => {
  const { store, state, poller, done } = rig(1000, 5);
  try {
    poller.start();
    await settle();
    store.subscribe(() => {});
    mock.timers.tick(400);
    for (let i = 0; i < 5; i++) poller.wake(); // a page reloading over and over
    await settle();
    assert.equal(state.calls, 1, 'still fresh');
    mock.timers.tick(599);
    await settle();
    assert.equal(state.calls, 1);
    mock.timers.tick(1);
    await settle();
    assert.equal(state.calls, 2, 'polled one interval after the last poll, not after the idle delay');
  } finally {
    done();
  }
});

test('poller: reloading the only page retries a failing source once, then keeps to its backoff', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { store, state, poller, done } = rig(1000, 5);
  const wake = async () => (poller.wake(), await settle());
  try {
    state.next = () => Promise.reject(new Error('down'));
    poller.start();
    await settle();
    store.subscribe(() => {});
    await wake();
    assert.equal(state.calls, 2, 'the first page load retries at once');
    for (let i = 0; i < 19; i++) {
      mock.timers.tick(100);
      await wake();
    }
    assert.equal(state.calls, 2, 'reloads within the 2 s backoff do not poll');
    mock.timers.tick(100);
    await settle();
    assert.equal(state.calls, 3, 'the reloads did not push the retry back either');

    state.next = () => Promise.resolve({ entities: [ent('a:x')] });
    mock.timers.tick(4000);
    await settle();
    assert.equal(store.getSource('a')!.ok, true);
    state.next = () => Promise.reject(new Error('down again'));
    mock.timers.tick(1000);
    await settle();
    assert.equal(state.calls, 5);
    await wake();
    assert.equal(state.calls, 6, 'a new failure streak gets its own immediate retry');
  } finally {
    done();
    warn.mock.restore();
  }
});

test('poller: wake() after a long idle stretch drops the idle delay of a failing source that was already retried', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { state, poller, done } = rig(1000, 5);
  try {
    state.next = () => Promise.reject(new Error('down'));
    poller.start();
    await settle();
    poller.wake();
    await settle();
    assert.equal(state.calls, 2); // idle: the next poll is 2 s * 5 away
    mock.timers.tick(500);
    poller.wake();
    mock.timers.tick(1499);
    await settle();
    assert.equal(state.calls, 2);
    mock.timers.tick(1);
    await settle();
    assert.equal(state.calls, 3, 'after the backoff, not the idle delay');
    mock.timers.tick(4000); // past the 4 s backoff, idle delay still running
    poller.wake();
    await settle();
    assert.equal(state.calls, 4, 'already due: at once');
  } finally {
    done();
    warn.mock.restore();
  }
});

for (const [name, fail] of [
  ['an answering', false],
  ['a failing', true],
] as const) {
  test(`poller: a delay too long for setTimeout does not turn into a busy loop (${name} source)`, async () => {
    // Real timers: the overflow to 1 ms is the runtime's, the mock clock does not have it.
    const warn = mock.method(console, 'warn', () => {});
    const { adapter, state } = scripted(15_000);
    if (fail) state.next = () => Promise.reject(new Error('down'));
    const poller = new Poller([adapter], new Store('lab', ['a']), 200_000);
    try {
      poller.start();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(state.calls, 1);
    } finally {
      poller.stop();
      warn.mock.restore();
    }
  });
}

test('poller: wakeOne() polls only that adapter and resolves when it is done; unknown ids are a no-op', async () => {
  const { state, poller, done } = rig(1000, 5);
  try {
    poller.start();
    await settle();
    await poller.wakeOne('nope');
    assert.equal(state.calls, 1);
    await poller.wakeOne('a');
    assert.equal(state.calls, 2);
  } finally {
    done();
  }
});

test('poller: stop() cancels timers and a poll finishing afterwards schedules nothing', async () => {
  const { state, poller, done } = rig(1000, 1);
  try {
    poller.start();
    await settle();
    poller.stop();
    mock.timers.tick(10000);
    await settle();
    assert.equal(state.calls, 1);
  } finally {
    done();
  }
});

test('poller: each poll gets an abort signal; a poll that outlives it fails as a timeout and keeps last-good data', async () => {
  const warn = mock.method(console, 'warn', () => {});
  // AbortSignal.timeout is a runtime timer that node's mock clock cannot fake, so use a tiny real interval.
  const store = new Store('lab', ['a']);
  const { adapter, state } = scripted(25);
  const poller = new Poller([adapter], store, 1);
  try {
    poller.start();
    await settle();
    assert.equal(store.getSource('a')!.ok, true);
    assert.equal(state.signals[0].aborted, false);

    state.next = () =>
      new Promise((_, reject) => {
        const sig = state.signals.at(-1)!; // pushed by poll() just before next()
        sig.addEventListener('abort', () => reject(new Error('a: timed out')), { once: true });
      });
    // the second poll starts after ~25 ms; wait for its signal to fire at 25 ms more
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (store.getSource('a')!.ok === false) clearInterval(t), resolve();
      }, 5);
    });
    assert.equal(store.getSource('a')!.error, 'a: timed out');
    assert.deepEqual(
      store.snapshot().entities.map((e) => e.id),
      ['a:x'],
    );
    assert.ok(state.signals[1].aborted, 'the signal that was handed out did fire');
  } finally {
    poller.stop();
    warn.mock.restore();
  }
});
