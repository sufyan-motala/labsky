import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createQueriesAdapter, fmtValue, mapRule, parseRules, ruleEvents, statusFor } from '../src/adapters/prometheus-queries.ts';

const quiet = () => {};
const ser = (metric: Record<string, string>, v: string) => ({ metric, value: [0, v] as [number, string] });

test('parseRules: defaults, clamps and skips bad rules without throwing', () => {
  const warns: string[] = [];
  const rules = parseRules(
    JSON.stringify([
      { name: 'UPS', query: 'ups_load', metric: 'power', unit: 'W', max: 9999 },
      { name: 'ups', query: 'dup' },
      { name: 'x', query: 'up', kind: 'planet' },
      { name: 'nope' },
      'garbage',
    ]),
    (m) => warns.push(m),
  );
  assert.equal(rules.length, 1);
  assert.equal(rules[0].name, 'ups');
  assert.equal(rules[0].kind, 'probe');
  assert.equal(rules[0].max, 100);
  assert.equal(rules[0].metric, 'power');
  assert.equal(warns.length, 4);
  assert.deepEqual(parseRules('{not json', quiet), []);
  assert.deepEqual(parseRules('{"a":1}', quiet), []);
});

test('parseRules: at most 20 rules', () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ name: `r${i}`, query: 'up' }));
  assert.equal(parseRules(JSON.stringify(many), quiet).length, 20);
});

test('fmtValue: three significant digits', () => {
  assert.equal(fmtValue(12.3456), '12.3');
  assert.equal(fmtValue(1234.6), '1235');
  assert.equal(fmtValue(0.001234), '0.00123');
  assert.equal(fmtValue(0), '0');
});

test('statusFor: crit beats warn, both directions', () => {
  const [r] = parseRules(JSON.stringify([{ name: 'b', query: 'q', warnBelow: 30, critBelow: 10, warnAbove: 90, critAbove: 99 }]), quiet);
  assert.equal(statusFor(r, 50), 'ok');
  assert.equal(statusFor(r, 25), 'warn');
  assert.equal(statusFor(r, 5), 'crit');
  assert.equal(statusFor(r, 95), 'warn');
  assert.equal(statusFor(r, 100), 'crit');
});

test('mapRule: templates, scale, keys, parent; missing labels drop the field; non-numbers skipped', () => {
  const [r] = parseRules(
    JSON.stringify([
      {
        name: 'ups',
        query: 'q',
        kind: 'device',
        label: 'UPS {ups}',
        metric: 'power',
        scale: 2,
        unit: 'W',
        parent: 'key:host:{host}',
        keys: ['app:ups-{ups}', 'host:{nothere}'],
        category: 'infra',
      },
    ]),
    quiet,
  );
  const es = mapRule(r, [ser({ ups: 'Cyber', host: 'Oracle', __name__: 'x' }, '150'), ser({ ups: 'bad' }, 'NaN'), ser({ ups: 'Cyber2' }, '10')]);
  assert.equal(es.length, 2);
  const [a, b] = es; // sorted by value desc
  assert.equal(a.id, 'promq:ups/oracle-cyber');
  assert.equal(a.label, 'UPS Cyber');
  assert.deepEqual(a.metrics, { power: 300 });
  assert.equal(a.parent, 'key:host:Oracle');
  assert.deepEqual(a.keys, ['app:ups-cyber']);
  assert.equal(a.detail, 'UPS Cyber: 300W');
  assert.equal(a.category, 'infra');
  assert.equal(b.parent, undefined); // no `host` label on that series
});

test('mapRule: series that slug alike still get distinct ids; max caps the list', () => {
  const [r] = parseRules(JSON.stringify([{ name: 'a', query: 'q', max: 2 }]), quiet);
  const es = mapRule(r, [ser({ i: 'A B' }, '3'), ser({ i: 'a-b' }, '2'), ser({ i: 'z' }, '1')]);
  assert.equal(es.length, 2);
  assert.notEqual(es[0].id, es[1].id);
});

test('ruleEvents: silent on first poll, lines on entering/leaving warn or crit', () => {
  const [r] = parseRules(JSON.stringify([{ name: 'b', query: 'q', label: 'battery', critBelow: 10 }]), quiet);
  const low = mapRule(r, [ser({}, '5')]);
  const ok = mapRule(r, [ser({}, '80')]);
  assert.deepEqual(ruleEvents(null, low), []);
  const prevOk = new Map(ok.map((e) => [e.id, e.status] as const));
  const lines = ruleEvents(prevOk, low);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'crit');
  assert.equal(lines[0].target, low[0].id);
  const prevLow = new Map(low.map((e) => [e.id, e.status] as const));
  assert.equal(ruleEvents(prevLow, ok)[0].text, 'battery back to normal');
  assert.deepEqual(ruleEvents(prevOk, ok), []);
});

test('adapter: queries each rule, a rejected rule keeps its last bodies, unreachable throws', async () => {
  let mode: 'ok' | 'reject' | 'down' = 'ok';
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const q = new URLSearchParams(body).get('query');
      if (mode === 'down') return res.writeHead(502).end('bad gateway');
      if (mode === 'reject' && q === 'bad_q') return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'error', error: 'parse error' }));
      const val = q === 'good_q' ? '42' : '7';
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: [{ metric: { n: 'x' }, value: [0, val] }] } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const rules = parseRules(JSON.stringify([{ name: 'good', query: 'good_q', metric: 'power' }, { name: 'bad', query: 'bad_q' }]), quiet);
    const a = createQueriesAdapter({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, intervalMs: 1, rules });
    const first = await a.poll(AbortSignal.timeout(2000));
    assert.equal(first.entities.length, 2);
    mode = 'reject';
    const second = await a.poll(AbortSignal.timeout(2000));
    assert.equal(second.entities.length, 2); // bad rule's last bodies kept
    mode = 'down';
    await assert.rejects(a.poll(AbortSignal.timeout(2000)), /prometheus/);
  } finally {
    srv.close();
  }
});
