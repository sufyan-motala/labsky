// A restarted server reads its sources' recent history again, and open pages recognise a line they already have by its
// time, source and text. So for one and the same occurrence, the live line and the seeded one must agree on both.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type DockerEvent, LifecycleTracker, seedFromEventLines } from '../src/adapters/docker-map.ts';
import { dockerAdapter } from '../src/adapters/docker.ts';
import { tautulliAdapter } from '../src/adapters/tautulli.ts';
import type { Adapter } from '../src/adapters/types.ts';
import { unraidAdapter } from '../src/adapters/unraid.ts';
import type { NewEvent } from '../src/store.ts';

const SEC = 1000;
const MIN = 60 * SEC;
const T0 = Date.UTC(2026, 5, 10, 12, 0, 0);

const line = (e: NewEvent) => [e.text, e.ts];
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });

/** Only Date is mocked; `fetch` is answered by `answer`. */
function fake(t: TestContext, answer: (req: string) => unknown) {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    const body = answer(`${decodeURIComponent(String(url))} ${String(init?.body ?? '')}`);
    return body === undefined ? new Response('{}', { status: 500 }) : json(body);
  });
}

/** One server process: an adapter and what it has said. */
function run(t: TestContext, a: Adapter) {
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  return {
    events,
    async pollAt(offset: number) {
      t.mock.timers.setTime(T0 + offset);
      await a.poll(AbortSignal.timeout(10_000));
    },
  };
}

// ---- docker ----------------------------------------------------------------------------------------------------------

const container = (action: string, name: string, at: number, attrs: Record<string, string> = {}): DockerEvent => ({
  Type: 'container',
  Action: action,
  time: Math.floor(at / 1000),
  timeNano: at * 1e6,
  Actor: { Attributes: { name, ...attrs } },
});
const dumpOf = (evs: DockerEvent[]) => evs.map((e) => JSON.stringify(e)).join('\n');

test('docker: recreated and restart-loop lines are the same live and seeded', () => {
  for (const evs of [
    [container('create', 'web', T0), container('start', 'web', T0 + 5 * SEC)],
    [0, 1, 2].map((i) => container('die', 'flaky', T0 + i * MIN, { exitCode: '1' })),
  ]) {
    const live = new LifecycleTracker();
    const said = evs.map((e) => live.event(e, 'box')).filter((e) => e !== null);
    assert.match(said.at(-1)!.text, /recreated|restart loop/);
    assert.deepEqual(seedFromEventLines(dumpOf(evs), 'box'), said.slice(-3));
  }
});

test('docker: the windows go by when things happened, not by when a line was read', () => {
  const slow = [0, 1, 2].map((i) => container('die', 'x', T0 + i * 11 * MIN, { exitCode: '1' }));
  assert.ok(seedFromEventLines(dumpOf(slow), 'box').every((e) => e.text === 'x died (exit 1)'));
  const late = [container('create', 'x', T0), container('start', 'x', T0 + 3 * MIN)];
  assert.equal(seedFromEventLines(dumpOf(late), 'box')[0].text, 'x started');
});

test('docker: a loop that spans a restart of the server keeps counting', async (t) => {
  const now = Date.now();
  const deaths = [3, 2, 1].map((min) => container('die', 'flaky', now - min * MIN, { exitCode: '1' }));
  const next = container('die', 'flaky', now, { exitCode: '1' });
  const srv = http.createServer((req, res) => {
    if (req.url === '/info') return res.end(JSON.stringify({ Name: 'box' }));
    if (req.url?.includes('until=')) return res.end(dumpOf(deaths));
    return res.write(`${JSON.stringify(next)}\n`); // the live stream stays open
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const a = dockerAdapter({
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    socket: '',
    intervalMs: 10_000,
  } as Parameters<typeof dockerAdapter>[0]);
  t.after(() => {
    a.stop?.();
    srv.closeAllConnections();
    srv.close();
  });
  const texts = await new Promise<string[]>((resolve) => {
    const got: string[] = [];
    a.start?.((e) => got.push(e.text) === 4 && resolve(got));
  });
  assert.deepEqual(texts, [
    'flaky died (exit 1)',
    'flaky died (exit 1)',
    'flaky is in a restart loop (3 in 10 min)',
    'flaky is in a restart loop (4 in 10 min)',
  ]);
});

// ---- tautulli --------------------------------------------------------------------------------------------------------

const session = (key: string, title: string) => ({ session_key: key, full_title: title, friendly_name: 'Viewer' });
const row = (id: number, title: string, stopped: number) => ({
  row_id: id,
  stopped: stopped / 1000,
  full_title: title,
  friendly_name: 'Viewer',
});

function tautulli(t: TestContext, showTitles = true) {
  const plex = { sessions: [] as object[], history: [] as object[] | undefined, asked: 0 };
  fake(t, (req) => {
    if (req.includes('get_activity'))
      return { response: { result: 'success', data: { stream_count: plex.sessions.length, sessions: plex.sessions } } };
    if (!req.includes('get_history') || req.includes('after=')) return undefined;
    plex.asked++;
    return plex.history && { response: { result: 'success', data: { data: plex.history } } };
  });
  const cfg = { url: 'http://tautulli.test', apiKey: 'k', showTitles, container: '', host: '', intervalMs: 15_000 };
  return { plex, server: () => run(t, tautulliAdapter(cfg)) };
}

for (const showTitles of [true, false])
  test(`tautulli: an ended stream has the same line live and seeded (titles ${showTitles ? 'on' : 'off'})`, async (t) => {
    const { plex, server } = tautulli(t, showTitles);
    const one = server();
    plex.sessions = [session('1', 'Film')];
    await one.pollAt(0);
    plex.sessions = [];
    plex.history = [row(1, 'Film', T0 + 7 * SEC)];
    await one.pollAt(15 * SEC);
    assert.deepEqual(one.events.map(line), [
      [showTitles ? 'stream ended: Film (Viewer)' : 'stream ended', T0 + 7 * SEC],
    ]);
    const two = server();
    await two.pollAt(5 * MIN);
    // Only the live one knows when it was noticed; everything else is the same.
    assert.deepEqual(
      one.events.map((e) => e.seenTs),
      [T0 + 15 * SEC],
    );
    assert.deepEqual(
      two.events,
      one.events.map(({ seenTs, ...rest }) => rest),
    );
  });

test('tautulli: an end that is not in the history yet waits for it', async (t) => {
  const { plex, server } = tautulli(t);
  const s = server();
  plex.sessions = [session('1', 'Film')];
  plex.history = [row(1, 'Film', T0 - 60 * MIN)]; // an earlier viewing is not this one
  await s.pollAt(0);
  const seeded = s.events.length;
  plex.sessions = [];
  await s.pollAt(15 * SEC);
  assert.equal(s.events.length, seeded);
  plex.history.unshift(row(2, 'Film', T0 + 14 * SEC));
  await s.pollAt(30 * SEC);
  assert.deepEqual(s.events.slice(seeded).map(line), [['stream ended: Film (Viewer)', T0 + 14 * SEC]]);
  const { asked } = plex;
  await s.pollAt(45 * SEC);
  assert.equal(plex.asked, asked, 'the history is only asked for when something ended');
  assert.equal(s.events.length, seeded + 1);
});

for (const [why, history] of [
  ['never logged (too short)', []],
  ['the history does not answer', undefined],
] as const)
  test(`tautulli: an end is still printed when ${why}, with the time it was noticed`, async (t) => {
    const { plex, server } = tautulli(t);
    const s = server();
    plex.sessions = [session('1', 'Film')];
    await s.pollAt(0);
    plex.sessions = [];
    plex.history = history && [...history];
    for (const at of [15, 30, 45, 60, 75]) await s.pollAt(at * SEC);
    assert.deepEqual(s.events.map(line), [['stream ended: Film (Viewer)', T0 + 15 * SEC]]);
  });

test('tautulli: a line the first poll printed is neither repeated nor taken for a later end', async (t) => {
  const { plex, server } = tautulli(t);
  const old = row(1, 'Film', T0 - 10 * SEC);
  plex.sessions = [session('1', 'Film')];
  plex.history = [old];
  const lingering = server(); // over already, but Plex still lists it
  await lingering.pollAt(0);
  const resumed = server();
  await resumed.pollAt(0);
  plex.sessions = [];
  for (const at of [15, 30, 45, 60]) await lingering.pollAt(at * SEC);
  assert.deepEqual(
    lingering.events.map((e) => e.ts),
    [T0 - 10 * SEC],
  );
  await resumed.pollAt(15 * SEC);
  plex.history = [row(2, 'Film', T0 + 12 * SEC), old];
  await resumed.pollAt(30 * SEC);
  assert.deepEqual(
    resumed.events.map((e) => e.ts),
    [T0 - 10 * SEC, T0 + 12 * SEC],
  );
});

test('tautulli: the row of a later viewing is not taken for an end noticed before it', async (t) => {
  const { plex, server } = tautulli(t);
  const s = server();
  plex.sessions = [session('1', 'Film')];
  await s.pollAt(0);
  plex.sessions = [];
  await s.pollAt(150 * SEC); // too short to be logged
  plex.history = [row(2, 'Film', T0 + 290 * SEC)];
  await s.pollAt(300 * SEC);
  assert.deepEqual(
    s.events.map((e) => e.ts),
    [T0 + 150 * SEC],
  );
});

test('tautulli: two streams of one title by one viewer take a history row each', async (t) => {
  const { plex, server } = tautulli(t);
  const s = server();
  plex.sessions = [session('1', 'Film'), session('2', 'Film')];
  await s.pollAt(0);
  plex.sessions = [session('2', 'Film')];
  plex.history = [row(1, 'Film', T0 + 10 * SEC)];
  await s.pollAt(15 * SEC);
  plex.sessions = [];
  await s.pollAt(30 * SEC); // the second is not logged yet: the first one's row is not its row
  plex.history = [row(2, 'Film', T0 + 20 * SEC), ...plex.history];
  await s.pollAt(45 * SEC);
  assert.deepEqual(
    s.events.map((e) => e.ts),
    [T0 + 10 * SEC, T0 + 20 * SEC],
  );
});

test('tautulli: an end printed before the history first answers is not printed again with it', async (t) => {
  const { plex, server } = tautulli(t);
  const s = server();
  plex.sessions = [session('1', 'Film')]; // over already, but Plex still lists it
  plex.history = undefined;
  await s.pollAt(0);
  plex.sessions = [];
  plex.history = [row(2, 'Film', T0 - 10 * SEC), row(1, 'Other', T0 - 60 * MIN)];
  for (const at of [15, 30, 45, 60, 75]) await s.pollAt(at * SEC); // the first poll's request is retried after a minute
  assert.deepEqual(
    s.events.map(line).sort((a, b) => Number(a[1]) - Number(b[1])),
    [
      ['stream ended: Other (Viewer)', T0 - 60 * MIN],
      ['stream ended: Film (Viewer)', T0 - 10 * SEC],
    ],
  );
});

// ---- unraid ----------------------------------------------------------------------------------------------------------

function unraid(t: TestContext) {
  const start = T0 - 8 * 60 * MIN;
  const iso = (ms: number) => new Date(ms).toISOString();
  const nas = {
    check: { status: 'RUNNING', running: true } as object,
    span: undefined as object | undefined, // what the API says about the latest check
    history: [] as object[] | undefined,
  };
  fake(t, (req) => {
    if (req.includes('parityHistory')) return nas.history && { data: { parityHistory: nas.history } };
    if (req.includes('parityCheckStatus { date'))
      return nas.span && { data: { array: { parityCheckStatus: nas.span } } };
    if (!req.includes('server { name')) return undefined;
    return { data: { server: { name: 'tower' }, array: { state: 'STARTED', parityCheckStatus: nas.check } } };
  });
  return {
    nas,
    /** The check ends at `end`; it is in the history once `log` is called. */
    finish(end: number, status = 'COMPLETED') {
      nas.check = { status };
      nas.span = { date: iso(start), duration: (end - start) / 1000 };
    },
    log(end: number, over: object = {}) {
      const secs = (end - start) / 1000;
      nas.history = [
        { date: iso(end), duration: secs, status: 'COMPLETED', errors: 0, ...over },
        ...(nas.history ?? []),
      ];
    },
    server: () => run(t, unraidAdapter({ url: 'http://tower.test', apiKey: 'k', intervalMs: 30_000 })),
  };
}

for (const [name, over, text] of [
  ['finished', {}, 'parity check finished (8h 0m, 0 errors)'],
  ['finished with errors', { errors: 3 }, 'parity check finished (8h 0m, 3 errors)'],
  ['finished after a pause', { duration: 3600 }, 'parity check finished (1h 0m, 0 errors)'],
  ['cancelled', { status: 'CANCELLED' }, 'parity check cancelled'],
] as const)
  test(`unraid: a parity check that ${name} has the same line live and seeded`, async (t) => {
    const u = unraid(t);
    const one = u.server();
    await one.pollAt(0);
    u.finish(T0 + 20 * SEC, 'status' in over ? over.status : undefined);
    u.log(T0 + 20 * SEC, over);
    await one.pollAt(30 * SEC);
    assert.deepEqual(one.events.map(line), [[text, T0 + 20 * SEC]]);
    const two = u.server();
    await two.pollAt(5 * MIN);
    assert.deepEqual(two.events, one.events);
  });

test('unraid: a clean parity check that is logged late says the same as its history row will', async (t) => {
  const u = unraid(t);
  u.log(T0 - 24 * 60 * MIN, { duration: 60 }); // last month's, so to speak
  const one = u.server();
  await one.pollAt(0);
  const seeded = one.events.length;
  u.finish(T0 + 20 * SEC);
  await one.pollAt(30 * SEC);
  assert.equal(one.events.length, seeded, 'waits for the history');
  for (const at of [60, 90, 120]) await one.pollAt(at * SEC);
  const said = one.events.slice(seeded);
  assert.deepEqual(said.map(line), [['parity check finished (8h 0m, 0 errors)', T0 + 20 * SEC]]);
  u.log(T0 + 20 * SEC); // Unraid writes it once someone opens its web page
  const two = u.server();
  await two.pollAt(5 * MIN);
  assert.deepEqual(two.events.at(-1), said[0]);
});

test('unraid: an API without the extras still prints the end, with the time it was noticed', async (t) => {
  const u = unraid(t);
  u.nas.history = undefined;
  const s = u.server();
  await s.pollAt(0);
  u.nas.check = { status: 'COMPLETED' };
  for (const at of [30, 60, 90, 120]) await s.pollAt(at * SEC);
  assert.deepEqual(s.events.map(line), [['parity check finished (0 errors)', T0 + 30 * SEC]]);
});
