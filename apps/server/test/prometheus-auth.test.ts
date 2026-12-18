// PROMETHEUS_URL with user:pass@ (Prometheus behind basic auth): fetch refuses such URLs, so the adapter must move the
// credentials into an Authorization header. Fake Prometheus on loopback; no real host, no real secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { instantQuery } from '../src/adapters/prometheus.ts';
import { createQueriesAdapter, parseRules } from '../src/adapters/prometheus-queries.ts';

async function fakeProm(): Promise<{
  port: number;
  seen: { url?: string; headers: IncomingHttpHeaders }[];
  server: Server;
}> {
  const seen: { url?: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== `Basic ${Buffer.from('lab user:p@ss:w/rd').toString('base64')}`) {
      res.statusCode = 401;
      res.end('Unauthorized');
      return;
    }
    res.end(
      JSON.stringify({
        status: 'success',
        data: { resultType: 'vector', result: [{ metric: { job: 'x' }, value: [0, '1'] }] },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, seen, server };
}

const signal = () => AbortSignal.timeout(2000);

test('prometheus: user:pass@ in the URL becomes basic auth (percent-escapes decoded)', async () => {
  const { port, seen, server } = await fakeProm();
  try {
    const base = new URL(`http://lab%20user:p%40ss%3Aw%2Frd@127.0.0.1:${port}/prom/`);
    const series = await instantQuery(base, 'up', signal());
    assert.equal(series.length, 1);
    assert.equal(seen[0].url, '/prom/api/v1/query', 'path prefix kept, no userinfo on the wire');
    assert.equal(seen[0].headers.authorization, `Basic ${Buffer.from('lab user:p@ss:w/rd').toString('base64')}`);
    assert.equal(base.username, 'lab%20user', 'the caller-owned base URL is not mutated');
  } finally {
    server.close();
  }
});

test('prometheus: no credentials in the URL, no Authorization header', async () => {
  const { port, seen, server } = await fakeProm();
  try {
    await assert.rejects(instantQuery(new URL(`http://127.0.0.1:${port}/`), 'up', signal()), /HTTP 401/);
    assert.equal(seen[0].headers.authorization, undefined);
  } finally {
    server.close();
  }
});

test('prometheus: a stray % in the password is sent literally, not thrown', async () => {
  const { port, seen, server } = await fakeProm();
  try {
    await assert.rejects(instantQuery(new URL(`http://u:p%zz@127.0.0.1:${port}/`), 'up', signal()), /HTTP 401/);
    assert.equal(seen[0].headers.authorization, `Basic ${Buffer.from('u:p%zz').toString('base64')}`);
  } finally {
    server.close();
  }
});

test('prometheus custom queries: credentials in the URL reach the server too', async () => {
  const { port, server } = await fakeProm();
  try {
    const adapter = createQueriesAdapter({
      url: `http://lab%20user:p%40ss%3Aw%2Frd@127.0.0.1:${port}`,
      intervalMs: 1000,
      rules: parseRules(JSON.stringify([{ name: 'jobs', query: 'up' }])),
    });
    const res = await adapter.poll(signal());
    assert.ok(res.entities.length >= 1);
  } finally {
    server.close();
  }
});
