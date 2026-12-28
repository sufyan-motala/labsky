// Spec tests: what the sky and the terminal do when a busy Prometheus fails some of the preset queries.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { KEEP_MS, createPrometheusAdapter } from '../src/adapters/prometheus.ts';
import { type PromData, type PromSeries, type QueryName, buildQueries } from '../src/adapters/prometheus-map.ts';
import { createQueriesAdapter, parseRules } from '../src/adapters/prometheus-queries.ts';

const SERVER_TEXT = 'server-supplied-detail';
const ser = (metric: Record<string, string>, v: string): PromSeries => ({ metric, value: [0, v] });

const uname = (n: string, instance: string) => ser({ job: 'node', instance, nodename: n }, '1');
const client = (n: number) =>
  ser({ lsky_m: 'rx', mac: `02:00:00:00:00:0${n}`, name: `client-${n}`, gw_name: 'gateway', wired: 'true' }, '10');

/** Two hosts (`beta` is down), a gateway with two clients, a probe and a DNS server. */
const lab = (): PromData => ({
  nodeInfo: [uname('alpha', '192.0.2.1:9100'), uname('beta', '192.0.2.2:9100')],
  node: [ser({ job: 'node', instance: '192.0.2.1:9100', lsky_m: 'cpu' }, '0.25')],
  down: [ser({ job: 'node', instance: '192.0.2.2:9100' }, '0')],
  unifiDevices: [ser({ name: 'gateway', mac: '02:00:00:00:00:aa', type: 'udm' }, '1')],
  unifiClients: [client(1), client(2)],
  probes: [ser({ lsky_m: 'up', job: 'ping', instance: '192.0.2.9', name: 'beacon' }, '1')],
  dns: [ser({ lsky_m: 'technitium.qps', job: 'dns', instance: '192.0.2.3:53' }, '2')],
});

type Fail = number | 'text503';

/** A fake Prometheus: `answer` maps an expression to its series, `fail` an expression to how it goes wrong. */
async function fakeProm(
  t: TestContext,
  answer: (expr: string) => PromSeries[],
  fail: (expr: string) => Fail | undefined,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const expr = new URLSearchParams(body).get('query') ?? '';
      const f = fail(expr);
      if (f === 'text503') {
        res.statusCode = 503;
        res.end('Service Unavailable');
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (f !== undefined) {
        res.statusCode = f;
        res.end(JSON.stringify({ status: 'error', errorType: 'x', error: SERVER_TEXT }));
        return;
      }
      res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: answer(expr) } }));
    });
  });
  // A stalled run must not find the server closing the idle keep-alive socket just as fetch reuses it (ECONNRESET).
  server.keepAliveTimeout = 0;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const close = () =>
    new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  t.after(close);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

async function setup(t: TestContext) {
  const warn = t.mock.method(console, 'warn', () => {});
  const nameOf = new Map(Object.entries(buildQueries()).map(([n, q]) => [q, n as QueryName]));
  const s = {
    data: lab(),
    fail: {} as Partial<Record<QueryName, Fail>>,
    clock: 1_000_000,
    lines: [] as string[],
    warnings: () => warn.mock.calls.map((c) => c.arguments.map(String).join(' ')),
  };
  const prom = await fakeProm(
    t,
    (q) => s.data[nameOf.get(q)!] ?? [],
    (q) => s.fail[nameOf.get(q)!],
  );
  const a = createPrometheusAdapter({ url: prom.url, intervalMs: 15_000, clientNames: true, now: () => s.clock });
  a.start?.((e) => s.lines.push(e.text));
  const poll = async () => (await a.poll(AbortSignal.timeout(30_000))).entities;
  return { ...prom, s, poll };
}

type Entities = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['poll']>>;
const statusOf = (es: Entities, label: string) => es.find((e) => e.label === label)?.status;
const has = (es: Entities, kind: string) => es.some((e) => e.kind === kind);
const failAll = (f: Fail) =>
  Object.fromEntries(Object.keys(buildQueries()).map((n) => [n, f])) as Partial<Record<QueryName, Fail>>;

for (const status of [429, 500, 502, 503, 504]) {
  test(`prometheus keep: ${status} on one preset leaves the whole picture unchanged`, async (t) => {
    const { s, poll } = await setup(t);
    const before = await poll();
    for (const name of Object.keys(s.data) as QueryName[]) {
      s.fail = { [name]: status };
      s.clock += 1000;
      assert.deepEqual(await poll(), before, name);
    }
    assert.deepEqual(s.lines, []);
  });
}

test('prometheus keep: the answer lasts until it is KEEP_MS old, counted from the last success', async (t) => {
  assert.equal(KEEP_MS, 5 * 60_000);
  const { s, poll } = await setup(t);
  await poll();
  const t0 = s.clock;
  s.fail = { probes: 503 };
  // Several failing polls on the way: a failure must not renew the age.
  for (const age of [1000, KEEP_MS / 2, KEEP_MS - 1]) {
    s.clock = t0 + age;
    assert.ok(has(await poll(), 'probe'), `age ${age}`);
  }
  s.clock = t0 + KEEP_MS;
  const late = await poll();
  assert.ok(!has(late, 'probe'));
  assert.ok(has(late, 'host') && has(late, 'client') && has(late, 'core'), 'other presets unaffected');
});

test('prometheus keep: a success in between restarts the age', async (t) => {
  const { s, poll } = await setup(t);
  await poll();
  s.clock += KEEP_MS - 1;
  await poll();
  s.fail = { probes: 503 };
  s.clock += KEEP_MS - 1;
  assert.ok(has(await poll(), 'probe'));
});

test('prometheus keep: other presets stay live, and recovery shows the new answer at once', async (t) => {
  const { s, poll } = await setup(t);
  await poll();
  s.fail = { probes: 503 };
  s.data.probes![0].value[1] = '0';
  s.data.node![0].value[1] = '0.75';
  s.clock += 1000;
  const during = await poll();
  assert.equal(statusOf(during, 'beacon'), 'ok');
  assert.equal(during.find((e) => e.label === 'alpha')?.metrics?.cpu, 0.75);
  s.fail = {};
  s.clock += 1000;
  assert.equal(statusOf(await poll(), 'beacon'), 'crit');
  assert.deepEqual(s.lines, ['beacon probe failing']);

  // After the answer had expired, too.
  s.fail = { probes: 503 };
  s.clock += KEEP_MS;
  assert.ok(!has(await poll(), 'probe'));
  s.fail = {};
  assert.ok(has(await poll(), 'probe'));
});

test('prometheus keep: a preset that never answered has nothing to keep', async (t) => {
  const { s, poll } = await setup(t);
  s.fail = { probes: 503 };
  const es = await poll();
  assert.ok(!has(es, 'probe'));
  assert.ok(has(es, 'host'));
});

test('prometheus keep: a successful empty answer replaces the kept one', async (t) => {
  const { s, poll } = await setup(t);
  await poll();
  s.data.down = [];
  await poll();
  s.fail = { down: 503 };
  assert.equal(statusOf(await poll(), 'beta'), 'ok');
  assert.deepEqual(s.lines, ['beta is back up']);
});

test('prometheus keep: a down host stays down, silently, while the down query fails', async (t) => {
  const { s, poll } = await setup(t);
  assert.equal(statusOf(await poll(), 'beta'), 'down');
  for (const f of [503, undefined, 429, 500, undefined]) {
    s.fail = f === undefined ? {} : { down: f };
    s.clock += 15_000;
    const es = await poll();
    assert.equal(statusOf(es, 'beta'), 'down');
    assert.equal(statusOf(es, 'alpha'), 'ok');
  }
  assert.deepEqual(s.lines, []);
});

test('prometheus keep: a real recovery during the gap is announced once, when the query answers again', async (t) => {
  const { s, poll } = await setup(t);
  await poll();
  s.fail = { down: 503 };
  s.data.down = [];
  await poll();
  assert.deepEqual(s.lines, []);
  s.fail = {};
  assert.equal(statusOf(await poll(), 'beta'), 'ok');
  await poll();
  assert.deepEqual(s.lines, ['beta is back up']);
});

for (const gap of [15_000, KEEP_MS + 15_000]) {
  test(`prometheus keep: clients are not re-announced after a ${gap / 1000} s gap, a new one is`, async (t) => {
    const { s, poll } = await setup(t);
    await poll();
    s.fail = { unifiClients: 503 };
    s.clock += gap;
    await poll();
    s.fail = {};
    s.data.unifiClients!.push(client(3));
    s.clock += 15_000;
    await poll();
    assert.deepEqual(
      s.lines.filter((l) => l.includes('joined')),
      ['client-3 joined the network'],
    );
  });
}

for (const status of [400, 422]) {
  test(`prometheus keep: ${status} drops the preset at once`, async (t) => {
    const { s, poll } = await setup(t);
    await poll();
    s.fail = { probes: status };
    const es = await poll();
    assert.ok(!has(es, 'probe'));
    assert.ok(has(es, 'host') && has(es, 'client'));
    s.fail = {};
    assert.ok(has(await poll(), 'probe'));
  });
}

test('prometheus keep: every query failing rejects, with kept answers and without; then recovers', async (t) => {
  const { s, poll } = await setup(t);
  s.fail = failAll(503);
  await assert.rejects(poll());
  s.fail = {};
  const good = await poll();
  for (const f of [429, 503, 400]) {
    s.fail = failAll(f);
    await assert.rejects(poll(), (e: Error) => !e.message.includes(SERVER_TEXT) && !e.message.includes('127.0.0.1'));
  }
  s.fail = { ...failAll(503), probes: 422 };
  await assert.rejects(poll());
  s.fail = {};
  assert.deepEqual(await poll(), good);
  assert.deepEqual(s.lines, []);
});

test('prometheus keep: a non-JSON 503 rejects the poll, even from one query', async (t) => {
  const { s, poll } = await setup(t);
  await poll();
  s.fail = { probes: 'text503' };
  await assert.rejects(poll(), /^Error: prometheus: HTTP 503$/);
  s.fail = failAll('text503');
  await assert.rejects(poll(), /^Error: prometheus: HTTP 503$/);
});

test('prometheus keep: an unreachable server rejects the poll although answers are kept', async (t) => {
  const { close, poll } = await setup(t);
  await poll();
  await close();
  await assert.rejects(poll(), (e: Error) => /^prometheus: /.test(e.message) && !e.message.includes('127.0.0.1'));
});

test('prometheus keep: one warning per stretch and preset, nothing from the server in it', async (t) => {
  const { s, poll } = await setup(t);
  await poll();
  assert.equal(s.warnings().length, 0);
  for (const f of [503, 500, 429]) {
    s.fail = { probes: f };
    await poll();
  }
  s.clock += KEEP_MS; // expiry is still the same stretch
  await poll();
  assert.equal(s.warnings().length, 1);
  s.fail = {};
  await poll();
  assert.equal(s.warnings().length, 1);
  s.fail = { probes: 503 };
  await poll();
  await poll();
  assert.equal(s.warnings().length, 2);
  for (const w of s.warnings()) {
    assert.ok(!w.includes(SERVER_TEXT), w);
    assert.doesNotMatch(w, /https?:|127\.0\.0\.1/);
  }
});

/** `down` cannot be answered: the poll fails without naming the server or quoting it. */
const noDown = (e: Error) => {
  assert.match(e.message, /^prometheus: /);
  assert.ok(!e.message.includes(SERVER_TEXT) && !/https?:|127\.0\.0\.1/.test(e.message), e.message);
  return true;
};

for (const status of [429, 500, 503]) {
  test(`prometheus keep: ${status} on down rejects once its answer is KEEP_MS old, without a line`, async (t) => {
    const { s, poll } = await setup(t);
    await poll();
    s.fail = { down: status };
    s.clock += KEEP_MS - 1;
    assert.equal(statusOf(await poll(), 'beta'), 'down');
    s.clock += 1;
    await assert.rejects(poll(), noDown);
    s.clock += KEEP_MS;
    await assert.rejects(poll(), noDown);
    s.fail = {};
    assert.equal(statusOf(await poll(), 'beta'), 'down');
    assert.deepEqual(s.lines, []);
  });

  test(`prometheus keep: ${status} on down in the first poll rejects, and the next one is the baseline`, async (t) => {
    const { s, poll } = await setup(t);
    s.fail = { down: status };
    await assert.rejects(poll(), noDown);
    s.fail = {};
    const es = await poll();
    assert.equal(statusOf(es, 'beta'), 'down');
    assert.equal(statusOf(es, 'alpha'), 'ok');
    assert.deepEqual(s.lines, []);
  });
}

test('prometheus keep: a host that recovered while polls were rejected is announced once', async (t) => {
  const { s, poll } = await setup(t);
  await poll();
  s.fail = { down: 503 };
  s.data.down = [];
  s.clock += KEEP_MS;
  await assert.rejects(poll(), noDown);
  s.fail = {};
  await poll();
  await poll();
  assert.deepEqual(s.lines, ['beta is back up']);
});

test('prometheus keep: a rejected down expression (400, 422) does not reject the poll', async (t) => {
  for (const status of [400, 422]) {
    const { s, poll } = await setup(t);
    s.fail = { down: status };
    assert.ok(has(await poll(), 'host'), String(status));
  }
});

const UNIFI_KINDS = ['core', 'device', 'client'];
/** The lab with its internet down, and an access point beside the gateway. */
const unifiLab = (): PromData => {
  const d = lab();
  d.unifiDevices!.push(ser({ name: 'ap', mac: '02:00:00:00:00:bb', type: 'uap' }, '1'));
  d.unifi = [ser({ name: 'gateway', lsky_m: 'wanUp' }, '0'), ser({ name: 'gateway', lsky_m: 'wanRx' }, '1000')];
  return d;
};

for (const name of ['unifiDevices', 'unifi', 'unifiClients'] as const) {
  test(`prometheus keep: without a usable ${name} answer all of UniFi sits out, silently`, async (t) => {
    const { s, poll } = await setup(t);
    s.data = unifiLab();
    const before = await poll();
    assert.equal(statusOf(before, 'gateway'), 'warn');
    for (const k of UNIFI_KINDS) assert.ok(has(before, k), k);
    s.fail = { [name]: 503 };
    s.clock += KEEP_MS - 1;
    assert.deepEqual(await poll(), before);
    s.clock += 1;
    const out = await poll();
    for (const k of UNIFI_KINDS) assert.ok(!has(out, k), k);
    assert.equal(statusOf(out, 'alpha'), 'ok');
    assert.equal(statusOf(out, 'beta'), 'down');
    assert.ok(has(out, 'probe') && has(out, 'service'), 'other presets unaffected');
    s.fail = {};
    s.clock += 1000;
    assert.deepEqual(await poll(), before);
    assert.deepEqual(s.lines, []);
  });

  test(`prometheus keep: ${name} failing in the first poll shows no UniFi bodies`, async (t) => {
    const { s, poll } = await setup(t);
    s.data = unifiLab();
    s.fail = { [name]: 503 };
    const es = await poll();
    for (const k of UNIFI_KINDS) assert.ok(!has(es, k), k);
    assert.ok(has(es, 'host') && has(es, 'probe'));
    assert.deepEqual(s.lines, []);
  });
}

test('prometheus keep: a rejected unifi expression (400, 422) leaves the UniFi bodies up', async (t) => {
  for (const status of [400, 422]) {
    const { s, poll } = await setup(t);
    s.data = unifiLab();
    await poll();
    s.fail = { unifi: status };
    const es = await poll();
    for (const k of UNIFI_KINDS) assert.ok(has(es, k), `${status} ${k}`);
    s.fail = { unifiClients: status };
    const es2 = await poll();
    for (const k of UNIFI_KINDS) assert.ok(has(es2, k), `${status} ${k}`);
  }
});

for (const status of [400, 422]) {
  test(`prometheus keep: a one-off ${status} on down or unifi announces no recovery`, async (t) => {
    const { s, poll } = await setup(t);
    s.data = unifiLab();
    const before = await poll();
    assert.equal(statusOf(before, 'beta'), 'down');
    assert.equal(statusOf(before, 'gateway'), 'warn');
    for (const name of ['down', 'unifi']) {
      s.fail = { [name]: status };
      s.clock += 1000;
      assert.deepEqual(await poll(), before, name);
      s.fail = {};
      s.clock += 1000;
      assert.deepEqual(await poll(), before, name);
    }
    assert.deepEqual(s.lines, []);
    s.data.down = [];
    s.data.unifi![0] = ser({ name: 'gateway', lsky_m: 'wanUp' }, '1');
    await poll();
    assert.deepEqual(s.lines, ['beta is back up', 'gateway: internet back'], 'a real recovery still prints');
  });

  test(`prometheus keep: a one-off ${status} on unifiClients announces nobody leaving or joining`, async (t) => {
    const { s, poll } = await setup(t);
    const before = await poll();
    s.fail = { unifiClients: status };
    s.clock += 1000;
    assert.deepEqual(await poll(), before);
    s.fail = {};
    s.clock += 1000;
    assert.deepEqual(await poll(), before);
    assert.deepEqual(s.lines, []);
    s.data.unifiClients = [client(3)];
    await poll();
    assert.deepEqual(s.lines, ['client-3 joined the network', 'a client left (1 online)'], 'real changes still print');
  });

  test(`prometheus keep: ${status} on unifiClients from the first poll on: the first list is the baseline`, async (t) => {
    const { s, poll } = await setup(t);
    s.fail = { unifiClients: status };
    for (let i = 0; i < 2; i++) {
      const es = await poll();
      assert.ok(has(es, 'core') && !has(es, 'client'), 'the gateway stays');
    }
    s.fail = {};
    assert.ok(has(await poll(), 'client'));
    assert.deepEqual(s.lines, []);
    s.data.unifiClients!.push(client(3));
    await poll();
    assert.deepEqual(s.lines, ['client-3 joined the network']);
  });

  test(`prometheus keep: ${status} on unifiClients right after UniFi's first answer was withheld: no lines`, async (t) => {
    const { s, poll } = await setup(t);
    s.fail = { unifi: 503 };
    await poll();
    s.fail = { unifiClients: status };
    assert.ok(has(await poll(), 'client'), 'the list from the first poll is still good');
    s.fail = {};
    await poll();
    assert.deepEqual(s.lines, []);
  });

  test(`prometheus keep: ${status} on unifiClients for longer than KEEP_MS: only the clients go, an outage still prints`, async (t) => {
    const { s, poll } = await setup(t);
    const wan = (up: string) => (s.data.unifi![0] = ser({ name: 'gateway', lsky_m: 'wanUp' }, up));
    s.data = unifiLab();
    wan('1');
    const before = await poll();
    s.fail = { unifiClients: status };
    s.clock += KEEP_MS;
    const es = await poll();
    assert.ok(has(es, 'core') && has(es, 'device') && !has(es, 'client'));
    for (const e of es) assert.equal(e.metrics?.clients, undefined, `${e.label}: unknown, not 0`);
    assert.deepEqual(s.lines, []);
    wan('0');
    assert.equal(statusOf(await poll(), 'gateway'), 'warn');
    wan('1');
    assert.equal(statusOf(await poll(), 'gateway'), 'ok');
    assert.deepEqual(s.lines.splice(0), ['gateway: internet down', 'gateway: internet back']);
    s.fail = {};
    assert.deepEqual(await poll(), before);
    assert.deepEqual(s.lines, [], 'nobody left or joined');
  });

  test(`prometheus keep: ${status} for longer than KEEP_MS: down fails the poll, UniFi sits out, no lines`, async (t) => {
    const { s, poll } = await setup(t);
    s.data = unifiLab();
    const before = await poll();
    s.fail = { down: status };
    s.clock += KEEP_MS;
    await assert.rejects(poll(), noDown);
    s.fail = { unifi: status };
    s.clock += KEEP_MS;
    const es = await poll();
    for (const k of UNIFI_KINDS) assert.ok(!has(es, k), k);
    assert.equal(statusOf(es, 'beta'), 'down');
    s.fail = {};
    assert.deepEqual(await poll(), before);
    assert.deepEqual(s.lines, []);
    for (const w of s.warnings()) assert.ok(w.endsWith('failed: rejected') && !w.includes(SERVER_TEXT), w);
  });
}

test('prometheus-queries: a failing rule keeps its last bodies, the others carry on', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const values: Record<string, string> = { qa: '1', qb: '1' };
  let fail: Record<string, Fail> = {};
  const { url } = await fakeProm(
    t,
    (q) => [ser({ unit: q }, values[q])],
    (q) => fail[q],
  );
  const rules = parseRules(
    JSON.stringify([
      { name: 'a', query: 'qa' },
      { name: 'b', query: 'qb' },
    ]),
  );
  let clock = 1_000_000;
  const a = createQueriesAdapter({ url, intervalMs: 15_000, rules, now: () => clock });
  const poll = async () =>
    (await a.poll(AbortSignal.timeout(30_000))).entities.map((e) => `${e.id}=${e.metrics?.value}`);
  assert.deepEqual(await poll(), ['promq:a/qa=1', 'promq:b/qb=1']);
  let n = 1;
  for (const f of [400, 422, 429, 503]) {
    fail = { qa: f };
    values.qa = '99';
    values.qb = String(++n);
    clock += KEEP_MS; // this adapter's memory has no age limit
    assert.deepEqual(await poll(), ['promq:a/qa=1', `promq:b/qb=${n}`], String(f));
  }
  fail = { qa: 503, qb: 400 };
  await assert.rejects(poll());
  fail = {};
  assert.deepEqual(await poll(), ['promq:a/qa=99', `promq:b/qb=${n}`]);
});
