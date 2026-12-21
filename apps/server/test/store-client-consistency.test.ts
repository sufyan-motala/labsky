// Spec: a client that applies a snapshot and then every later Delta in order ends up with exactly the server's
// entities, and never hits Desync, whatever the order of applyResult / flush / snapshot calls. Entities that leave
// (a source drops them, or a merge/stitch change absorbs them) and come back are the hard part.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Delta, Entity, Snapshot } from '@labsky/model';
import { Store } from '../src/store.ts';
import { Store as WebStore } from '../../web/src/state.ts';

/** Everything crosses the wire as JSON: clients must never share objects with the server. */
const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const byId = (list: Iterable<Entity>): Entity[] => wire([...list].sort((a, b) => (a.id < b.id ? -1 : 1)));

/** A server plus the clients watching it, each fed exactly what the SSE stream would send. */
class Rig {
  server: Store;
  clients: { name: string; store: WebStore }[] = [];
  flushes = 0;
  constructor(order: string[] = ['a', 'b']) {
    this.server = new Store('lab', order);
    // Like the SSE stream: clients get every delta the store broadcasts, including flushes a snapshot triggers.
    this.server.subscribe(({ delta }) => {
      for (const c of this.clients) {
        assert.doesNotThrow(() => c.store.applyDelta(wire(delta)), `${c.name} threw on flush ${this.flushes}`);
      }
    });
  }
  /** A client connecting now: fresh snapshot, then every later delta. */
  connect(name = `c${this.clients.length}`): WebStore {
    const store = new WebStore();
    store.applySnapshot(wire(this.server.snapshot() as Snapshot));
    this.clients.push({ name, store });
    return store;
  }
  disconnect(i: number): void {
    this.clients.splice(i, 1);
  }
  /** Flush (the subscription delivers it; no client may throw), then check every client against the server. */
  flush(why = ''): Delta | null {
    this.flushes++;
    const d = this.server.flush(); // delivered to every client by the subscription
    this.check(why);
    return d;
  }
  check(why = ''): void {
    const want = byId(this.server.snapshot().entities);
    for (const c of this.clients) {
      assert.deepEqual(byId(c.store.entities.values()), want, `${c.name} differs after flush ${this.flushes} ${why}`);
    }
  }
}

const svc = (id: string, over: Partial<Entity> = {}): Entity => ({
  id,
  kind: 'service',
  label: id.split(':')[1],
  status: 'ok',
  source: id.split(':')[0],
  metrics: { cpu: 0.1 },
  ...over,
});

const hostOf = (id: string, key: string, over: Partial<Entity> = {}): Entity =>
  svc(id, { kind: 'host', keys: [key], ...over });

// ---- one source drops an entity and reports it again ----

test('dropped and back identical before the flush: gap client and earlier client both hold it', () => {
  const r = new Rig();
  r.server.applyResult('a', [svc('a:1'), svc('a:2')]);
  r.flush();
  r.connect('before');
  r.server.applyResult('a', [svc('a:2')]);
  r.connect('gap'); // snapshot without a:1
  r.server.applyResult('a', [svc('a:1'), svc('a:2')]);
  r.flush();
  r.connect('after');
  r.flush();
});

test('dropped and back changed before the flush: every client gets the new fields', () => {
  const r = new Rig();
  r.server.applyResult('a', [svc('a:1', { detail: 'x', metrics: { cpu: 0.1, temp: 40 } }), svc('a:2')]);
  r.flush();
  r.connect('before');
  r.server.applyResult('a', [svc('a:2')]);
  r.connect('gap');
  r.server.applyResult('a', [svc('a:1', { status: 'warn', metrics: { cpu: 0.5 } }), svc('a:2')]);
  r.flush();
});

test('gone and back several times between two flushes, with a snapshot in every state', () => {
  const r = new Rig();
  r.server.applyResult('a', [svc('a:1'), svc('a:2')]);
  r.flush();
  r.connect('before');
  const states: Entity[][] = [
    [svc('a:2')],
    [svc('a:1'), svc('a:2')],
    [svc('a:2')],
    [svc('a:1', { metrics: { cpu: 0.3 } }), svc('a:2')],
    [svc('a:2')],
    [svc('a:1'), svc('a:2')],
  ];
  for (const [i, s] of states.entries()) {
    r.server.applyResult('a', s);
    r.connect(`gap${i}`);
  }
  r.flush('after several returns');
  r.server.applyResult('a', [svc('a:1', { metrics: { cpu: 0.9 } }), svc('a:2')]);
  r.flush('a later patch');
});

test('gone in one flush, back in a later one: clients that snapshotted while it was gone get it', () => {
  for (const back of [svc('a:1'), svc('a:1', { label: 'renamed', metrics: { cpu: 0.7 } })]) {
    const r = new Rig();
    r.server.applyResult('a', [svc('a:1'), svc('a:2')]);
    r.flush();
    r.connect('before');
    r.server.applyResult('a', [svc('a:2')]);
    r.flush('removal');
    r.connect('gap');
    r.server.applyResult('a', [back, svc('a:2')]);
    r.flush('return');
    r.server.applyResult('a', [svc('a:2')]);
    r.connect('gap2');
    r.server.applyResult('a', [back, svc('a:2')]);
    r.flush('second return');
  }
});

test('new entity seen by a snapshot, gone and back before it was ever flushed', () => {
  const r = new Rig();
  r.server.applyResult('a', [svc('a:2')]);
  r.flush();
  r.connect('before');
  r.server.applyResult('a', [svc('a:1'), svc('a:2')]);
  r.connect('saw-new');
  r.server.applyResult('a', [svc('a:2')]);
  r.connect('gap');
  r.server.applyResult('a', [svc('a:1', { metrics: { cpu: 0.4 } }), svc('a:2')]);
  r.flush();
});

// ---- a merged body changes between flushes (no disappearance) ----

test('changed and changed back between flushes: a client that snapshotted the middle state is restored', () => {
  const r = new Rig();
  r.server.applyResult('a', [svc('a:1', { detail: 'x', metrics: { cpu: 0.1 } })]);
  r.flush();
  r.connect('before');
  r.server.applyResult('a', [svc('a:1', { status: 'warn', metrics: { cpu: 0.6, temp: 50 } })]);
  r.connect('middle');
  r.server.applyResult('a', [svc('a:1', { detail: 'x', metrics: { cpu: 0.1 } })]);
  r.flush('reverted');
});

// ---- disappearing through stitching (shared keys), two sources ----

test('absorbed by a merge and split out again (shared key added then removed)', () => {
  const r = new Rig(['a', 'b']);
  r.server.applyResult('a', [hostOf('a:h', 'host:k1', { metrics: { cpu: 0.2 } })]);
  r.server.applyResult('b', [hostOf('b:h', 'host:k2', { metrics: { temp: 30 } })]);
  r.flush();
  r.connect('before');
  r.server.applyResult('b', [hostOf('b:h', 'host:k1', { metrics: { temp: 30 } })]); // merges into a:h
  r.connect('merged');
  r.server.applyResult('b', [hostOf('b:h', 'host:k2', { metrics: { temp: 30 } })]); // splits out again
  r.connect('split');
  r.flush('merge and split in one flush');
  r.server.applyResult('b', [hostOf('b:h', 'host:k1', { metrics: { temp: 31 } })]);
  r.flush('merged');
  r.connect('merged2');
  r.server.applyResult('b', [hostOf('b:h', 'host:k2', { metrics: { temp: 31 } })]);
  r.flush('split again');
});

test('primary flips between sources (weak toggles) and back, between and across flushes', () => {
  const r = new Rig(['a', 'b']);
  const a = (weak: boolean) => hostOf('a:h', 'host:k1', { weak: weak || undefined, metrics: { cpu: 0.2 } });
  const b = hostOf('b:h', 'host:k1', { metrics: { cpu: 0.4 } });
  r.server.applyResult('a', [a(false), svc('a:s', { parent: 'a:h' })]);
  r.server.applyResult('b', [b]);
  r.flush();
  r.connect('before');
  r.server.applyResult('a', [a(true), svc('a:s', { parent: 'a:h' })]); // b:h becomes primary, a:h disappears
  r.connect('flipped');
  r.server.applyResult('a', [a(false), svc('a:s', { parent: 'a:h' })]); // and back
  r.flush('flip and back');
  r.server.applyResult('a', [a(true), svc('a:s', { parent: 'a:h' })]);
  r.flush('flipped');
  r.connect('flipped2');
  r.server.applyResult('a', [a(false), svc('a:s', { parent: 'a:h' })]);
  r.flush('flipped back');
});

test('one source drops its member of a merged body while the other keeps reporting it', () => {
  const r = new Rig(['a', 'b']);
  r.server.applyResult('a', [hostOf('a:h', 'host:k1', { metrics: { cpu: 0.2 } })]);
  r.server.applyResult('b', [hostOf('b:h', 'host:k1', { metrics: { temp: 30 } })]);
  r.flush();
  r.connect('before');
  r.server.applyResult('a', []); // merged a:h gone, b:h appears alone
  r.connect('gap');
  r.server.applyResult('a', [hostOf('a:h', 'host:k1', { metrics: { cpu: 0.2 } })]);
  r.flush('back before flush');
  r.server.applyResult('a', []);
  r.flush('gone');
  r.connect('gap2');
  r.server.applyResult('a', [hostOf('a:h', 'host:k1', { metrics: { cpu: 0.3 } })]);
  r.flush('back after flush');
});

// ---- property test: random op sequences, fixed seed ----

/** mulberry32: tiny deterministic PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('property: random applyResult/snapshot/flush sequences keep every client equal to the server', () => {
  const rnd = prng(0x1abc5);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const ids = { a: ['a:1', 'a:2', 'a:3'], b: ['b:1', 'b:2'] } as const;
  const keyChoices = [undefined, ['host:k1'], ['host:k2']] as const;
  const randomEntity = (id: string): Entity => {
    const metrics: Record<string, number> = { cpu: pick([0.1, 0.2]) };
    if (rnd() < 0.4) metrics.temp = pick([30, 40]);
    const keys = pick(keyChoices);
    return svc(id, {
      kind: keys ? 'host' : 'service',
      status: pick(['ok', 'ok', 'warn'] as const),
      metrics,
      ...(keys ? { keys: [...keys] } : {}),
      ...(rnd() < 0.3 ? { weak: true } : {}),
      ...(rnd() < 0.3 ? { detail: pick(['d1', 'd2']) } : {}),
      ...(rnd() < 0.2 ? { parent: pick(['key:host:k1', 'a:1', 'b:1']) } : {}),
    });
  };
  const SEQUENCES = 300;
  let flushes = 0;
  for (let seq = 0; seq < SEQUENCES; seq++) {
    const r = new Rig(['a', 'b']);
    const log: string[] = [];
    try {
      const steps = 10 + Math.floor(rnd() * 30);
      for (let i = 0; i < steps; i++) {
        const x = rnd();
        if (x < 0.5) {
          const src = pick(['a', 'b'] as const);
          const ents = ids[src].filter(() => rnd() < 0.6).map(randomEntity);
          log.push(`apply ${src} ${JSON.stringify(ents)}`);
          r.server.applyResult(src, ents);
        } else if (x < 0.7) {
          log.push('connect');
          r.connect(`c${i}`);
        } else if (x < 0.75 && r.clients.length) {
          log.push('disconnect');
          r.disconnect(Math.floor(rnd() * r.clients.length));
        } else {
          log.push('flush');
          r.flush();
          flushes++;
        }
      }
      log.push('flush (final)');
      r.flush('final');
      flushes++;
    } catch (err) {
      // The reporter prints an AssertionError's diff, not its message: rethrow so the op log is shown.
      throw new Error(`${(err as Error).message}\nsequence #${seq}:\n  ${log.join('\n  ')}`, { cause: err });
    }
  }
  assert.ok(flushes > SEQUENCES, 'the sequences really flushed');
});
