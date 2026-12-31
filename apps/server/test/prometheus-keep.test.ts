// A query that fails on Prometheus's side (overload, query timeout) says nothing about the lab: its layer must not vanish.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { KEEP_MS, createPrometheusAdapter } from '../src/adapters/prometheus.ts';
import { type PromData, type QueryName, buildQueries } from '../src/adapters/prometheus-map.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/prom-poll.json', import.meta.url), 'utf8')) as PromData;
const { job, instance } = fixture.nodeInfo![0].metric;
fixture.down = [{ metric: { __name__: 'up', job, instance }, value: [0, '0'] }]; // the recording has every host up

async function setup(
  t: { after(fn: () => void): void; mock: { method: typeof test.mock.method } },
  intervalMs = 15_000,
  idleFactor?: number,
) {
  const warn = t.mock.method(console, 'warn', () => {});
  const failing = new Map<QueryName, number>(); // query -> HTTP status of its error answer
  const names = new Map(Object.entries(buildQueries()).map(([name, q]) => [q, name as QueryName]));
  const net = { down: false }; // true: Prometheus cannot be reached
  const server = createServer((req, res) => {
    if (net.down) return void req.socket.destroy();
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const name = names.get(new URLSearchParams(body).get('query') ?? '')!;
      const status = failing.get(name);
      res.statusCode = status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify(
          status
            ? { status: 'error', errorType: 'x', error: 'secret-host said no' }
            : { status: 'success', data: { resultType: 'vector', result: fixture[name] ?? [] } },
        ),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => void server.close());
  let now = 1_000_000;
  const adapter = createPrometheusAdapter({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    intervalMs,
    idleFactor,
    now: () => now,
  });
  const lines: string[] = [];
  adapter.start?.((e) => lines.push(e.text));
  const poll = async () => (await adapter.poll(AbortSignal.timeout(30_000))).entities;
  const kinds = async () => new Set((await poll()).map((e) => e.kind));
  return { net, failing, kinds, poll, lines, warn, advance: (ms: number) => (now += ms) };
}

for (const status of [429, 500, 503])
  test(`prometheus: a preset answering ${status} keeps its last bodies for a while, then sits out`, async (t) => {
    const s = await setup(t);
    assert.ok((await s.kinds()).has('probe'));
    s.failing.set('probes', status);
    s.advance(KEEP_MS - 1);
    assert.ok((await s.kinds()).has('probe'), 'kept');
    s.advance(1);
    const late = await s.kinds();
    assert.ok(!late.has('probe'), 'too old to show as current');
    assert.ok(late.has('host'), 'the other presets carry on');
    s.failing.clear();
    assert.ok((await s.kinds()).has('probe'), 'back');
  });

for (const intervalMs of [30_000, 60_000])
  test(`prometheus: idle polls of a ${intervalMs / 1000} s source keep an answer across one failure, not two`, async (t) => {
    const s = await setup(t, intervalMs, 10);
    const gap = intervalMs * 10 + 50; // the poller's idle delay, plus the time a poll takes
    await s.kinds();
    s.failing.set('probes', 503);
    s.advance(gap);
    assert.ok((await s.kinds()).has('probe'), 'kept across one failed poll');
    s.advance(gap);
    assert.ok(!(await s.kinds()).has('probe'), 'not kept forever');
  });

test('prometheus: while watched, a slow source still drops a failing query after 5 minutes', async (t) => {
  const s = await setup(t, 60_000, 10);
  await s.kinds();
  s.failing.set('probes', 503);
  for (let i = 1; i < 5; i++) {
    s.advance(60_000);
    assert.ok((await s.kinds()).has('probe'), `kept after ${i} min`);
  }
  s.advance(60_000);
  assert.ok(!(await s.kinds()).has('probe'), 'dropped at 5 min');
});

test('prometheus: after polls that failed as a whole, a failing query gets no longer limit', async (t) => {
  const s = await setup(t, 60_000, 10);
  const outage = async (name: QueryName) => {
    s.net.down = false;
    s.failing.clear();
    assert.ok((await s.kinds()).has('probe'));
    s.net.down = true;
    for (let i = 0; i < 3; i++) {
      s.advance(3 * 60_000);
      await assert.rejects(s.poll());
    }
    s.net.down = false;
    s.failing.set(name, 503);
    s.advance(60_000); // 10 min old: within two idle polls, but not the first failure
  };
  await outage('probes');
  assert.ok(!(await s.kinds()).has('probe'), 'dropped');
  await outage('down');
  await assert.rejects(s.poll(), /no answer on which targets are down/);
});

test('prometheus: a rejected expression (400, 422) still drops only its preset, at once', async (t) => {
  const s = await setup(t);
  await s.kinds();
  for (const status of [400, 422]) {
    s.failing.set('probes', status);
    const k = await s.kinds();
    assert.ok(!k.has('probe') && k.has('host'));
  }
});

test('prometheus: every query failing fails the poll, kept answers or not', async (t) => {
  const s = await setup(t);
  await s.kinds();
  for (const name of Object.keys(buildQueries())) s.failing.set(name as QueryName, 503);
  await assert.rejects(s.kinds(), /^Error: prometheus: every query failed$/);
});

test('prometheus: a failing query is logged once per stretch, without the server text', async (t) => {
  const s = await setup(t);
  s.failing.set('probes', 503);
  await s.kinds();
  await s.kinds();
  assert.deepEqual(
    s.warn.mock.calls.map((c) => c.arguments),
    [['[prometheus] query probes failed: HTTP 503']],
  );
  s.failing.clear();
  await s.kinds();
  s.failing.set('probes', 503);
  await s.kinds();
  assert.equal(s.warn.mock.callCount(), 2);
});

test('prometheus: a down host never reads healthy because the `down` query failed', async (t) => {
  const s = await setup(t);
  const down = async () => (await s.poll()).filter((e) => e.kind === 'host' && e.status === 'down').map((e) => e.id);
  s.failing.set('down', 503);
  await assert.rejects(down(), /no answer on which targets are down/); // first poll: nothing kept yet
  s.failing.clear();
  const before = await down();
  assert.ok(before.length, 'the fixture has a down host');
  s.failing.set('down', 503);
  s.advance(KEEP_MS - 1);
  assert.deepEqual(await down(), before);
  s.advance(1);
  await assert.rejects(down(), /no answer on which targets are down/);
  s.failing.clear();
  assert.deepEqual(await down(), before);
  assert.deepEqual(s.lines, []);
});

for (const name of ['unifiDevices', 'unifi', 'unifiClients'] as const)
  test(`prometheus: losing ${name} for long takes the UniFi bodies out together, without false lines`, async (t) => {
    const s = await setup(t);
    assert.ok((await s.kinds()).has('core'));
    s.failing.set(name, 503);
    s.advance(KEEP_MS);
    const k = await s.kinds();
    assert.ok(!k.has('core') && !k.has('device') && !k.has('client') && k.has('host'));
    s.failing.clear();
    assert.ok((await s.kinds()).has('core'));
    assert.deepEqual(s.lines, []);
  });

for (const name of ['unifiDevices', 'unifi', 'unifiClients'] as const)
  test(`prometheus: ${name} failing on the first polls does not announce every client as joined later`, async (t) => {
    const s = await setup(t);
    s.failing.set(name, 503);
    await s.poll();
    await s.poll();
    s.failing.clear();
    assert.ok((await s.kinds()).has('client'));
    assert.equal(s.lines.length, 0);
    const [c] = fixture.unifiClients!;
    const joined = { ...c, metric: { ...c.metric, mac: '02:00:00:00:00:99', ip: '' } };
    fixture.unifiClients!.push(joined);
    t.after(() => void fixture.unifiClients!.splice(fixture.unifiClients!.indexOf(joined), 1));
    await s.poll();
    assert.equal(s.lines.filter((l) => l.endsWith('joined the network')).length, 1, 'a real join still prints');
  });
