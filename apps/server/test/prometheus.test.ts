// The adapter's I/O against a fake Prometheus: form-encoded POST instant queries, partial failures, hard failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { createPrometheusAdapter } from '../src/adapters/prometheus.ts';
import { type PromData, buildQueries } from '../src/adapters/prometheus-map.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/prom-poll.json', import.meta.url), 'utf8')) as PromData;

/** A fake Prometheus that answers each of the adapter's queries from the fixture; `reject` names get a 400. */
async function fakeProm(
  reject: string[] = [],
  rateWindow?: string,
): Promise<{ url: string; seen: string[]; server: Server }> {
  const byExpr = new Map(Object.entries(buildQueries({ rateWindow })).map(([name, q]) => [q, name as keyof PromData]));
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/prom/api/v1/query');
      assert.match(req.headers['content-type'] ?? '', /application\/x-www-form-urlencoded/);
      const name = byExpr.get(new URLSearchParams(body).get('query') ?? '');
      seen.push(name ?? '?');
      res.setHeader('content-type', 'application/json');
      if (!name || reject.includes(name)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ status: 'error', errorType: 'bad_data', error: 'parse error' }));
        return;
      }
      res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: fixture[name] ?? [] } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/prom`, seen, server };
}

test('adapter: id/label, one POST per query, full picture', async () => {
  const { url, seen, server } = await fakeProm();
  try {
    const a = createPrometheusAdapter({ url, intervalMs: 15000 });
    assert.equal(a.id, 'prometheus');
    assert.equal(a.label, 'prometheus');
    assert.equal(a.intervalMs, 15000);
    const r = await a.poll(AbortSignal.timeout(5000));
    assert.equal(seen.length, Object.keys(buildQueries()).length);
    assert.ok(!seen.includes('?'));
    const kinds = new Set(r.entities.map((e) => e.kind));
    for (const k of ['core', 'host', 'device', 'client', 'service', 'probe']) assert.ok(kinds.has(k as never), k);
    assert.equal(r.edges?.length, 2);
  } finally {
    server.close();
  }
});

test('adapter: sends its queries with the configured rate window', async () => {
  const { url, seen, server } = await fakeProm([], '1m');
  try {
    await createPrometheusAdapter({ url, intervalMs: 1000, rateWindow: '1m' }).poll(AbortSignal.timeout(5000));
    assert.equal(seen.length, 10);
    assert.ok(!seen.includes('?'));
  } finally {
    server.close();
  }
});

test('adapter: a query Prometheus rejects only drops that preset', async () => {
  const { url, server } = await fakeProm(['probes']);
  try {
    const r = await createPrometheusAdapter({ url, intervalMs: 1000 }).poll(AbortSignal.timeout(5000));
    assert.ok(!r.entities.some((e) => e.kind === 'probe'));
    assert.ok(r.entities.some((e) => e.kind === 'host'));
  } finally {
    server.close();
  }
});

test('adapter: unreachable server throws (poller keeps last good data)', async () => {
  const { url, server } = await fakeProm();
  server.close();
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(
    createPrometheusAdapter({ url, intervalMs: 1000 }).poll(AbortSignal.timeout(2000)),
    (e: Error) => /^prometheus: ECONNREFUSED$/.test(e.message) && !e.message.includes('127.0.0.1'), // no host on the wall
  );
});

test('adapter: emits transition events once start() is called', async () => {
  const { url, server } = await fakeProm();
  try {
    const a = createPrometheusAdapter({ url, intervalMs: 1000 });
    const got: string[] = [];
    a.start?.((e) => got.push(e.text));
    await a.poll(AbortSignal.timeout(5000));
    fixture.probes = fixture.probes!.map((s) =>
      s.metric.lsky_m === 'up' && s.metric.instance === '8.8.8.8' ? { ...s, value: [s.value[0], '0'] } : s,
    );
    await a.poll(AbortSignal.timeout(5000));
    a.stop?.();
    assert.deepEqual(got, ['Google probe failing']);
  } finally {
    server.close();
  }
});
