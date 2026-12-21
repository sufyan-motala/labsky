import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import type { Adapter, PollResult } from '../src/adapters/types.ts';
import { Poller } from '../src/poller.ts';
import { MAX_EDGES, MAX_ENTITIES, sanitiseResult } from '../src/sanitise.ts';
import { Store } from '../src/store.ts';

const settle = () => new Promise<void>((r) => setImmediate(r));
const ent = (id: string, source: string, extra: Partial<Entity> = {}): Entity => ({
  id,
  kind: 'host',
  label: id,
  status: 'ok',
  source,
  ...extra,
});

/** A scripted adapter: `next` decides each poll. */
function fake(id: string, intervalMs = 1000) {
  const state = {
    calls: 0,
    signals: [] as AbortSignal[],
    next: (_s: AbortSignal): Promise<PollResult> => Promise.resolve({ entities: [ent(`${id}:x`, id)] }),
  };
  const adapter: Adapter = {
    id,
    label: id.toUpperCase(),
    intervalMs,
    poll(signal) {
      state.calls++;
      state.signals.push(signal);
      return state.next(signal);
    },
  };
  return { adapter, state };
}

function rig() {
  mock.timers.enable({ apis: ['setTimeout'] });
  const bad = fake('bad');
  const good = fake('good');
  const store = new Store('lab', ['bad', 'good']);
  const poller = new Poller([bad.adapter, good.adapter], store, 1); // idleFactor 1: next poll one interval later
  const done = () => (poller.stop(), mock.timers.reset());
  const ids = () =>
    store
      .snapshot()
      .entities.map((e) => e.id)
      .sort();
  return { bad, good, store, poller, done, ids };
}

const assertSerialises = (store: Store) => {
  const json = JSON.stringify(store.snapshot());
  assert.ok(json.length > 2);
  JSON.parse(json);
  return json;
};

test('isolation: a hanging adapter that honours the signal is cut off and the healthy one keeps its schedule', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { bad, good, store, poller, done, ids } = rig();
  try {
    bad.state.next = (s) => new Promise((_, rej) => s.addEventListener('abort', () => rej(new Error('aborted'))));
    poller.start();
    await settle();
    assert.equal(good.state.calls, 1);
    assert.equal(store.getSource('good')?.ok, true);

    mock.timers.tick(1000); // bad's timeout fires; good's next poll is due
    await settle();
    assert.equal(store.getSource('bad')?.ok, false);
    assert.equal(good.state.calls, 2, 'healthy adapter polled on schedule');
    assert.deepEqual(ids(), ['good:x']);
    assertSerialises(store);
  } finally {
    done();
    warn.mock.restore();
  }
});

test('isolation: a hanging adapter that IGNORES the signal is still cut off, reported failed, and rescheduled', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { bad, good, store, poller, done } = rig();
  try {
    bad.state.next = () => new Promise(() => {}); // never settles, never looks at the signal
    poller.start();
    await settle();
    mock.timers.tick(1000);
    await settle();
    assert.equal(store.getSource('bad')?.ok, false);
    assert.match(store.getSource('bad')?.error ?? '', /timed out/);
    assert.equal(good.state.calls, 2);

    // It must be polled again (not stuck in `running` forever), and wake() must reach it.
    mock.timers.tick(1000);
    await settle();
    assert.ok(bad.state.calls >= 2, 'hung adapter is retried');
    assert.equal(bad.state.signals[0]!.aborted, true, 'the signal is aborted so a cooperative adapter can stop');
    bad.state.next = () => Promise.resolve({ entities: [ent('bad:back', 'bad')] });
    mock.timers.tick(1000); // poll 2 times out and reschedules
    await settle();
    poller.wake(); // not running any more, so wake() reaches it
    await settle();
    assert.equal(store.getSource('bad')?.ok, true, 'recovers once it answers again');
  } finally {
    done();
    warn.mock.restore();
  }
});

test('isolation: a throwing adapter keeps last-good data and flags the source while others continue', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { bad, good, store, poller, done, ids } = rig();
  try {
    poller.start();
    await settle();
    assert.deepEqual(ids(), ['bad:x', 'good:x']);

    bad.state.next = () => Promise.reject(new Error('boom'));
    good.state.next = () => Promise.resolve({ entities: [ent('good:y', 'good')] });
    mock.timers.tick(1000);
    await settle();
    assert.equal(store.getSource('bad')?.ok, false);
    assert.equal(store.getSource('bad')?.error, 'boom');
    assert.equal(store.getSource('good')?.ok, true);
    assert.deepEqual(ids(), ['bad:x', 'good:y'], 'bad keeps last-good, good moved on');

    // synchronous throw (not a rejected promise) is contained too
    bad.state.next = () => {
      throw new Error('sync boom');
    };
    mock.timers.tick(1000);
    await settle();
    assert.equal(store.getSource('bad')?.error, 'sync boom');
    assert.deepEqual(ids(), ['bad:x', 'good:y']);
    assertSerialises(store);
  } finally {
    done();
    warn.mock.restore();
  }
});

const circular = (): Entity => {
  const e = ent('bad:circ', 'bad') as Entity & { self?: unknown };
  e.self = e;
  return e;
};
const garbage: [string, () => unknown][] = [
  ['null result', () => null],
  ['undefined result', () => undefined],
  ['a string result', () => 'oops'],
  ['entities is not an array', () => ({ entities: { id: 'bad:x' } })],
  ['entities is a string', () => ({ entities: 'bad:x' })],
  ['edges is not an array', () => ({ entities: [ent('bad:ok', 'bad')], edges: 'nope' })],
  ['null / primitive entries', () => ({ entities: [null, 7, 'x', undefined, ent('bad:ok', 'bad')] })],
  ['entity without id', () => ({ entities: [{ kind: 'host', label: 'no id', status: 'ok' }] })],
  ['entity with numeric id', () => ({ entities: [{ ...ent('x', 'bad'), id: 5 }] })],
  [
    'NaN / Infinity metrics',
    () => ({ entities: [ent('bad:n', 'bad', { metrics: { cpu: NaN, rx: Infinity, tx: -Infinity } })] }),
  ],
  ['string metrics', () => ({ entities: [ent('bad:s', 'bad', { metrics: { cpu: 'high' as unknown as number } })] })],
  [
    'metrics is an array/number',
    () => ({ entities: [ent('bad:m', 'bad', { metrics: 5 as unknown as Record<string, number> })] }),
  ],
  ['keys is not an array', () => ({ entities: [ent('bad:k', 'bad', { keys: 'host:a' as unknown as string[] })] })],
  [
    'keys with non-strings',
    () => ({ entities: [ent('bad:k2', 'bad', { keys: [1, null, 'host:b'] as unknown as string[] })] }),
  ],
  ['parent of the wrong type', () => ({ entities: [ent('bad:p', 'bad', { parent: { a: 1 } as unknown as string })] })],
  ['label of the wrong type', () => ({ entities: [ent('bad:l', 'bad', { label: null as unknown as string })] })],
  ['circular entity', () => ({ entities: [circular()] })],
  ['huge entity count', () => ({ entities: Array.from({ length: 200_000 }, (_, i) => ent(`bad:${i}`, 'bad')) })],
  [
    'huge strings',
    () => ({ entities: [ent('bad:big', 'bad', { label: 'L'.repeat(5_000_000), detail: 'D'.repeat(5_000_000) })] }),
  ],
  [
    'edges with junk',
    () => ({
      entities: [ent('bad:ok', 'bad')],
      edges: [null, { id: 1 }, { id: 'e', from: 'a', to: 'b', kind: 'link', rate: NaN }],
    }),
  ],
  [
    'entity self-parent and duplicate ids',
    () => ({ entities: [ent('bad:d', 'bad', { parent: 'bad:d' }), ent('bad:d', 'bad')] }),
  ],
];

for (const [name, make] of garbage) {
  test(`isolation: garbage (${name}) never throws out of the poller, never corrupts the snapshot or other adapters`, async () => {
    const warn = mock.method(console, 'warn', () => {});
    const { bad, good, store, poller, done } = rig();
    try {
      poller.start();
      await settle();
      const goodBefore = JSON.stringify(store.snapshot().entities.filter((e) => e.source === 'good'));

      bad.state.next = () => Promise.resolve(make() as PollResult);
      mock.timers.tick(1000);
      await settle();
      mock.timers.tick(1000); // and again: the poller must still be scheduling
      await settle();
      assert.ok(bad.state.calls >= 3, 'poller kept polling');
      assert.ok(good.state.calls >= 3, 'healthy adapter kept polling');

      const snap = store.snapshot(); // must not throw
      const json = assertSerialises(store);
      assert.ok(!json.includes('null,'.repeat(3)), 'no runaway nulls');
      assert.ok(json.length < 1_000_000, `snapshot stays bounded (${json.length} bytes)`);
      assert.equal(
        JSON.stringify(snap.entities.filter((e) => e.source === 'good')),
        goodBefore,
        "the healthy adapter's entities are untouched",
      );
      for (const e of snap.entities) {
        assert.equal(typeof e.id, 'string', 'every entity has a string id');
        for (const v of Object.values(e.metrics ?? {})) assert.ok(Number.isFinite(v), 'metrics are finite numbers');
      }
      for (const ed of snap.edges) assert.ok(ed.rate === undefined || Number.isFinite(ed.rate));
      assert.ok(store.flush() !== undefined); // delta building survives too
      assert.equal(store.getSource('good')?.ok, true);
    } finally {
      done();
      warn.mock.restore();
    }
  });
}

test('isolation: after failure, hang and garbage together the snapshot still builds and serialises with the healthy data', async () => {
  const warn = mock.method(console, 'warn', () => {});
  mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Store('lab', ['t', 'h', 'g', 'ok']);
  const t = fake('t');
  const h = fake('h');
  const g = fake('g');
  const ok = fake('ok');
  t.state.next = () => Promise.reject(new Error('down'));
  h.state.next = () => new Promise(() => {});
  g.state.next = () => Promise.resolve({ entities: [{ id: 5 }, null, circular()] } as unknown as PollResult);
  const poller = new Poller([t.adapter, h.adapter, g.adapter, ok.adapter], store, 1);
  try {
    poller.start();
    await settle();
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(1000);
      await settle();
    }
    const snap = store.snapshot();
    assert.deepEqual(
      snap.entities.map((e) => e.id),
      ['bad:circ', 'ok:x'], // the circular entity is rebuilt from its known fields only
    );
    assert.equal(snap.sources.find((s) => s.id === 'ok')?.ok, true);
    assert.equal(snap.sources.find((s) => s.id === 't')?.ok, false);
    assert.equal(snap.sources.find((s) => s.id === 'h')?.ok, false);
    JSON.parse(JSON.stringify(snap));
    assert.ok(snap.rev > 0, 'the healthy data went out as a delta');
    assert.equal(store.flush(), null, 'a snapshot leaves nothing unflushed');
  } finally {
    poller.stop();
    mock.timers.reset();
    warn.mock.restore();
  }
});

test('isolation: a result that arrives after the cutoff is ignored, even when it is valid', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { bad, store, poller, done, ids } = rig();
  try {
    let late: ((r: PollResult) => void) | undefined;
    bad.state.next = () => new Promise((res) => (late = res)); // ignores the signal, answers only when told
    poller.start();
    await settle();
    mock.timers.tick(1000); // cutoff fires
    await settle();
    assert.equal(store.getSource('bad')?.ok, false);

    bad.state.next = () => new Promise(() => {}); // later polls hang, so only the stale answer could change state
    late?.({ entities: [ent('bad:late', 'bad')] }); // the first poll finally answers
    await settle();
    mock.timers.tick(1000); // and across a reschedule nothing changes either
    await settle();
    assert.equal(store.getSource('bad')?.ok, false, 'late answer must not flip the source back to ok');
    assert.ok(!ids().includes('bad:late'), 'late entities never reach the store');
  } finally {
    done();
    warn.mock.restore();
  }
});

test('isolation: truncation by the entity cap is logged once, and again after a clean poll', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { bad, poller, done } = rig();
  try {
    const big = (n: number): PollResult => ({ entities: Array.from({ length: n }, (_, i) => ent(`bad:${i}`, 'bad')) });
    const lines = () => warn.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes('truncated'));
    bad.state.next = () => Promise.resolve(big(MAX_ENTITIES + 5));
    poller.start();
    await settle();
    assert.equal(lines().length, 1);
    assert.match(lines()[0]!, /\[bad\] result truncated: \d+ entities/);
    mock.timers.tick(1000);
    await settle();
    assert.equal(lines().length, 1, 'no repeat while it stays capped');
    bad.state.next = () => Promise.resolve(big(3));
    mock.timers.tick(1000);
    await settle();
    bad.state.next = () => Promise.resolve(big(MAX_ENTITIES + 5));
    mock.timers.tick(1000);
    await settle();
    assert.equal(lines().length, 2, 'a new episode logs again');
  } finally {
    done();
    warn.mock.restore();
  }
});

test('sanitise: unknown kind becomes service, unknown category is dropped, known values pass', () => {
  const r = sanitiseResult({
    entities: [
      { id: 'a', kind: 'spaceship', category: 'weird' },
      { id: 'b', kind: 'host', category: 'media' },
      { id: 'c', kind: 42, category: {} },
    ],
  });
  const [a, b, c] = r.entities;
  assert.equal(a!.kind, 'service');
  assert.equal(a!.category, undefined);
  assert.equal(b!.kind, 'host');
  assert.equal(b!.category, 'media');
  assert.equal(c!.kind, 'service');
  assert.equal(c!.category, undefined);
});

test('isolation: the edge cap is logged too, in the same line as the entity cap', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const { bad, poller, done, store } = rig();
  try {
    bad.state.next = () =>
      Promise.resolve({
        entities: [ent('bad:a', 'bad'), ent('bad:b', 'bad')],
        edges: Array.from({ length: MAX_EDGES + 1 }, (_, i) => ({
          id: `e${i}`,
          from: 'bad:a',
          to: 'bad:b',
          kind: 'net' as const,
        })),
      });
    poller.start();
    await settle();
    const lines = warn.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes('truncated'));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /\[bad\] result truncated: \d+ edges, keeping the first 20000/);
    assert.equal(store.getSource('bad')?.ok, true, 'truncation is not a failure');
  } finally {
    done();
    warn.mock.restore();
  }
});
