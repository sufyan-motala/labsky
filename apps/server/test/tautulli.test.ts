import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type SessionInfo,
  type TautulliActivity,
  endedEvents,
  mapTautulli,
  recentEvents,
  sessionEvents,
  tautulliAdapter,
} from '../src/adapters/tautulli.ts';
import { hostKey } from '../src/adapters/keys.ts';

const fx = (n: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/tautulli/${n}`, import.meta.url), 'utf8')).response
    .data as TautulliActivity;
const idle = fx('activity-idle.json');
const busy = fx('activity-busy.json');

test('tautulli: one weak plex service that merges into the plex container', () => {
  const { entity } = mapTautulli(idle);
  assert.equal(entity.id, 'tautulli:plex');
  assert.equal(entity.kind, 'service');
  assert.equal(entity.label, 'plex');
  assert.equal(entity.weak, true);
  assert.deepEqual(entity.keys, ['app:plex', 'svc:plex']);
  assert.equal(entity.category, 'media');
  assert.deepEqual(entity.metrics, { streams: 0, transcodes: 0, tx: 0 });
  assert.equal(entity.detail, 'idle');
});

test('tautulli: streams, transcodes and bandwidth (kbit/s -> bytes/s)', () => {
  const { entity, sessions } = mapTautulli(busy);
  assert.deepEqual(entity.metrics, { streams: 2, transcodes: 1, tx: 2_000_000 });
  assert.equal(entity.detail, '2 streams · 1 transcode');
  assert.equal(sessions.size, 2);
  assert.equal(mapTautulli({ ...busy, stream_count: '1', stream_count_transcode: 0 }).entity.detail, '1 stream');
});

test('tautulli: non-finite bandwidth never reaches metrics or edges', () => {
  const bad = {
    ...busy,
    total_bandwidth: Number.POSITIVE_INFINITY,
    wan_bandwidth: Number.NaN,
    sessions: (busy.sessions ?? []).map((s) => ({ ...s, bandwidth: 'Infinity', location: 'wan' })),
  };
  const { entity, edges, streams } = mapTautulli(bad);
  assert.equal(entity.metrics?.tx, 0);
  for (const e of streams) assert.equal(e.metrics?.tx, 0);
  for (const e of edges) assert.ok(Number.isFinite(e.rate ?? 0));
});

/** The lines for `sessions` ending without a history row. */
const gone = (sessions: Map<string, SessionInfo>, showTitles: boolean) =>
  endedEvents(
    [...sessions.values()].map((s) => ({ title: s.title, user: s.user, seenAt: 0, at: 0 })),
    [],
    [],
    [],
    showTitles,
    1e6,
  ).events.map((e) => e.text);

test('tautulli: start/stop events carry no user or title by default', () => {
  const { sessions } = mapTautulli(busy);
  assert.deepEqual(sessionEvents(undefined, sessions, false), [], 'first poll is the baseline');
  const started = sessionEvents(new Map(), sessions, false);
  assert.deepEqual(
    started.map((e) => e.text),
    ['stream started (direct play, 1080p)', 'stream started (transcode, 4k → 720p)'],
  );
  for (const e of started) {
    assert.equal(e.target, 'tautulli:plex');
    assert.equal(e.level, 'info');
    assert.doesNotMatch(e.text, /alice|bob|bunny|pilot|example show|living room/i);
  }
  assert.deepEqual(gone(sessions, false), ['stream ended', 'stream ended']);
  assert.deepEqual(sessionEvents(sessions, sessions, false), [], 'no change, no line');
});

test('tautulli: TAUTULLI_SHOW_TITLES adds the title and the viewer', () => {
  const { sessions } = mapTautulli(busy);
  const started = sessionEvents(new Map(), sessions, true).map((e) => e.text);
  assert.deepEqual(started, [
    'stream started: Big Buck Bunny (direct play, 1080p) · Alice',
    'stream started: Example Show - Pilot (transcode, 4k → 720p) · Bob',
  ]);
  assert.deepEqual(gone(sessions, true), [
    'stream ended: Big Buck Bunny (Alice)',
    'stream ended: Example Show - Pilot (Bob)',
  ]);
});

test('tautulli: music has no resolution', () => {
  const track = {
    session_key: '9',
    media_type: 'track',
    transcode_decision: 'direct play',
    full_title: 'Artist - Song',
  };
  const { sessions } = mapTautulli({ ...idle, stream_count: '1', sessions: [track] });
  assert.deepEqual(
    sessionEvents(new Map(), sessions, false).map((e) => e.text),
    ['stream started (direct play, music)'],
  );
});

const hwSession = {
  session_key: '21',
  media_type: 'movie',
  transcode_decision: 'transcode',
  state: 'playing',
  location: 'wan',
  bandwidth: '8000',
  transcode_hw_decoding: '1',
  transcode_hw_encoding: 1,
  video_full_resolution: '4k',
  stream_video_full_resolution: '1080p',
  full_title: 'Secret Film',
  friendly_name: 'Eve',
};

test('tautulli: container and host options join the Plex container and its host', () => {
  const { entity } = mapTautulli(idle, { container: 'binhex-plex', host: 'Orion' });
  assert.deepEqual(entity.keys, ['app:plex', 'svc:plex', 'svc:binhex-plex']);
  assert.equal(entity.parent, 'key:host:orion');
  assert.equal(mapTautulli(idle).entity.parent, undefined);
});

test('tautulli: TAUTULLI_HOST as an FQDN joins the same host key Docker/Unraid/Scrutiny give that machine', () => {
  const act = {
    ...idle,
    stream_count: '1',
    sessions: [{ session_key: '9', transcode_decision: 'transcode', transcode_hw_encoding: 1 }],
  };
  const { entity, edges, sessions } = mapTautulli(act, { host: ' Orion.example.lan ' });
  assert.equal(entity.parent, `key:${hostKey('orion.example.lan')}`);
  assert.equal(entity.parent, 'key:host:orion');
  assert.equal(edges.find((e) => e.id === 'tautulli:gpu')?.to, 'key:host:orion');
  const before = mapTautulli({ ...act, sessions: [{ session_key: '9', transcode_decision: 'transcode' }] }).sessions;
  const gpu = sessionEvents(before, sessions, false, 'Orion.example.lan');
  assert.equal(gpu[0]?.target, 'key:host:orion');
});

test('tautulli: one anonymous beacon per stream, named only with show-titles', () => {
  const act = { ...busy, sessions: [...(busy.sessions ?? []), hwSession], stream_count: '3' };
  const { streams, sessions } = mapTautulli(act);
  assert.equal(streams.length, 3);
  assert.equal(sessions.size, 3);
  const hw = streams.find((e) => e.id === 'tautulli:stream/21');
  assert.ok(hw);
  assert.equal(hw.kind, 'probe');
  assert.equal(hw.parent, 'tautulli:plex');
  assert.equal(hw.label, 'transcode stream');
  assert.equal(hw.metrics?.tx, 1_000_000);
  assert.match(hw.detail ?? '', /remote/);
  assert.match(hw.detail ?? '', /GPU/);
  for (const e of streams) assert.doesNotMatch(JSON.stringify(e), /Secret Film|Eve|Alice|Bob/);
  assert.equal(
    mapTautulli(act, { showTitles: true }).streams.find((e) => e.id === 'tautulli:stream/21')?.label,
    'Secret Film',
  );
});

test('tautulli: remote viewers draw a gateway edge; hardware transcodes draw a GPU edge only with a host', () => {
  const act = { ...idle, stream_count: '1', sessions: [hwSession] };
  const plain = mapTautulli(act);
  assert.deepEqual(
    plain.edges.map((e) => e.id),
    ['tautulli:wan'],
  );
  assert.deepEqual(plain.edges[0], {
    id: 'tautulli:wan',
    from: 'key:core',
    to: 'tautulli:plex',
    kind: 'net',
    rate: 1_000_000,
  });
  const withHost = mapTautulli(act, { host: 'orion' });
  assert.deepEqual(
    withHost.edges.map((e) => [e.id, e.kind, e.to]),
    [
      ['tautulli:wan', 'net', 'tautulli:plex'],
      ['tautulli:gpu', 'flow', 'key:host:orion'],
    ],
  );
  assert.deepEqual(mapTautulli(idle, { host: 'orion' }).edges, []);
});

test('tautulli: plays today go in the metrics and the idle detail only when known', () => {
  assert.equal(mapTautulli(idle, { playsToday: 3 }).entity.detail, 'idle · 3 plays today');
  assert.equal(mapTautulli(idle, { playsToday: 1 }).entity.metrics?.playsToday, 1);
  assert.equal(mapTautulli(idle, { playsToday: 0 }).entity.detail, 'idle');
});

test('tautulli: pause, resume, buffering, switch to transcode, GPU beam, remote start beam', () => {
  const base = {
    session_key: '5',
    media_type: 'movie',
    transcode_decision: 'direct play',
    state: 'playing',
    location: 'lan',
    video_full_resolution: '1080p',
  };
  const at = (o: object) => mapTautulli({ ...idle, stream_count: '1', sessions: [{ ...base, ...o }] }).sessions;
  const text = (p: Map<string, any>, n: Map<string, any>, host?: string) => sessionEvents(p, n, false, host);
  assert.deepEqual(
    text(at({}), at({ state: 'paused' })).map((e) => e.text),
    ['stream paused'],
  );
  assert.deepEqual(
    text(at({ state: 'paused' }), at({})).map((e) => e.text),
    ['stream resumed'],
  );
  const buf = text(at({}), at({ state: 'buffering' }));
  assert.equal(buf[0].level, 'warn');
  const sw = text(at({}), at({ transcode_decision: 'transcode' }));
  assert.equal(sw[0].level, 'warn');
  assert.match(sw[0].text, /switched to transcode/);
  const gpu = text(
    at({ transcode_decision: 'transcode' }),
    at({ transcode_decision: 'transcode', transcode_hw_encoding: 1 }),
    'orion',
  );
  assert.deepEqual(
    gpu.map((e) => [e.text, e.actor, e.target]),
    [['hardware transcode on the GPU', 'tautulli:plex', 'key:host:orion']],
  );
  assert.deepEqual(
    text(at({ transcode_decision: 'transcode' }), at({ transcode_decision: 'transcode', transcode_hw_encoding: 1 })),
    [],
    'no host: no GPU beam',
  );
  const remote = text(new Map(), at({ location: 'wan' }));
  assert.equal(remote[0].actor, 'key:core');
  assert.equal(text(new Map(), at({}))[0].actor, undefined);
});

test('tautulli: new library items print once; baseline silent; titles only when allowed', () => {
  const rows = [
    { rating_key: '3', media_type: 'movie', title: 'Film C', full_title: 'Film C' },
    { rating_key: '2', media_type: 'episode', title: 'Pilot', grandparent_title: 'Show B' },
    { rating_key: '1', media_type: 'season', title: 'Season 1' },
  ];
  const base = recentEvents(undefined, rows.slice(1), false);
  assert.deepEqual(base.events, []);
  const next = recentEvents(base.seen, rows, false);
  assert.deepEqual(
    next.events.map((e) => e.text),
    ['new movie added to Plex'],
  );
  assert.deepEqual(
    recentEvents(base.seen, rows, true).events.map((e) => e.text),
    ['new on Plex: Film C'],
  );
  assert.deepEqual(recentEvents(next.seen, rows, false).events, []);
  assert.equal(recentEvents(new Set(), [rows[1]], true).events[0].text, 'new on Plex: Show B · Pilot');
});

test('tautulli: the seen set of library items stays bounded over a long uptime', () => {
  // A busy library: every minute's get_recently_added window (10 items) has one new item at the top.
  const window = (top: number) =>
    Array.from({ length: 10 }, (_, i) => ({ rating_key: String(top - i), media_type: 'episode' }));
  let seen = recentEvents(undefined, window(10), false).seen;
  let fired = 0;
  for (let top = 11; top <= 5000; top++) {
    const r = recentEvents(seen, window(top), false);
    fired += r.events.length;
    seen = r.seen;
  }
  assert.equal(fired, 4990, 'each new item still prints exactly once');
  assert.ok(seen.size <= 200, `seen grew to ${seen.size}`);
  for (const r of window(5000)) assert.ok(seen.has(r.rating_key), 'the current window is always remembered');
  // An item that scrolled out of the window and comes back (another one was deleted) does not print again.
  const back = [{ rating_key: '4980', media_type: 'episode' }, ...window(5000).slice(0, 9)];
  assert.deepEqual(recentEvents(seen, back, false).events, []);
});

test("tautulli: adapter fetches activity, today's plays and recent items; extras failing never fail the poll", async () => {
  const seen: string[] = [];
  const recent: object[] = [{ rating_key: '1', media_type: 'movie', title: 'Old' }];
  let extrasFail = false;
  const srv = http.createServer((req, res) => {
    const cmd = new URL(req.url ?? '', 'http://x').searchParams.get('cmd') ?? '';
    seen.push(cmd);
    const ok = (data: unknown) =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ response: { result: 'success', data } }));
    if (cmd === 'get_activity') return ok(idle);
    if (extrasFail) return res.writeHead(500).end('{}');
    if (cmd === 'get_history') return ok({ recordsFiltered: 4, data: [] });
    if (cmd === 'get_recently_added') return ok({ recently_added: recent });
    return ok({});
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
    const a = tautulliAdapter({
      url,
      apiKey: 'k',
      showTitles: false,
      container: 'binhex-plex',
      host: 'orion',
      intervalMs: 15_000, // no hang here: keep a slow machine inside the optional deadline
    });
    const lines: string[] = [];
    a.start?.((e) => lines.push(e.text));
    const first = await a.poll(AbortSignal.timeout(30_000));
    assert.equal(first.entities[0].metrics?.playsToday, 4);
    assert.ok(first.entities[0].keys?.includes('svc:binhex-plex'));
    assert.ok(seen.includes('get_recently_added'));
    assert.deepEqual(lines, []);
    extrasFail = true;
    const second = await a.poll(AbortSignal.timeout(30_000));
    assert.equal(second.entities[0].id, 'tautulli:plex');
  } finally {
    srv.close();
  }
});

test('tautulli: non-finite stream and transcode counts become 0, never Infinity', () => {
  for (const bad of ['Infinity', '-Infinity', Number.POSITIVE_INFINITY, Number.NaN, 'abc']) {
    const { entity } = mapTautulli({ ...busy, stream_count: bad, stream_count_transcode: bad as never });
    assert.equal(entity.metrics?.streams, 0, `streams from ${String(bad)}`);
    assert.equal(entity.metrics?.transcodes, 0, `transcodes from ${String(bad)}`);
    assert.equal(entity.detail, 'idle');
    for (const v of Object.values(entity.metrics ?? {})) assert.ok(Number.isFinite(v));
  }
  // a finite numeric string still counts
  const ok = mapTautulli({ ...busy, stream_count: '3', stream_count_transcode: '2' }).entity;
  assert.deepEqual([ok.metrics?.streams, ok.metrics?.transcodes], [3, 2]);
});

test('tautulli: negative counts, plays and bandwidth clamp to 0', () => {
  const { entity } = mapTautulli(
    { ...busy, stream_count: -3, stream_count_transcode: '-1', total_bandwidth: -500 },
    { playsToday: -4 },
  );
  assert.deepEqual(
    [entity.metrics?.streams, entity.metrics?.transcodes, entity.metrics?.tx, entity.metrics?.playsToday],
    [0, 0, 0, 0],
  );
  assert.equal(entity.detail, 'idle');
  assert.equal(mapTautulli(busy, { playsToday: Number.POSITIVE_INFINITY }).entity.metrics?.playsToday, 0);
});

// TAUTULLI_HOST normalisation: every site that uses the host (Plex parent, GPU edge, GPU event) must give the
// same key hostKey() gives that machine — trimmed, lower-cased, domain dropped unless it is an IPv4 address.
const hostCases: [string, string][] = [
  [' Orion.Example.LAN ', 'key:host:orion'],
  ['ORION', 'key:host:orion'],
  ['\torion\n', 'key:host:orion'],
  ['orion', 'key:host:orion'],
  ['10.0.0.5', 'key:host:10.0.0.5'],
  [' 192.0.2.17 ', 'key:host:192.0.2.17'],
  ['Nas-01.example.lan', 'key:host:nas-01'],
];
const hwOn = { session_key: '9', transcode_decision: 'transcode', transcode_hw_encoding: 1 };
const hwOff = { session_key: '9', transcode_decision: 'transcode' };
const hwAct = (s: object) => ({ ...idle, stream_count: '1', sessions: [s] });

for (const [host, want] of hostCases) {
  test(`tautulli: host ${JSON.stringify(host)} -> ${want} on parent, GPU edge and GPU event`, () => {
    assert.equal(`key:${hostKey(host)}`, want, 'agrees with the shared hostKey()');
    const { entity, edges, sessions } = mapTautulli(hwAct(hwOn), { host });
    assert.equal(entity.parent, want, 'Plex entity parent');
    const gpuEdges = edges.filter((e) => e.id === 'tautulli:gpu');
    assert.equal(gpuEdges.length, 1);
    assert.equal(gpuEdges[0].to, want, 'tautulli:gpu edge target');
    assert.equal(gpuEdges[0].from, 'tautulli:plex');
    const before = mapTautulli(hwAct(hwOff)).sessions;
    const ev = sessionEvents(before, sessions, false, host);
    assert.deepEqual(
      ev.map((e) => [e.text, e.actor, e.target]),
      [['hardware transcode on the GPU', 'tautulli:plex', want]],
      'GPU event target',
    );
  });
}

test('tautulli: an IP host is kept whole, never cut at its first dot', () => {
  const { entity, edges, sessions } = mapTautulli(hwAct(hwOn), { host: '10.0.0.5' });
  for (const v of [entity.parent, edges.find((e) => e.id === 'tautulli:gpu')?.to]) {
    assert.notEqual(v, 'key:host:10');
    assert.equal(v, 'key:host:10.0.0.5');
  }
  const ev = sessionEvents(mapTautulli(hwAct(hwOff)).sessions, sessions, false, '10.0.0.5');
  assert.equal(ev[0]?.target, 'key:host:10.0.0.5');
});

test('tautulli: differently written names for one machine give one identical key everywhere', () => {
  const spellings = ['orion', 'Orion', ' ORION ', 'orion.example.lan', 'Orion.Example.Lan.'];
  const keys = new Set<string | undefined>();
  for (const host of spellings) {
    const { entity, edges, sessions } = mapTautulli(hwAct(hwOn), { host });
    keys.add(entity.parent);
    keys.add(edges.find((e) => e.id === 'tautulli:gpu')?.to);
    keys.add(sessionEvents(mapTautulli(hwAct(hwOff)).sessions, sessions, false, host)[0]?.target);
  }
  assert.deepEqual([...keys], ['key:host:orion']);
});

test('tautulli: the polling adapter beams the GPU event at the normalised TAUTULLI_HOST', async () => {
  let act: object = hwAct(hwOff);
  const srv = http.createServer((req, res) => {
    const cmd = new URL(req.url ?? '', 'http://x').searchParams.get('cmd') ?? '';
    const data = cmd === 'get_activity' ? act : cmd === 'get_recently_added' ? { recently_added: [] } : {};
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ response: { result: 'success', data } }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const a = tautulliAdapter({
      url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`,
      apiKey: 'test-key',
      showTitles: false,
      container: 'binhex-plex',
      host: ' Orion.Example.LAN ',
      intervalMs: 15_000, // no hang here: keep a slow machine inside the optional deadline
    });
    const events: { text: string; target?: string }[] = [];
    a.start?.((e) => events.push(e));
    const first = await a.poll(AbortSignal.timeout(30_000));
    assert.equal(first.entities[0].parent, 'key:host:orion');
    act = hwAct(hwOn);
    const second = await a.poll(AbortSignal.timeout(30_000));
    assert.equal(second.entities[0].parent, 'key:host:orion');
    assert.equal(second.edges?.find((e) => e.id === 'tautulli:gpu')?.to, 'key:host:orion');
    const gpu = events.filter((e) => e.text === 'hardware transcode on the GPU');
    assert.equal(gpu.length, 1);
    assert.equal(gpu[0].target, 'key:host:orion');
  } finally {
    srv.close();
  }
});
