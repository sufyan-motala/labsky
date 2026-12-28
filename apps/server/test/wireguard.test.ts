import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  isConnected,
  mapWireguard,
  parsePeers,
  snapshotOf,
  wireguardAdapter,
  wireguardEvents,
} from '../src/adapters/wireguard.ts';
import type { NewEvent } from '../src/store.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/wireguard/${n}`, import.meta.url), 'utf8'));
const T0 = Date.parse('2026-01-01T12:01:00.000Z');

test('wireguard: parse both shapes, bare array and {clients}', () => {
  const a = parsePeers(fx('api-client.json'));
  assert.equal(a.length, 3);
  assert.equal(a[2].handshakeAt, undefined);
  assert.equal(a[2].rx, 0);
  assert.equal(parsePeers(fx('metrics-json.json')).length, 2);
  assert.throws(() => parsePeers({ error: true }), /shape/);
});

test('wireguard: connected = handshake under 3 min', () => {
  const [phone, laptop, never] = parsePeers(fx('api-client.json'));
  assert.equal(isConnected(phone, T0), true);
  assert.equal(isConnected(laptop, T0), false);
  assert.equal(isConnected(never, T0), false);
  assert.equal(isConnected(phone, T0 + 3 * 60_000), false);
});

test('wireguard: entity is weak, keyed, has counts; rates from deltas, never negative', () => {
  const peers = parsePeers(fx('api-client.json'));
  const first = mapWireguard(peers, T0);
  assert.equal(first.weak, true);
  assert.deepEqual(first.keys, ['app:wg-easy', 'svc:wg-easy']);
  assert.deepEqual(first.metrics, { peers: 3, connected: 1 });
  const prev = snapshotOf(peers, T0);
  const later = peers.map((p, i) =>
    i === 0 ? { ...p, rx: p.rx + 2000, tx: p.tx + 10000 } : i === 1 ? { ...p, rx: 5, tx: 5 } : p,
  );
  const e = mapWireguard(later, T0 + 2000, prev);
  assert.equal(e.metrics?.rx, 1000);
  assert.equal(e.metrics?.tx, 5000);
  assert.ok(e.detail?.startsWith('1/3 peers connected'));
});

test('wireguard: events flip connected state, names only with showNames, no endpoints', () => {
  const peers = parsePeers(fx('api-client.json'));
  assert.deepEqual(wireguardEvents(peers, T0, undefined, true), []);
  const prev = snapshotOf(peers, T0);
  const flipped = peers.map((p, i) =>
    i === 0 ? { ...p, handshakeAt: T0 - 600_000 } : i === 1 ? { ...p, handshakeAt: T0 - 1000 } : p,
  );
  const named = wireguardEvents(flipped, T0, prev, true)
    .map((e) => e.text)
    .sort();
  assert.deepEqual(named, ['example-laptop connected', 'example-phone disconnected']);
  const anon = wireguardEvents(flipped, T0, prev, false)
    .map((e) => e.text)
    .sort();
  assert.deepEqual(anon, ['a peer connected', 'a peer disconnected']);
  for (const e of wireguardEvents(flipped, T0, prev, true)) assert.ok(!/203\.0\.113|10\.8\./.test(e.text));
});

async function serve(handler: http.RequestListener) {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() };
}
const cfg = (url: string, extra = {}) => ({
  url,
  user: '',
  password: '',
  apiKey: '',
  showNames: false,
  intervalMs: 15_000, // no hang here: keep a slow machine inside the optional deadline
  ...extra,
});

test('wireguard: adapter uses Basic on /api/client, never leaks creds in errors', async () => {
  const seen: string[] = [];
  const s = await serve((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    if (req.headers.authorization !== `Basic ${Buffer.from('u:p').toString('base64')}`) {
      res.writeHead(401).end('{}');
      return;
    }
    res.setHeader('content-type', 'application/json').end(JSON.stringify(fx('api-client.json')));
  });
  try {
    const ok = wireguardAdapter(cfg(s.url, { user: 'u', password: 'p' }));
    const r = await ok.poll(AbortSignal.timeout(30_000));
    assert.equal(r.entities[0].metrics?.peers, 3);
    assert.match(seen[0], /^\/api\/client Basic /);
    const bad = wireguardAdapter(cfg(s.url, { user: 'u', password: 'wrong-secret' }));
    await assert.rejects(
      bad.poll(AbortSignal.timeout(30_000)),
      (e: Error) => /401/.test(e.message) && !/wrong-secret|127\.0\.0\.1/.test(e.message),
    );
  } finally {
    s.close();
  }
});

test('wireguard: adapter without user falls back to /metrics/json with optional Bearer; emits on 2nd poll', async () => {
  let body = fx('metrics-json.json');
  const seen: string[] = [];
  const s = await serve((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    res.end(JSON.stringify(body));
  });
  try {
    const events: NewEvent[] = [];
    const a = wireguardAdapter(cfg(s.url, { apiKey: 'k', showNames: true }));
    a.start?.((e) => events.push(e));
    await a.poll(AbortSignal.timeout(30_000));
    assert.equal(seen[0], '/metrics/json Bearer k');
    body = { ...body, clients: [body.clients[0], { ...body.clients[1], latestHandshakeAt: new Date().toISOString() }] };
    body.clients[0].latestHandshakeAt = new Date().toISOString();
    await a.poll(AbortSignal.timeout(30_000));
    // phone: old handshake (2026-01-01) -> now: connected; laptop: never -> connected
    assert.deepEqual(events.map((e) => e.text).sort(), ['example-laptop connected', 'example-phone connected']);
  } finally {
    s.close();
  }
});
