// Retry rules of the Tautulli adapter's optional requests (history seed, plays today, recently added).
// Date is mocked: the "ask again in a minute / in five minutes" clock is moved by hand. The local http server is real.
// The short (500 ms at intervalMs 1) deadline that ends a hanging request is gated (see gateDeadline), except in the
// one test that times it.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tautulliAdapter } from '../src/adapters/tautulli.ts';
import type { NewEvent } from '../src/store.ts';

const SEC = 1000;
const MIN = 60 * SEC;
const T0 = new Date(2026, 5, 10, 12, 0, 0).getTime(); // local noon: no test crosses midnight

type Kind = 'activity' | 'seed' | 'plays' | 'recent';
type Mode = 'ok' | '500' | 'hang' | { status?: number; body: string };

const envelope = (data: unknown, result = 'success') => JSON.stringify({ response: { result, message: null, data } });
const MALFORMED: [string, Mode][] = [
  ['not JSON', { body: '<html>starting up</html>' }],
  ['no response envelope', { body: '{}' }],
  ['null data', { body: envelope(null) }],
  ['data of the wrong type', { body: envelope('starting') }],
  ['fields of the wrong type', { body: envelope({ recordsFiltered: 'n/a', data: 'n/a', recently_added: 'n/a' }) }],
  ['an error envelope', { body: envelope({}, 'error') }],
];
const FAILURES: [string, Mode][] = [['HTTP 500', '500'], ['a hang', 'hang'], ...MALFORMED];

const row = (title: string, stoppedMs: number) => ({
  stopped: Math.round(stoppedMs / 1000),
  full_title: title,
  friendly_name: 'Viewer',
});
const ended = (title: string) => `stream ended: ${title} (Viewer)`;
const session = (key: string, title: string) => ({
  session_key: key,
  media_type: 'movie',
  transcode_decision: 'direct play',
  state: 'playing',
  location: 'lan',
  video_full_resolution: '1080p',
  full_title: title,
  friendly_name: 'Viewer',
});

/**
 * Replaces the 500 ms optional deadline (intervalMs 1) with one that fires on a condition, not on a clock: every
 * answered request has been read to the end and every hanging one has reached the server. A loaded machine can then
 * never cut off a healthy answer, or a hanging request before the server counted it.
 */
function gateDeadline(t: TestContext, hangs: (url: string) => boolean) {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const realFetch = globalThis.fetch;
  const deadlines: AbortController[] = [];
  let reading = 0;
  let sent = 0;
  let received = 0;
  const check = () =>
    setImmediate(() => {
      if (reading || !sent || received < sent) return;
      sent = received = 0;
      for (const d of deadlines.splice(0)) d.abort(new DOMException('optional deadline', 'TimeoutError'));
    });
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 500) return realTimeout(ms);
    const c = new AbortController();
    deadlines.push(c);
    return c.signal;
  });
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (hangs(url)) {
      sent++;
      return realFetch(url, init);
    }
    reading++;
    try {
      const res = await realFetch(url, init);
      return new Response(await res.arrayBuffer(), res);
    } finally {
      reading--;
      check();
    }
  });
  return {
    hungArrived() {
      received++;
      check();
    },
  };
}

const kindOf = (q: URLSearchParams): Kind | undefined => {
  const cmd = q.get('cmd');
  if (cmd === 'get_activity') return 'activity';
  if (cmd === 'get_recently_added') return 'recent';
  if (cmd === 'get_history') return q.has('after') ? 'plays' : 'seed';
  return undefined;
};

async function setup(t: TestContext, intervalMs = 1, realDeadline = false) {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const mode: Record<Kind, Mode> = { activity: 'ok', seed: 'ok', plays: 'ok', recent: 'ok' };
  const hits: Record<Kind, number> = { activity: 0, seed: 0, plays: 0, recent: 0 };
  const data = {
    sessions: [] as object[],
    history: [] as object[],
    plays: 4,
    recent: [{ rating_key: '1', media_type: 'movie', title: 'Item 1' }] as object[],
  };
  const arrived = new EventEmitter();
  // Tests with a long deadline, and the one that times the real 500 ms, keep the runtime's timer.
  const gate =
    intervalMs === 1 && !realDeadline
      ? gateDeadline(t, (url) => {
          const kind = kindOf(new URL(url).searchParams);
          return kind !== undefined && mode[kind] === 'hang';
        })
      : undefined;
  const srv = http.createServer((req, res) => {
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    const kind = kindOf(q);
    if (!kind) return res.writeHead(404).end();
    hits[kind]++;
    arrived.emit(kind);
    const m = mode[kind];
    if (m === 'hang') return gate?.hungArrived(); // never answered; closed with the server
    if (m === '500') return res.writeHead(500).end('{}');
    const body =
      typeof m === 'object'
        ? m.body
        : envelope(
            {
              activity: { stream_count: String(data.sessions.length), sessions: data.sessions },
              seed: { recordsFiltered: data.history.length, data: data.history },
              plays: { recordsFiltered: data.plays, data: [] },
              recent: { recently_added: data.recent },
            }[kind],
          );
    return res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const adapter = tautulliAdapter({
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`,
    apiKey: 'test-key',
    showTitles: true, // titles tell the lines apart
    container: '',
    host: '',
    intervalMs,
  });
  const events: (NewEvent & { ts?: number })[] = [];
  adapter.start?.((e) => events.push(e));
  return {
    mode,
    hits,
    data,
    events,
    arrived,
    adapter,
    lines: () => events.map((e) => e.text),
    /** Poll with the clock at T0 + offset; the outer limit is far beyond the optional deadline. */
    async pollAt(offset: number) {
      t.mock.timers.setTime(T0 + offset);
      const r = await adapter.poll(AbortSignal.timeout(10_000));
      const plex = r.entities.find((e) => e.id === 'tautulli:plex');
      assert.ok(plex, 'activity is always returned');
      assert.equal(plex.metrics?.streams, data.sessions.length);
      return { plays: plex.metrics?.playsToday };
    },
  };
}

// 1. plays today

test('tautulli retry: plays today refreshes every 5 minutes while it works', async (t) => {
  const s = await setup(t);
  assert.equal((await s.pollAt(0)).plays, 4);
  s.data.plays = 5;
  for (const at of [15 * SEC, 65 * SEC, 130 * SEC, 4.5 * MIN]) assert.equal((await s.pollAt(at)).plays, 4);
  assert.equal(s.hits.plays, 1);
  assert.equal((await s.pollAt(5 * MIN + 5 * SEC)).plays, 5);
  assert.equal(s.hits.plays, 2);
});

for (const [name, failure] of FAILURES) {
  test(`tautulli retry: plays today after ${name}: last number kept, asked again after a minute`, async (t) => {
    const s = await setup(t);
    await s.pollAt(0);
    const failAt = 5 * MIN + 5 * SEC;
    s.mode.plays = failure;
    s.data.plays = 9;
    assert.equal((await s.pollAt(failAt)).plays, 4, 'last known number kept');
    assert.equal(s.hits.plays, 2);
    s.mode.plays = 'ok';
    for (const d of [1, 15, 30, 50]) assert.equal((await s.pollAt(failAt + d * SEC)).plays, 4);
    assert.equal(s.hits.plays, 2, 'not asked on every poll');
    const okAt = failAt + 65 * SEC;
    assert.equal((await s.pollAt(okAt)).plays, 9, 'asked again about a minute later');
    assert.equal(s.hits.plays, 3);
    await s.pollAt(okAt + 4.5 * MIN);
    assert.equal(s.hits.plays, 3, 'back to the 5 minute rhythm');
    await s.pollAt(okAt + 5 * MIN + 5 * SEC);
    assert.equal(s.hits.plays, 4);
  });

  test(`tautulli retry: plays today failing with ${name} on the very first poll recovers after a minute`, async (t) => {
    const s = await setup(t);
    s.mode.plays = failure;
    assert.equal((await s.pollAt(0)).plays, undefined, 'unknown, not an invented number');
    s.mode.plays = 'ok';
    await s.pollAt(50 * SEC);
    assert.equal(s.hits.plays, 1);
    assert.equal((await s.pollAt(65 * SEC)).plays, 4);
    assert.equal(s.hits.plays, 2);
  });
}

test('tautulli retry: plays today is asked once a minute for as long as it keeps failing', async (t) => {
  const s = await setup(t);
  s.mode.plays = '500';
  for (let i = 0; i < 4; i++) {
    await s.pollAt(i * 65 * SEC);
    await s.pollAt(i * 65 * SEC + 30 * SEC);
    assert.equal(s.hits.plays, i + 1);
  }
});

const MIDNIGHT = 12 * 60 * MIN; // after T0

test('tautulli retry: plays today starts over at midnight, without waiting for the 5 minutes', async (t) => {
  const s = await setup(t);
  assert.equal((await s.pollAt(MIDNIGHT - MIN)).plays, 4);
  s.data.plays = 0;
  assert.equal((await s.pollAt(MIDNIGHT + 5 * SEC)).plays, 0);
  assert.equal(s.hits.plays, 2);
  await s.pollAt(MIDNIGHT + 4 * MIN);
  assert.equal(s.hits.plays, 2, 'back to the 5 minute rhythm');
});

test("tautulli retry: yesterday's plays are not kept as today's while the request fails", async (t) => {
  const s = await setup(t);
  await s.pollAt(MIDNIGHT - MIN);
  s.mode.plays = '500';
  assert.equal((await s.pollAt(MIDNIGHT + 5 * SEC)).plays, undefined);
  await s.pollAt(MIDNIGHT + 35 * SEC);
  assert.equal(s.hits.plays, 2, 'still asked only once a minute');
  s.mode.plays = 'ok';
  s.data.plays = 1;
  assert.equal((await s.pollAt(MIDNIGHT + 70 * SEC)).plays, 1);
});

// 2. history seed

test('tautulli retry: the seed prints on the first poll with real stop times, then is never asked again', async (t) => {
  const s = await setup(t);
  s.data.history = [row('Title B', T0 - 10 * MIN), row('Title A', T0 - 60 * MIN)];
  await s.pollAt(0);
  assert.deepEqual(
    s.events.map((e) => [e.text, e.ts]),
    [
      [ended('Title A'), T0 - 60 * MIN],
      [ended('Title B'), T0 - 10 * MIN],
    ],
  );
  for (const at of [15 * SEC, 65 * SEC, 6 * MIN, 60 * MIN]) await s.pollAt(at);
  assert.equal(s.hits.seed, 1);
  assert.equal(s.events.length, 2);
});

test('tautulli retry: an empty seed list is an answer', async (t) => {
  const s = await setup(t);
  await s.pollAt(0);
  s.data.history = [row('Title A', T0 - 10 * MIN)];
  for (const at of [65 * SEC, 6 * MIN]) await s.pollAt(at);
  assert.equal(s.hits.seed, 1);
  assert.deepEqual(s.lines(), []);
});

for (const [name, failure] of FAILURES) {
  test(`tautulli retry: a seed that fails with ${name} is asked once a minute until it answers`, async (t) => {
    const s = await setup(t);
    s.data.history = [row('Title A', T0 - 10 * MIN)];
    s.mode.seed = failure;
    await s.pollAt(0);
    await s.pollAt(50 * SEC);
    assert.equal(s.hits.seed, 1, 'not asked on every poll');
    await s.pollAt(65 * SEC);
    assert.equal(s.hits.seed, 2, 'second try, fails too');
    assert.deepEqual(s.lines(), []);
    s.mode.seed = 'ok';
    await s.pollAt(115 * SEC);
    assert.equal(s.hits.seed, 2);
    await s.pollAt(130 * SEC);
    assert.equal(s.hits.seed, 3);
    assert.deepEqual(
      s.events.map((e) => [e.text, e.ts]),
      [[ended('Title A'), T0 - 10 * MIN]],
    );
    for (const at of [195 * SEC, 10 * MIN]) await s.pollAt(at);
    assert.equal(s.hits.seed, 3, 'answered once, never asked again');
    assert.equal(s.events.length, 1);
  });
}

test('tautulli retry: a poll whose activity fails does not use up the seed', async (t) => {
  const s = await setup(t);
  s.data.history = [row('Title A', T0 - 10 * MIN)];
  s.mode.activity = '500';
  await assert.rejects(s.adapter.poll(AbortSignal.timeout(10_000)));
  assert.deepEqual(s.lines(), [], 'printed on the first successful poll, not before');
  s.mode.activity = 'ok';
  await s.pollAt(65 * SEC);
  await s.pollAt(130 * SEC);
  assert.deepEqual(s.lines(), [ended('Title A')]);
});

// 3. late seed

test('tautulli retry: a late seed skips streams that already had a live line', async (t) => {
  const s = await setup(t);
  s.mode.seed = '500';
  s.data.sessions = [session('1', 'Title Live')];
  await s.pollAt(0);
  s.data.sessions = [];
  await s.pollAt(30 * SEC);
  await s.pollAt(60 * SEC);
  assert.deepEqual(s.lines(), [ended('Title Live')], 'the live line');
  s.mode.seed = 'ok';
  s.data.history = [row('Title Live', T0 + 20 * SEC), row('Title Old', T0 - 10 * MIN)];
  await s.pollAt(125 * SEC);
  assert.deepEqual(s.lines(), [ended('Title Live'), ended('Title Old')]);
  assert.equal(s.events[1].ts, T0 - 10 * MIN);
});

test('tautulli retry: many streams stopped since the first poll do not crowd the older ones out', async (t) => {
  const s = await setup(t);
  s.mode.seed = '500';
  await s.pollAt(0);
  s.mode.seed = 'ok';
  s.data.history = [
    row('Title E', T0 + 40 * SEC),
    row('Title D', T0 + 30 * SEC),
    row('Title C', T0 + 20 * SEC),
    row('Title B', T0 - 10 * MIN),
    row('Title A', T0 - 60 * MIN),
  ];
  await s.pollAt(65 * SEC);
  assert.deepEqual(s.lines(), [ended('Title A'), ended('Title B')]);
});

test('tautulli retry: the late-seed cut-off is the first successful poll, not the first attempt', async (t) => {
  const s = await setup(t);
  s.mode.seed = '500';
  s.mode.activity = '500';
  await assert.rejects(s.adapter.poll(AbortSignal.timeout(10_000)));
  s.mode.activity = 'ok';
  await s.pollAt(65 * SEC);
  s.mode.seed = 'ok';
  s.data.history = [row('Title After', T0 + 100 * SEC), row('Title Between', T0 + 30 * SEC)];
  await s.pollAt(130 * SEC);
  assert.deepEqual(s.lines(), [ended('Title Between')], 'nobody saw this one live');
});

// 4. poll cut off

const cutOffs: [string, Kind[]][] = [
  ['activity hangs', ['activity']],
  ['the seed hangs', ['seed']],
  ['the seed was answered but another request hangs', ['plays']],
  ['all optional requests hang', ['seed', 'plays', 'recent']],
];
for (const [name, hanging] of cutOffs) {
  test(`tautulli retry: first poll cut off while ${name}: the seed is asked again at once`, async (t) => {
    const s = await setup(t, 15_000); // long optional deadline, so the abort is what ends the poll
    s.data.history = [row('Title B', T0 - 10 * MIN), row('Title A', T0 - 60 * MIN)];
    for (const k of hanging) s.mode[k] = 'hang';
    const cut = new AbortController();
    const stuck = Promise.all(hanging.map((k) => once(s.arrived, k)));
    const first = s.adapter.poll(cut.signal).then(
      () => 'resolved',
      () => 'rejected',
    );
    await stuck;
    await new Promise((r) => setTimeout(r, 50)); // let the answered requests reach the adapter; passes either way
    cut.abort(new Error('poll cut off'));
    assert.equal(await first, 'rejected');
    const asked = s.hits.seed;
    Object.assign(s.mode, { activity: 'ok', seed: 'ok', plays: 'ok', recent: 'ok' });
    await s.pollAt(1 * SEC);
    assert.equal(s.hits.seed, asked + 1, 'asked again without waiting a minute');
    await s.pollAt(65 * SEC);
    await s.pollAt(130 * SEC);
    assert.equal(s.hits.seed, asked + 1);
    assert.deepEqual(s.lines(), [ended('Title A'), ended('Title B')], 'each line once');
  });
}

// 5 + 6. one bad optional request leaves the rest alone

for (const [name, failure] of FAILURES) {
  for (const bad of ['seed', 'plays', 'recent'] as const) {
    test(`tautulli retry: ${bad} failing with ${name} leaves activity and the other two working`, async (t) => {
      const s = await setup(t);
      s.data.sessions = [session('1', 'Title Live')];
      s.data.history = [row('Title A', T0 - 10 * MIN)];
      s.mode[bad] = failure;
      const first = await s.pollAt(0); // also asserts the activity data
      assert.deepEqual([s.hits.seed, s.hits.plays, s.hits.recent], [1, 1, 1]);
      assert.equal(first.plays, bad === 'plays' ? undefined : 4);
      assert.deepEqual(s.lines(), bad === 'seed' ? [] : [ended('Title A')]);
      if (bad === 'recent') return;
      // The first recently-added answer is a silent baseline: a new item in the next one shows both were used.
      s.data.recent = [{ rating_key: '2', media_type: 'movie', title: 'Item 2' }, ...s.data.recent];
      await s.pollAt(65 * SEC);
      assert.equal(s.hits[bad], 2, 'the bad one was in flight in this poll as well');
      assert.equal(s.lines().filter((l) => l.startsWith('new on Plex')).length, 1);
    });
  }
}

test('tautulli retry: all three optional requests hanging still returns activity at the optional deadline', async (t) => {
  const s = await setup(t, 1, true);
  s.data.sessions = [session('1', 'Title Live')];
  Object.assign(s.mode, { seed: 'hang', plays: 'hang', recent: 'hang' });
  const started = performance.now(); // not mocked
  await s.pollAt(0);
  const took = performance.now() - started;
  assert.ok(took >= 450, `gave up after ${took} ms, before the 500 ms floor`);
  assert.ok(took < 5000, `took ${took} ms: the outer limit is 10 s, the optional deadline 500 ms`);
});
