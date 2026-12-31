import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALERTS_KEEP_MS, komodoAdapter } from '../src/adapters/komodo.ts';
import {
  alertEvents,
  mapServers,
  mapStacks,
  openAlertLevels,
  stackStatus,
  updateAvailableEvents,
  updateEvents,
} from '../src/adapters/komodo-map.ts';
import type { NewEvent } from '../src/store.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/komodo/${n}`, import.meta.url), 'utf8'));
const stacks = fx('stacks.json');
const servers = fx('servers.json');
const updates = fx('updates.json').updates;
const alerts = fx('alerts.json').alerts;
const names = new Map<string, string>(stacks.map((s: { id: string; name: string }) => [s.id, s.name]));

test('komodo: stacks are weak stack bodies keyed stack:<name>', () => {
  const [media, ops, lab] = mapStacks(stacks);
  assert.equal(media.id, 'komodo:stack/media');
  assert.equal(media.kind, 'stack');
  assert.equal(media.weak, true);
  assert.deepEqual(media.keys, ['stack:media']);
  assert.equal(media.parent, 'key:host:box');
  assert.equal(media.status, 'ok');
  assert.equal(media.detail, 'update available');
  assert.equal(media.metrics?.updates, 1);
  assert.equal(ops.status, 'warn');
  assert.deepEqual(lab.keys, ['stack:lab']);
  assert.equal(lab.status, 'down');
});

test('komodo: state mapping', () => {
  assert.equal(stackStatus('running'), 'ok');
  assert.equal(stackStatus('dead'), 'crit');
  assert.equal(stackStatus('weird'), 'unknown');
});

test('komodo: servers are weak hosts with fractions; unreachable warns; open alert flags', () => {
  const [box, edge] = mapServers(servers, openAlertLevels(alerts));
  assert.equal(box.keys?.[0], 'host:box');
  assert.equal(box.weak, true);
  assert.equal(box.metrics?.cpu, 0.25);
  assert.equal(box.metrics?.mem, 0.375);
  assert.equal(box.metrics?.disk, 0.5);
  assert.equal(box.status, 'warn'); // open memory alert
  assert.equal(edge.status, 'warn');
  assert.equal(edge.metrics, undefined);
  assert.equal(mapServers(servers)[0].status, 'ok');
});

test('komodo: first poll seeds the 3 newest stack lines with real timestamps, never names who', () => {
  const r = updateEvents(undefined, updates, names);
  assert.equal(r.events.length, 3);
  assert.deepEqual(r.events.map((e) => e.text).sort(), [
    'media: deploy started',
    'media: restarted',
    'ops: deploy failed',
  ]);
  const byText = Object.fromEntries(r.events.map((e) => [e.text, e]));
  assert.equal(byText['ops: deploy failed'].level, 'crit', 'a failed deploy is critical: it gets a supernova');
  assert.equal(byText['ops: deploy failed'].ts, 1797213900000);
  assert.equal(byText['media: deploy started'].ts, 1797214000000);
  assert.ok(byText['media: restarted']);
  for (const e of r.events) assert.ok(!/someone|op-1/.test(JSON.stringify(e)));
});

test('komodo: lines never repeat; started then finished', () => {
  const first = updateEvents(undefined, updates, names);
  const again = updateEvents(first.seen, updates, names);
  assert.deepEqual(again.events, []);
  const done = updates.map((u: { id: string }) => (u.id === 'u5' ? { ...u, status: 'Complete', success: true } : u));
  const fin = updateEvents(again.seen, done, names);
  assert.deepEqual(
    fin.events.map((e) => e.text),
    ['media: deployed'],
  );
  assert.deepEqual(updateEvents(fin.seen, done, names).events, []);
});

test('komodo: config edits and unknown stacks are not news', () => {
  const r = updateEvents(
    undefined,
    [
      {
        id: 'x',
        operation: 'UpdateStack',
        start_ts: 1,
        status: 'Complete',
        success: true,
        target: { type: 'Stack', id: 'stack-id-1' },
      },
      { id: 'y', operation: 'DeployStack', start_ts: 1, status: 'Complete', target: { type: 'Stack', id: 'nope' } },
    ],
    names,
  );
  assert.deepEqual(r.events, []);
});

test('komodo: update-available and alert lines only on change', () => {
  const a = updateAvailableEvents(undefined, stacks);
  assert.deepEqual(a.events, []);
  assert.deepEqual([...a.keys], ['media/indexer']);
  const clean = stacks.map((s: { info: { services: object[] } }) => ({ ...s, info: { ...s.info, services: [] } }));
  const b = updateAvailableEvents(a.keys, clean);
  assert.deepEqual(b.events, []);
  assert.deepEqual(
    updateAvailableEvents(b.keys, stacks).events.map((e) => e.text),
    ['media: update available for indexer'],
  );

  const s0 = alertEvents(undefined, []);
  assert.deepEqual(s0.events, []);
  const s1 = alertEvents(s0.seen, alerts);
  assert.deepEqual(
    s1.events.map((e) => e.text),
    ['Box: mem alert'],
  );
  assert.equal(s1.events[0].level, 'warn');
  assert.deepEqual(alertEvents(s1.seen, alerts).events, []);
});

test('komodo: adapter reads only /read, sends the key pair, emits seeded lines once', async () => {
  const calls: Array<{ url: string; type: string; key: string | null }> = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const type = JSON.parse(init.body as string).type as string;
    calls.push({ url, type, key: new Headers(init.headers).get('x-api-key') });
    const body = { ListStacks: stacks, ListServers: servers, ListUpdates: { updates }, ListAlerts: { alerts } }[type];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try {
    const a = komodoAdapter({ url: 'http://komodo.test/', apiKey: 'k', apiSecret: 's', hosts: '', intervalMs: 1 });
    const got: NewEvent[] = [];
    a.start?.((e) => got.push(e));
    const r = await a.poll(new AbortController().signal);
    assert.equal(r.entities.length, 5);
    assert.equal(got.length, 3);
    await a.poll(new AbortController().signal);
    assert.equal(got.length, 3);
    assert.ok(calls.every((c) => c.url === 'http://komodo.test/read' && c.key === 'k'));
    assert.deepEqual([...new Set(calls.map((c) => c.type))].sort(), [
      'ListAlerts',
      'ListProcedures',
      'ListServers',
      'ListStacks',
      'ListUpdates',
    ]);
  } finally {
    globalThis.fetch = real;
  }
});

test('komodo: a failed ListAlerts keeps the open alerts for an hour, then drops them', async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  let answer: object | undefined = { alerts };
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const type = JSON.parse(init.body as string).type as string;
    const body = { ListStacks: stacks, ListServers: servers, ListUpdates: { updates }, ListAlerts: answer }[type];
    return body ? new Response(JSON.stringify(body)) : new Response('no', { status: 500 });
  });
  const a = komodoAdapter({ url: 'http://komodo.test', apiKey: 'k', apiSecret: 's', hosts: '', intervalMs: 1 });
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  const box = async () => {
    const e = (await a.poll(new AbortController().signal)).entities.find((x) => x.id === 'komodo:server/Box');
    return `${e?.status}: ${e?.detail}`;
  };

  assert.equal(await box(), 'warn: open alert');
  answer = undefined;
  now += ALERTS_KEEP_MS - 1;
  assert.equal(await box(), 'warn: open alert', 'one failed request does not turn it green');
  now += 1;
  assert.equal(await box(), 'ok: connected', 'an old answer stops counting');
  answer = { alerts };
  assert.equal(await box(), 'warn: open alert');
  answer = { alerts: [] };
  assert.equal(await box(), 'ok: connected', 'a real answer without alerts clears it at once');
  assert.ok(!lines.some((l) => l.includes('alert')), 'the same alert is not announced again');
});

test('komodo: ListAlerts failing from the start leaves servers on their own state', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const type = JSON.parse(init.body as string).type as string;
    const body = { ListStacks: stacks, ListServers: servers }[type];
    return body ? new Response(JSON.stringify(body)) : new Response('no', { status: 403 });
  });
  const a = komodoAdapter({ url: 'http://komodo.test', apiKey: 'k', apiSecret: 's', hosts: '', intervalMs: 1 });
  const { entities } = await a.poll(new AbortController().signal);
  assert.equal(entities.find((e) => e.id === 'komodo:server/Box')?.status, 'ok');
});

test('komodo: HTTP failure throws without leaking the secret', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response('no', { status: 401 })) as typeof fetch;
  try {
    const a = komodoAdapter({
      url: 'http://komodo.test',
      apiKey: 'k',
      apiSecret: 'topsecret',
      hosts: '',
      intervalMs: 1,
    });
    await assert.rejects(
      a.poll(new AbortController().signal),
      (e: Error) => /401/.test(e.message) && !/topsecret/.test(e.message),
    );
  } finally {
    globalThis.fetch = real;
  }
});

test('komodo: host aliases point servers and stacks at the real host', async () => {
  const { applyHostAliases, parseHostAliases } = await import('../src/adapters/komodo.ts');
  const a = parseHostAliases('Local=orion');
  const out = applyHostAliases(
    [
      {
        id: 'komodo:server/Local',
        kind: 'host',
        label: 'Local',
        status: 'ok',
        source: 'komodo',
        keys: ['host:local'],
        weak: true,
      },
      {
        id: 'komodo:stack/ops',
        kind: 'stack',
        label: 'ops',
        status: 'ok',
        source: 'komodo',
        parent: 'key:host:local',
        keys: ['stack:ops'],
        weak: true,
      },
    ],
    a,
  );
  assert.deepEqual(out[0].keys, ['host:orion']);
  assert.equal(out[0].label, 'orion');
  assert.equal(out[1].parent, 'key:host:orion');
  assert.equal(applyHostAliases(out, new Map()), out);
});

test('komodo: a null service entry does not lose an already-read event line', async (t) => {
  let runs: object[] = [];
  let list: object[] = [{ id: '1', name: 'web', info: { state: 'running', services: [] } }];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const type = JSON.parse(init.body as string).type as string;
    const body = { ListStacks: list, ListServers: [], ListUpdates: { updates: runs } }[type] ?? [];
    return new Response(JSON.stringify(body));
  });
  const a = komodoAdapter({ url: 'http://komodo.test', apiKey: 'k', apiSecret: 's', hosts: '', intervalMs: 1 });
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  const poll = () => a.poll(new AbortController().signal);
  await poll();

  const target = { type: 'Stack', id: '1' };
  runs = [{ id: 'u1', operation: 'DeployStack', start_ts: Date.now(), status: 'Complete', success: false, target }];
  const services = [null, { service: 'a', update_available: true }];
  list = [{ id: '1', name: 'web', info: { state: 'dead', services } }];
  const { entities } = await poll();
  assert.deepEqual(lines, ['web: deploy failed', 'web: update available for a']);
  assert.equal(entities[0].status, 'crit', 'the stack still shows its outage');
  assert.equal(entities[0].metrics?.updates, 1);
});

test('komodo: a known update that turns null for a poll is not announced again', () => {
  const web = (services: Array<{ service: string; update_available: boolean } | null>) => [
    { id: '1', name: 'web', info: { services } },
    { id: '2', name: 'web2', info: { services: [] } },
  ];
  const a = { service: 'a', update_available: true };
  let keys = updateAvailableEvents(undefined, web([])).keys;
  const poll = (services: Parameters<typeof web>[0]) => {
    const r = updateAvailableEvents(keys, web(services));
    keys = r.keys;
    return r.events.map((e) => e.text);
  };
  assert.deepEqual(poll([a]), ['web: update available for a']);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(poll([null]), []);
    assert.deepEqual(poll([null]), [], 'still known after a second null');
    assert.deepEqual(poll([a]), []);
  }
  assert.deepEqual(poll([null, { ...a, update_available: false }]), []);
  assert.deepEqual(poll([a]), ['web: update available for a'], 'updated in between, so this one is new');
});

test('komodo: an update hidden by a null on the first poll is old news once it can be read', async (t) => {
  let services: Array<object | null> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { type } = JSON.parse(init.body as string) as { type: string };
    return new Response(JSON.stringify(type === 'ListStacks' ? [{ id: '1', name: 'web', info: { services } }] : []));
  });
  const run = async (...polls: Array<Array<object | null>>) => {
    const a = komodoAdapter({ url: 'http://komodo.test', apiKey: 'k', apiSecret: 's', hosts: '', intervalMs: 1 });
    const lines: string[] = [];
    a.start?.((e) => lines.push(e.text.replace('web: update available for ', '')));
    const perPoll: string[][] = [];
    for (services of polls) {
      await a.poll(new AbortController().signal);
      perPoll.push(lines.splice(0));
    }
    return perPoll;
  };
  const up = (service: string) => ({ service, update_available: true });
  const ok = (service: string) => ({ service, update_available: false });
  assert.deepEqual(await run([null], [up('a')]), [[], []]);
  assert.deepEqual(await run([null], [null], [up('a')]), [[], [], []], 'still unread after a second null');
  assert.deepEqual(await run([null], [ok('a')], [up('a')]), [[], [], ['a']], 'read once, so this update is new');
  assert.deepEqual(await run([null, ok('b')], [null, up('b')], [up('a'), up('b')]), [[], ['b'], []], 'b was read');
});
