import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  STEP_GAP_MS,
  type SeriesState,
  createQueriesAdapter,
  fmtValue,
  mapRule,
  mapRuleSeries,
  parseRules,
  ruleEvents,
  statusFor,
} from '../src/adapters/prometheus-queries.ts';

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
  const [r] = parseRules(
    JSON.stringify([{ name: 'b', query: 'q', warnBelow: 30, critBelow: 10, warnAbove: 90, critAbove: 99 }]),
    quiet,
  );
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
  const es = mapRule(r, [
    ser({ ups: 'Cyber', host: 'Oracle', __name__: 'x' }, '150'),
    ser({ ups: 'bad' }, 'NaN'),
    ser({ ups: 'Cyber2' }, '10'),
  ]);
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

const rule1 = (o: object) => parseRules(JSON.stringify([{ name: 'r', query: 'q', ...o }]), quiet)[0];
const items = (r: ReturnType<typeof rule1>, v: string, metric: Record<string, string> = {}) =>
  mapRuleSeries(r, [ser(metric, v)]);

test('ruleEvents: baseline is silent; entering and leaving crit print lines', () => {
  const r = rule1({ label: 'battery', critBelow: 10 });
  const st = new Map<string, SeriesState>();
  assert.deepEqual(ruleEvents(r, st, items(r, '80'), 0, false), []);
  const low = ruleEvents(r, st, items(r, '5'), 1000, true);
  assert.equal(low.length, 1);
  assert.equal(low[0].level, 'crit');
  assert.equal(low[0].target, 'promq:r');
  assert.equal(ruleEvents(r, st, items(r, '5'), 2000, true).length, 0); // still crit: no repeat
  assert.equal(ruleEvents(r, st, items(r, '80'), 3000, true)[0].text, 'battery back to normal');
});

test('ruleEvents: a series that first appears already in crit is reported once primed, not at baseline', () => {
  const r = rule1({ critAbove: 90 });
  assert.deepEqual(ruleEvents(r, new Map(), items(r, '95'), 0, false), []);
  assert.equal(ruleEvents(r, new Map(), items(r, '95'), 0, true).length, 1);
});

test('ruleEvents: step lines fire on a real move, are throttled to one a minute, and use eventText', () => {
  const r = rule1({ label: '{host}', unit: '%', step: 20, eventText: '{host} CPU {prev}% -> {value}%' });
  const st = new Map<string, SeriesState>();
  const at = (v: string, t: number) => ruleEvents(r, st, items(r, v, { host: 'orion' }), t, true);
  at('10', 0); // baseline
  assert.deepEqual(at('25', 61_000), []); // moved 15 < step
  const up = at('40', 62_000);
  assert.equal(up.length, 1);
  assert.equal(up[0].level, 'info');
  assert.equal(up[0].text, 'orion CPU 10% -> 40%');
  assert.deepEqual(at('90', 63_000), []); // big move, but under a minute since the last line
  assert.equal(at('90', 123_000)[0].text, 'orion CPU 40% -> 90%');
});

test('ruleEvents: default step text; bodies:false targets the parent instead of the (undrawn) entity', () => {
  const r = rule1({ label: 'GPU', unit: 'W', step: 10, bodies: false, parent: 'key:host:orion' });
  const st = new Map<string, SeriesState>();
  ruleEvents(r, st, items(r, '20'), 0, true);
  const lines = ruleEvents(r, st, items(r, '80'), 70_000, true);
  assert.equal(lines[0].text, 'GPU: 20W → 80W');
  assert.equal(lines[0].target, 'key:host:orion');
});

test('parseRules: step must be positive; bodies defaults to true', () => {
  const [a, b] = parseRules(
    JSON.stringify([
      { name: 'a', query: 'q', step: -3 },
      { name: 'b', query: 'q', step: 5, bodies: false },
    ]),
    quiet,
  );
  assert.equal(a.step, undefined);
  assert.equal(a.bodies, true);
  assert.equal(b.step, 5);
  assert.equal(b.bodies, false);
});

test('adapter: queries each rule, a rejected rule keeps its last bodies, unreachable throws', async () => {
  let mode: 'ok' | 'reject' | 'down' = 'ok';
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const q = new URLSearchParams(body).get('query');
      if (mode === 'down') return res.writeHead(502).end('bad gateway');
      if (mode === 'reject' && q === 'bad_q')
        return res
          .writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ status: 'error', error: 'parse error' }));
      const val = q === 'good_q' ? '42' : '7';
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          status: 'success',
          data: { resultType: 'vector', result: [{ metric: { n: 'x' }, value: [0, val] }] },
        }),
      );
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const rules = parseRules(
      JSON.stringify([
        { name: 'good', query: 'good_q', metric: 'power' },
        { name: 'bad', query: 'bad_q' },
      ]),
      quiet,
    );
    const a = createQueriesAdapter({
      url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`,
      intervalMs: 15_000, // no hang here: keep a slow machine inside the optional deadline
      rules,
    });
    const first = await a.poll(AbortSignal.timeout(30_000));
    assert.equal(first.entities.length, 2);
    mode = 'reject';
    const second = await a.poll(AbortSignal.timeout(30_000));
    assert.equal(second.entities.length, 2); // bad rule's last bodies kept
    mode = 'down';
    await assert.rejects(a.poll(AbortSignal.timeout(30_000)), /prometheus/);
  } finally {
    srv.close();
  }
});

test('adapter: event-only rules draw nothing but print lines; first poll is silent; lines are capped', async () => {
  let val = '10';
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const result = Array.from({ length: 10 }, (_, i) => ({ metric: { n: String(i) }, value: [0, val] }));
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const rules = parseRules(JSON.stringify([{ name: 'ev', query: 'q', step: 5, bodies: false, max: 10 }]), quiet);
    let clock = 0;
    const a = createQueriesAdapter({
      url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`,
      intervalMs: 15_000, // no hang here: keep a slow machine inside the optional deadline
      rules,
      now: () => clock,
    });
    const lines: string[] = [];
    a.start?.((e) => lines.push(e.text));
    const first = await a.poll(AbortSignal.timeout(30_000));
    assert.deepEqual(first.entities, []); // event-only: no bodies
    assert.equal(lines.length, 0); // baseline
    val = '50';
    clock = 120_000;
    await a.poll(AbortSignal.timeout(30_000));
    assert.equal(lines.length, 6); // 10 series moved, capped at 6 lines
  } finally {
    srv.close();
  }
});

test('mapRule: the max cap never drops a series that breaches a threshold', () => {
  const [r] = parseRules(JSON.stringify([{ name: 'batt', query: 'q', max: 3, warnBelow: 30, critBelow: 10 }]), quiet);
  const series = ['90', '80', '70', '20', '3'].map((v, i) => ser({ sensor: `s${i}` }, v));
  assert.deepEqual(
    mapRule(r, series).map((e) => [e.id, e.status]),
    [
      ['promq:batt/s0', 'ok'],
      ['promq:batt/s3', 'warn'],
      ['promq:batt/s4', 'crit'],
    ],
  );
});

/** Poll a one-rule adapter over scripted results (one `[sensor, value]` list per poll); returns each poll's ids and lines. */
const pollScript = (rule: object, polls: [string, string][][], now?: () => number) =>
  pollRules(
    [{ name: 'batt', query: 'q', ...rule }],
    polls.map((p) => ({ q: p.map(([sensor, v]) => ser({ sensor }, v)) })),
    now,
  );

/** The same for several rules: each poll maps a rule's query to the series it answers with. */
async function pollRules(rules: object[], polls: Record<string, ReturnType<typeof ser>[]>[], now?: () => number) {
  let at = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const result = polls[at][new URLSearchParams(body).get('query') ?? ''];
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const a = createQueriesAdapter({
      url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`,
      intervalMs: 15_000, // no hang here: keep a slow machine inside the optional deadline
      rules: parseRules(JSON.stringify(rules), quiet),
      now,
    });
    let lines: string[] = [];
    a.start?.((e) => lines.push(e.text));
    const out: { ids: string[]; lines: string[] }[] = [];
    for (; at < polls.length; at++) {
      lines = [];
      const { entities } = await a.poll(AbortSignal.timeout(30_000));
      out.push({ ids: entities.map((e) => e.id), lines });
    }
    return out;
  } finally {
    srv.close();
  }
}

test('adapter: alerting series trading places at the cap are not reported again', async () => {
  const a: [string, string][] = [
    ['a', '21'],
    ['b', '20'],
  ];
  const b: [string, string][] = [
    ['a', '20'],
    ['b', '21'],
  ];
  const out = await pollScript({ max: 1, warnBelow: 30 }, [a, b, a, b]);
  // Both were already low at the baseline: neither is news, however often the cap swaps them.
  assert.deepEqual(
    out.map((p) => p.lines),
    [[], [], [], []],
  );
});

test('adapter: a series that starts breaching behind the cap is reported once', async () => {
  const before: [string, string][] = [
    ['a', '21'],
    ['b', '90'],
  ];
  const a: [string, string][] = [
    ['a', '21'],
    ['b', '20'],
  ];
  const b: [string, string][] = [
    ['a', '20'],
    ['b', '21'],
  ];
  const out = await pollScript({ max: 1, warnBelow: 30 }, [before, a, b, a, b]);
  assert.deepEqual(
    out.flatMap((p) => p.lines),
    ['batt: 20'],
  );
});

test('adapter: a reported series that recovers and falls outside the cap still says so', async () => {
  const out = await pollScript({ max: 1, warnBelow: 30, label: '{sensor}' }, [
    [
      ['a', '90'],
      ['b', '80'],
    ],
    [
      ['a', '90'],
      ['b', '20'],
    ],
    [
      ['a', '90'],
      ['b', '80'],
    ],
    [
      ['a', '90'],
      ['b', '20'],
    ],
  ]);
  assert.deepEqual(
    out.map((p) => p.lines),
    [[], ['b: 20'], ['b back to normal'], ['b: 20']],
  );
});

test('adapter: a series first seen behind the cap after the baseline reports its breach and recovery', async () => {
  const at = (b: string): [string, string][] => [
    ['a', '29'],
    ['b', b],
  ];
  const out = await pollScript({ max: 1, warnBelow: 30, label: '{sensor}' }, [
    [['a', '29']],
    at('90'),
    at('20'),
    at('90'),
    at('20'),
  ]);
  assert.deepEqual(
    out.map((p) => p.lines),
    [[], [], ['b: 20'], ['b back to normal'], ['b: 20']],
  );
});

test('mapRule: equal values at the cap do not depend on the order Prometheus returns them in', () => {
  const [r] = parseRules(JSON.stringify([{ name: 'batt', query: 'q', max: 2, warnBelow: 30 }]), quiet);
  const series = ['a', 'b', 'c'].map((sensor) => ser({ sensor }, '0'));
  assert.deepEqual(mapRule(r, series), mapRule(r, [...series].reverse()));
});

const LONG = 'x'.repeat(60); // ids keep 60 characters of the labels, so everything after this is cut off

test('adapter: series that slug alike keep their ids and names when one starts and stops alerting', async () => {
  const at = (b: string): [string, string][] => [
    [`${LONG}a`, '90'],
    [`${LONG}b`, b],
  ];
  const out = await pollScript({ warnBelow: 30, label: '{sensor}' }, [at('80'), at('20'), at('80')]);
  const [a, b] = out[0].ids;
  assert.equal(a, `promq:batt/${LONG}`);
  assert.match(b, new RegExp(`^promq:batt/${LONG}-[0-9a-f]{10}$`));
  assert.deepEqual(out, [
    { ids: [a, b], lines: [] },
    { ids: [a, b], lines: [`${LONG}b: 20`] },
    { ids: [a, b], lines: [`${LONG}b back to normal`] },
  ]);
});

test('adapter: a series keeps its id and stays quiet when one that slugs alike vanishes and returns', async () => {
  const a: [string, string] = [`${LONG}a`, '10'];
  const b: [string, string] = [`${LONG}b`, '90'];
  const out = await pollScript({ warnAbove: 80, label: '{sensor}' }, [[a, b], [b], [a, b], [b, a]]);
  const [idB, idA] = out[0].ids;
  assert.notEqual(idA, idB);
  assert.deepEqual(out, [
    { ids: [idB, idA], lines: [] },
    { ids: [idB], lines: [] },
    { ids: [idB, idA], lines: [] },
    { ids: [idB, idA], lines: [] },
  ]);
});

test('adapter: a newcomer that slugs like a series that just vanished does not inherit its status', async () => {
  const out = await pollScript({ warnAbove: 80, label: '{sensor}' }, [[[`${LONG}a`, '90']], [[`${LONG}b`, '10']]]);
  assert.deepEqual(out[1].lines, []);
  assert.notEqual(out[1].ids[0], out[0].ids[0]);
});

test('adapter: a series relabelled past the cut keeps its id and does not repeat its warning', async () => {
  const at = (version: string, v = '90') => ({ q: [ser({ instance: LONG, version }, v)] });
  const out = await pollRules(
    [{ name: 'r', query: 'q', warnAbove: 80, label: '{version}' }],
    [at('1', '10'), at('1'), at('2'), at('3'), at('4', '10')],
  );
  const ids = [`promq:r/${LONG}`];
  assert.deepEqual(out, [
    { ids, lines: [] },
    { ids, lines: ['1: 90'] },
    { ids, lines: [] },
    { ids, lines: [] },
    { ids, lines: ['4 back to normal'] },
  ]);
});

test('adapter: relabelling one of two that slug alike leaves both ids alone; two at once are newcomers', async () => {
  const at = (...pods: string[]) => ({ q: pods.map((pod, i) => ser({ instance: LONG, pod }, String(90 - i))) });
  const out = await pollRules([{ name: 'r', query: 'q' }], [at('a', 'b'), at('a', 'c'), at('d', 'e')]);
  assert.deepEqual(out[1].ids, out[0].ids);
  assert.equal(new Set([...out[0].ids, ...out[2].ids]).size, 4);
});

test('adapter: several series relabelled in one poll keep their ids when their other labels tell them apart', async () => {
  // Values swap order between polls, so pairing by position would swap the two.
  const at = (version: string, a: string, b: string) => ({
    q: [
      ser({ instance: LONG, volume: 'a', version, tag: `v${version}` }, a),
      ser({ instance: LONG, volume: 'b', version, tag: `v${version}` }, b),
    ],
  });
  const out = await pollRules(
    [{ name: 'r', query: 'q', warnAbove: 80, label: '{volume}' }],
    [at('1', '10', '20'), at('1', '90', '95'), at('2', '95', '90'), at('3', '10', '90')],
  );
  const [b, a] = out[0].ids;
  assert.deepEqual(out, [
    { ids: [b, a], lines: [] },
    { ids: [b, a], lines: ['b: 95', 'a: 90'] },
    { ids: [a, b], lines: [] },
    { ids: [b, a], lines: ['a back to normal'] },
  ]);
});

test('adapter: a series that starts alerting does not take over the body it shares a key with', async () => {
  const at = (b: string) => ({ q: [ser({ host: 'h1', s: 'a' }, '90'), ser({ host: 'h1', s: 'b' }, b)] });
  for (const max of [2, 25]) {
    const out = await pollRules(
      [{ name: 'k', query: 'q', keys: ['host:{host}'], warnBelow: 30, max }],
      [at('80'), at('20'), at('80')],
    );
    // The first entity is the one stitching keeps as the primary.
    for (const p of out) assert.deepEqual(p.ids, ['promq:k/h1-a', 'promq:k/h1-b']);
  }
});

test('adapter: undrawn series of one rule do not use up the line of a drawn series of another', async () => {
  const at = (v: string) => ({
    a: Array.from({ length: 40 }, (_, i) => ser({ i: String(i) }, v)),
    z: [ser({ i: 'z' }, v)],
  });
  const out = await pollRules(
    [
      { name: 'a', query: 'a', max: 3, critAbove: 90, label: 'a{i}' },
      { name: 'z', query: 'z', critAbove: 90 },
    ],
    [at('1'), at('95')],
  );
  assert.equal(out[1].lines.length, 6);
  assert.equal(out[1].lines[3], 'z: 95');
});

test('adapter: drawn lines of any level go before more severe undrawn ones', async () => {
  let t = 0;
  const now = () => (t += STEP_GAP_MS);
  const at = (a: string, warn: string, step: string) => ({
    a: Array.from({ length: 40 }, (_, i) => ser({ i: String(i) }, a)),
    w: [ser({ i: 'w' }, warn)],
    s: [ser({ i: 's' }, step)],
  });
  const out = await pollRules(
    [
      { name: 'a', query: 'a', max: 3, critAbove: 90, label: 'a{i}' },
      { name: 'w', query: 'w', warnAbove: 50 },
      { name: 's', query: 's', step: 5 },
    ],
    [at('1', '10', '10'), at('95', '60', '20'), at('1', '60', '20'), at('95', '10', '20')],
    now,
  );
  // Three drawn crit lines, then the other rules' drawn lines; undrawn crit series get only the lines left over.
  assert.equal(out[1].lines.length, 6);
  assert.deepEqual(out[1].lines.slice(3, 5), ['w: 60', 's: 10 → 20']);
  assert.match(out[1].lines[5], /^a\d+: 95$/);
  assert.equal(out[3].lines.length, 6);
  assert.equal(out[3].lines[3], 'w back to normal');
});

test('adapter: a series entering the cap starts a new step baseline', async () => {
  let t = 0;
  const now = () => (t += STEP_GAP_MS);
  const at = (a: string, b: string): [string, string][] => [
    ['a', a],
    ['b', b],
  ];
  const out = await pollScript(
    { max: 1, step: 5, label: '{sensor}' },
    [at('50', '1'), at('50', '60'), at('50', '70')],
    now,
  );
  // b's move from 1 to 60 happened behind the cap; from then on it is drawn and its moves are news.
  assert.deepEqual(
    out.map((p) => p.lines),
    [[], [], ['b: 60 → 70']],
  );
});

test('mapRule: a suffix never collides with a series whose own label ends in it', () => {
  const [r] = parseRules(JSON.stringify([{ name: 'a', query: 'q' }]), quiet);
  const es = mapRule(
    r,
    ['A B', 'a b', 'a-b', 'a-b-2'].map((i) => ser({ i }, '1')),
  );
  assert.equal(new Set(es.map((e) => e.id)).size, 4);
});

test('mapRuleSeries: thousands of series that slug alike map without stalling the server', () => {
  const [r] = parseRules(JSON.stringify([{ name: 'a', query: 'q' }]), quiet);
  const series = Array.from({ length: 6000 }, (_, i) => ser({ i: `${LONG}${i}` }, String(i)));
  const t0 = process.threadCpuUsage(); // CPU time: waiting for a core is not a stall of ours
  const held = new Map<string, string>();
  const ids = new Set(mapRuleSeries(r, series, held).map((m) => m.entity.id));
  mapRuleSeries(
    r,
    series.map((s) => ser({ ...s.metric, version: '2' }, '1')),
    held,
  ); // and all relabelled at once
  const used = process.threadCpuUsage(t0);
  const ms = (used.user + used.system) / 1000;
  assert.equal(ids.size, 6000);
  assert.ok(ms < 2000, `took ${Math.round(ms)} ms`); // tens of ms; probing every suffix from 2 took many seconds
});
