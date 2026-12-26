/// <reference types="node" />
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { LabEvent, Snapshot } from '@labsky/model';
import { Store, connect, type Change } from '../src/state.ts';

const ev = (id: number, ts: number): LabEvent => ({ id, ts, source: 'd', level: 'info', text: 'e' + id });

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  rev: 1,
  site: 'lab',
  entities: [{ id: 'h', kind: 'host', label: 'h', status: 'ok', source: 'd' }],
  edges: [],
  events: [],
  sources: [],
  ...over,
});

class FakeES {
  static made: FakeES[] = [];
  handlers: Record<string, (m?: unknown) => void> = {};
  closed = false;
  constructor() {
    FakeES.made.push(this);
  }
  addEventListener(n: string, f: (m?: unknown) => void) {
    this.handlers[n] = f;
  }
  close() {
    this.closed = true;
  }
  send(name: string, data: unknown) {
    this.handlers[name]({ data: JSON.stringify(data) });
  }
}

/** Runs `fn` with a fake EventSource and console.warn/error captured. */
function withFakes(t: TestContext, fn: (logs: unknown[][]) => void): void {
  t.mock.timers.enable({ apis: ['setTimeout'] }); // watchdog and retry timers stay fake
  const g = globalThis as unknown as { EventSource: unknown };
  const prev = g.EventSource;
  const { warn, error } = console;
  const logs: unknown[][] = [];
  console.warn = (...a: unknown[]) => logs.push(a);
  console.error = (...a: unknown[]) => logs.push(a);
  FakeES.made = [];
  g.EventSource = FakeES;
  try {
    fn(logs);
  } finally {
    g.EventSource = prev;
    console.warn = warn;
    console.error = error;
  }
}

test('A3: the same snapshot applied twice (events ordered by ts, not id) prints nothing the second time', () => {
  const st = new Store();
  const seen: Change[] = [];
  st.on((c) => seen.push(c));
  // Seeded history: id 7 is older (by ts) than id 6, so the server lists it first.
  const s = snap({ events: [ev(7, 100), ev(6, 200)] });
  st.applySnapshot(s);
  assert.deepEqual(
    seen[0].events.map((e) => e.id),
    [7, 6],
  );
  st.applySnapshot(s);
  assert.deepEqual(seen[1].events, [], 'reconnect must not reprint the log');
  assert.equal(st.recent.length, 2, 'recent holds no duplicates');
});

test('A3: a reconnect snapshot prints only events newer than any seen, whatever their order', () => {
  const st = new Store();
  const seen: Change[] = [];
  st.on((c) => seen.push(c));
  st.applySnapshot(snap({ events: [ev(9, 50), ev(3, 60), ev(5, 70)] }));
  st.applySnapshot(snap({ rev: 2, events: [ev(9, 50), ev(3, 60), ev(10, 65), ev(5, 70)] }));
  assert.deepEqual(
    seen[1].events.map((e) => e.id),
    [10],
  );
});

test('A7: a throwing listener neither forces a reconnect nor starves later listeners', (t) => {
  withFakes(t, (logs) => {
    const st = new Store();
    let calls = 0;
    st.on(() => {
      throw new Error('renderer bug');
    });
    st.on(() => calls++);
    const links: boolean[] = [];
    connect(st, (up) => links.push(up));
    const es = FakeES.made[0];
    es.handlers.open();
    es.send('snapshot', snap());
    assert.equal(calls, 1, 'second listener saw the snapshot');
    es.send('delta', { rev: 2, patch: [{ id: 'h', status: 'warn' }] });
    assert.equal(calls, 2, 'second listener saw the delta');
    assert.deepEqual(links, [true], 'no reconnect');
    assert.equal(es.closed, false);
    assert.equal(FakeES.made.length, 1);
    assert.equal(st.entities.get('h')!.status, 'warn');
    assert.equal(logs.length, 1, 'the broken listener is logged once, not on every apply');
  });
});

test('A7: a throwing listener on a direct apply does not propagate', () => {
  const st = new Store();
  let calls = 0;
  st.on(() => {
    throw new Error('boom');
  });
  st.on(() => calls++);
  const { error } = console;
  console.error = () => {};
  try {
    st.applySnapshot(snap());
  } finally {
    console.error = error;
  }
  assert.equal(calls, 1);
});

test('A20: a patch for an entity the client does not have forces a resync (reconnect)', (t) => {
  withFakes(t, () => {
    const st = new Store();
    const links: boolean[] = [];
    connect(st, (up) => links.push(up));
    const es = FakeES.made[0];
    es.handlers.open();
    es.send('snapshot', snap());
    es.send('delta', { rev: 2, patch: [{ id: 'ghost', status: 'down' }] });
    assert.deepEqual(links, [true, false], 'desync detected: reconnect for a fresh snapshot');
    assert.ok(es.closed);
  });
});

test('A3: reconnect when the highest ids fall outside the newest-60 snapshot prints nothing new', () => {
  const st = new Store();
  const seen: Change[] = [];
  st.on((c) => seen.push(c));
  // 61 live events (ids 0-60, ts 1000+), then seeded history with higher ids but older timestamps (ids 61-65).
  const live = Array.from({ length: 61 }, (_, i) => ev(i, 1000 + i));
  const seeded = Array.from({ length: 5 }, (_, i) => ev(61 + i, i));
  const all = [...seeded, ...live]; // server order: by time
  st.applySnapshot(snap({ rev: 10, events: all.slice(-60) }));
  // The client saw the seeded ones too (via deltas).
  st.applyDelta({ rev: 11, events: seeded });
  assert.equal(seen.at(-1)?.events.length, 5);
  // Reconnect to the same server: the newest 60 by time hold none of ids 61-65.
  const again = all.slice(-60);
  assert.ok(Math.max(...again.map((e) => e.id)) < 65, 'highest id is outside the snapshot');
  st.applySnapshot(snap({ rev: 12, events: again }));
  assert.deepEqual(seen.at(-1)?.events, [], 'a plain reconnect reprints nothing');
  // A new event after the reconnect still prints.
  st.applySnapshot(snap({ rev: 13, events: [...again.slice(1), ev(66, 2000)] }));
  assert.deepEqual(
    seen.at(-1)?.events.map((e) => e.id),
    [66],
  );
});

test("A3: a restart (rev and ids lower) still prints the new server's events", () => {
  const st = new Store();
  const seen: Change[] = [];
  st.on((c) => seen.push(c));
  st.applySnapshot(snap({ rev: 50, events: Array.from({ length: 60 }, (_, i) => ev(100 + i, 1000 + i)) }));
  st.applySnapshot(snap({ rev: 2, events: [ev(0, 5000), ev(1, 5001)] }));
  assert.deepEqual(
    seen.at(-1)?.events.map((e) => e.id),
    [0, 1],
  );
});

test("A3: a restart whose rev already passed the old one still prints the new server's events (boot id)", () => {
  const st = new Store();
  const seen: Change[] = [];
  st.on((c) => seen.push(c));
  st.applySnapshot(snap({ rev: 5, boot: 'a', events: [ev(100, 1000), ev(101, 1001)] }));
  // Same server, later: nothing new is reprinted.
  st.applySnapshot(snap({ rev: 9, boot: 'a', events: [ev(100, 1000), ev(101, 1001)] }));
  assert.deepEqual(seen.at(-1)?.events, []);
  // Offline longer than the old server's uptime: the new one's rev is higher, its event ids lower.
  st.applySnapshot(snap({ rev: 40, boot: 'b', events: [ev(1, 5000), ev(2, 5001)] }));
  assert.deepEqual(
    seen.at(-1)?.events.map((e) => e.id),
    [1, 2],
  );
});

test('a restarted server that reports its history again prints only what is new', () => {
  const st = new Store();
  const seen: string[] = [];
  st.on((c) => seen.push(...c.events.map((e) => e.text)));
  const old = [ev(41, 100), ev(42, 200), ev(43, 300)];
  st.applySnapshot(snap({ boot: 'a', rev: 50, events: old }));
  assert.deepEqual(seen.splice(0), ['e41', 'e42', 'e43']);
  for (const boot of ['b', 'c']) {
    // New ids, same time and text: some in the first snapshot, the rest once their source has been polled.
    st.applySnapshot(snap({ boot, rev: 1, events: [{ ...old[0], id: 1 }] }));
    st.applyDelta({
      rev: 2,
      events: [
        { ...old[1], id: 2 },
        { ...old[2], id: 3 },
        { ...ev(4, 400), text: `new in ${boot}` },
      ],
    });
    assert.deepEqual(seen.splice(0), [`new in ${boot}`]);
  }
  assert.equal(st.recent.length, 5);
});

test('lines reported again by every restart stay known, however many others were printed in between', () => {
  const st = new Store();
  const seen: string[] = [];
  st.on((c) => seen.push(...c.events.map((e) => e.text)));
  st.applySnapshot(snap({ boot: '0', events: [ev(1, 100)] }));
  for (let boot = 1; boot <= 5; boot++) {
    const others = Array.from({ length: 200 }, (_, i) => ev(i + 2, boot * 1000 + i));
    st.applySnapshot(snap({ boot: String(boot), events: [ev(1, 100)] }));
    st.applyDelta({ rev: 2, events: others });
  }
  assert.equal(seen.filter((t) => t === 'e1').length, 1);
  assert.equal(seen.length, 1 + 5 * 200);
});

test('one server may print the same line twice in the same millisecond', () => {
  const st = new Store();
  const seen: LabEvent[] = [];
  st.on((c) => seen.push(...c.events));
  st.applySnapshot(snap({ boot: 'a', events: [ev(1, 100)] }));
  st.applyDelta({ rev: 2, events: [{ ...ev(2, 100), text: 'e1' }] });
  assert.equal(seen.length, 2);
});
