// One LAN device must not be able to lock the others out (stream slots) or keep the single thread busy (/api/history).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { KeyedBuckets } from '../src/events.ts';
import { History } from '../src/history.ts';
import { HISTORY_BURST, HISTORY_BURST_ALL, MAX_STREAMS, clientKey, createApp } from '../src/http.ts';
import { StreamSlots } from '../src/streams.ts';
import { Store } from '../src/store.ts';

function setup() {
  const store = new Store('testlab');
  store.applyResult('t', [{ id: 't:host', kind: 'host', label: 'h', status: 'ok', source: 't' }]);
  store.flush();
  const history = new History({ hours: 24, maxBytes: 1e8 });
  const app = createApp({
    store,
    poller: { wake() {} },
    config: { eventToken: '', webDist: '/nonexistent-labsky-dist' },
    history,
  });
  /** A request as the node server delivers it: the peer address is on env.incoming.socket. */
  const from = (ip: string, path: string) =>
    app.request(path, {}, { incoming: { socket: { remoteAddress: ip } } } as never);
  return { store, history, from };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test('clientKey: peer address, IPv4-mapped folded, forwarded headers ignored', () => {
  const c = (remoteAddress?: string) => ({ env: { incoming: { socket: { remoteAddress } } } }) as never;
  assert.equal(clientKey(c('192.0.2.7')), '192.0.2.7');
  assert.equal(clientKey(c('::ffff:192.0.2.7')), '192.0.2.7');
  assert.equal(clientKey(c('2001:db8::1')), '2001:db8::1');
  assert.equal(clientKey(c()), 'unknown');
  assert.equal(clientKey({ env: undefined } as never), 'unknown');
});

test('StreamSlots: a client may use every free slot; when full, the biggest holder gives one up', () => {
  const s = new StreamSlots(4);
  const closed: string[] = [];
  const open = (client: string, name: string) => {
    const slot = s.open(client);
    if (slot) slot.close = () => closed.push(name);
    return slot;
  };
  for (const n of ['a1', 'a2', 'a3', 'a4']) assert.ok(open('a', n));
  assert.equal(open('a', 'a5'), null, 'the biggest holder cannot push itself out');
  assert.ok(open('b', 'b1'));
  assert.deepEqual(closed, ['a4'], 'newest stream of the biggest holder');
  assert.ok(open('c', 'c1'));
  assert.deepEqual(closed, ['a4', 'a3']);
  assert.equal(s.size, 4);
  // a 2, b 1, c 1: b taking one from a would only swap places (and make them evict each other forever)
  assert.equal(open('b', 'b2'), null);
  assert.ok(open('d', 'd1'));
  assert.equal(open('e', 'e1'), null, 'everyone holds one: full is full');
  assert.equal(s.size, 4);
});

test('StreamSlots: release frees the slot once, also after an eviction', () => {
  const s = new StreamSlots(2);
  const a1 = s.open('a')!;
  const a2 = s.open('a')!;
  assert.ok(s.open('b'));
  s.release(a2); // already evicted
  assert.equal(s.size, 2);
  s.release(a1);
  s.release(a1);
  assert.equal(s.size, 1);
});

test('SSE: one device holding every stream does not lock out another', async () => {
  const { store, from } = setup();
  const bodies: ReadableStream<Uint8Array>[] = [];
  for (let i = 0; i < MAX_STREAMS; i++) {
    const r = await from('192.0.2.66', '/api/stream');
    assert.equal(r.status, 200, 'streams from one address are fine while there is room (reverse proxy, NAT)');
    bodies.push(r.body!);
  }
  const refused = await from('192.0.2.66', '/api/stream');
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get('retry-after'), '10');

  const kiosk = await from('192.0.2.10', '/api/stream');
  assert.equal(kiosk.status, 200);
  const reader = kiosk.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /^event: snapshot/);
  await tick();
  assert.equal(store.watchers, MAX_STREAMS, 'one hog stream was closed to make room');

  // the hog reconnecting cannot take it back
  assert.equal((await from('192.0.2.66', '/api/stream')).status, 503);
  store.addEvent({ source: 't', text: 'still live' });
  store.flush();
  assert.match(new TextDecoder().decode((await reader.read()).value), /still live/);
  await reader.cancel();
  await tick();
  assert.equal(store.watchers, MAX_STREAMS - 1);
  await Promise.all(bodies.map((b) => b.cancel()));
  await tick();
  assert.equal(store.watchers, 0);
  const again = await from('192.0.2.66', '/api/stream');
  assert.equal(again.status, 200, 'slots are free again');
  await again.body!.cancel();
});

test('SSE over real sockets: HEAD holds no stream slot, and a hog on another address is evicted', async () => {
  const store = new Store('testlab');
  const app = createApp({
    store,
    poller: { wake() {} },
    config: { eventToken: '', webDist: '/nonexistent-labsky-dist' },
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', r)));
  const port = (server.address() as AddressInfo).port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 200 });
  const open = (method: string, localAddress: string) =>
    new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/stream', method, localAddress, agent }, resolve);
      req.on('error', reject);
      req.end();
    });
  try {
    for (let i = 0; i < 5; i++) (await open('HEAD', '127.0.0.1')).resume();
    await tick();
    assert.equal(store.watchers, 0, 'HEAD');
    let ended = 0;
    for (let i = 0; i < MAX_STREAMS; i++) {
      const res = await open('GET', '127.0.0.1');
      assert.equal(res.statusCode, 200);
      res.on('end', () => ended++).resume();
    }
    assert.equal((await open('GET', '127.0.0.1')).statusCode, 503);
    assert.equal((await open('GET', '127.0.0.2')).statusCode, 200);
    for (let i = 0; i < 200 && !ended; i++) await tick();
    assert.equal(ended, 1, 'the evicted response ends, so its page reconnects or shows the link as down');
    assert.equal(store.watchers, MAX_STREAMS);
  } finally {
    agent.destroy();
    if ('closeAllConnections' in server) server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('SSE: a stream that fails while being set up gives its slot back', async (t) => {
  const { store, from } = setup();
  t.mock.method(console, 'error', () => {}); // hono logs what the callback threw
  const broken = t.mock.method(store, 'snapshot', () => {
    throw new Error('fixture');
  });
  for (let i = 0; i < MAX_STREAMS; i++) await (await from('192.0.2.10', '/api/stream')).text();
  broken.mock.restore();
  const res = await from('192.0.2.10', '/api/stream');
  assert.equal(res.status, 200);
  await res.body!.cancel();
});

test('KeyedBuckets: separate budgets, refill, bounded memory', () => {
  let t = 0;
  const b = new KeyedBuckets(1, 2, 3, () => t);
  assert.deepEqual([b.take('a'), b.take('a'), b.take('a')], [true, true, false]);
  assert.equal(b.take('b'), true);
  t = 1000;
  assert.equal(b.take('a'), true, 'one token back after a second');
  for (let i = 0; i < 50; i++) b.take(`k${i}`);
  assert.equal(b.size, 3);
});

test('GET /api/history: a flood from one device gets 429, another device still gets its replay', async () => {
  const { store, history, from } = setup();
  for (let i = 0; i < HISTORY_BURST * 3; i++)
    assert.equal((await from('192.0.2.66', '/api/history')).status, 404, 'an empty ring costs nothing and no budget');
  history.record(store.snapshot());
  let queries = 0;
  const query = history.query.bind(history);
  history.query = (q) => (queries++, query(q));
  const codes: number[] = [];
  for (let i = 0; i < HISTORY_BURST * 5; i++) {
    const r = await from('192.0.2.66', `/api/history?from=-24h&step=${i + 1}`);
    codes.push(r.status);
    if (r.status === 429) assert.ok(Number(r.headers.get('retry-after')) > 0);
  }
  assert.equal(codes.filter((s) => s === 200).length, HISTORY_BURST);
  assert.ok(codes.slice(HISTORY_BURST).every((s) => s === 429));
  assert.equal(queries, HISTORY_BURST, 'a refused request never reaches the ring');
  assert.equal((await from('192.0.2.10', '/api/history?from=-24h')).status, 200);
});

test('GET /api/history: many addresses together are bounded too', async () => {
  const { store, history, from } = setup();
  history.record(store.snapshot());
  let ok = 0;
  for (let i = 0; i < HISTORY_BURST_ALL * 3; i++) if ((await from(`192.0.2.${i}`, '/api/history')).status === 200) ok++;
  assert.ok(ok >= HISTORY_BURST_ALL && ok <= HISTORY_BURST_ALL + 2, `${ok} served`);
});
