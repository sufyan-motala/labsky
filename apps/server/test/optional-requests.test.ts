// Requests an adapter can do without (alerts, VMs, history) must not cost the poll its required data, whether they
// fail, hang or answer nonsense. The poller cuts a poll off after min(interval, 15s) and discards it.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createArrAdapter } from '../src/adapters/arr.ts';
import { dockerAdapter } from '../src/adapters/docker.ts';
import { komodoAdapter } from '../src/adapters/komodo.ts';
import { createServicesAdapter } from '../src/adapters/services.ts';
import { tautulliAdapter } from '../src/adapters/tautulli.ts';
import type { Adapter } from '../src/adapters/types.ts';
import { OPTIONAL_KEEP_MS, unraidAdapter } from '../src/adapters/unraid.ts';
import { softSignal } from '../src/adapters/util.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
const HANG = Symbol('hang');
const FAIL = Symbol('fail');
const INTERVAL = 1000;

/** `answer(request)`: the JSON body, HANG (settles only when aborted) or FAIL (HTTP 500). */
function serve(t: TestContext, answer: (req: string) => unknown) {
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const a = answer(`${url} ${init.body ?? ''}`);
    if (a === FAIL) return new Response('no', { status: 500 });
    if (a !== HANG) return new Response(JSON.stringify(a));
    return new Promise((_, reject) => {
      const abort = () => reject(init.signal?.reason);
      if (init.signal?.aborted) abort();
      else init.signal?.addEventListener('abort', abort);
    });
  });
  // AbortSignal.timeout does not keep the process alive by itself
  const alive = setInterval(() => {}, 100);
  t.after(() => clearInterval(alive));
}

/** One poll under the poller's cut-off for INTERVAL. */
async function poll(a: Adapter) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('cut off')), INTERVAL);
  try {
    const { entities } = await a.poll(ctl.signal);
    assert.ok(!ctl.signal.aborted, 'finished before the cut-off');
    return entities;
  } finally {
    clearTimeout(timer);
  }
}

const stacks = fx('komodo/stacks.json');
const servers = fx('komodo/servers.json');
const komodo = () =>
  komodoAdapter({ url: 'http://komodo.test', apiKey: 'k', apiSecret: 's', hosts: '', intervalMs: INTERVAL });

for (const type of ['ListAlerts', 'ListUpdates', 'ListProcedures'])
  test(`komodo: a hanging ${type} does not freeze stacks and servers`, async (t) => {
    serve(t, (req) => {
      if (req.includes(`"${type}"`)) return HANG;
      if (req.includes('"ListStacks"')) return stacks;
      if (req.includes('"ListServers"')) return servers;
      return req.includes('"ListAlerts"')
        ? fx('komodo/alerts.json')
        : req.includes('"ListUpdates"')
          ? { updates: [] }
          : [];
    });
    const entities = await poll(komodo());
    assert.equal(entities.length, stacks.length + servers.length);
    const box = entities.find((e) => e.id === 'komodo:server/Box');
    assert.equal(box?.detail, type === 'ListAlerts' ? 'connected' : 'open alert');
  });

for (const junk of [null, {}, { alerts: {}, updates: {} }, { alerts: [null], updates: [null] }, [null], 'x'])
  test(`komodo: optional requests answering ${JSON.stringify(junk)} do not fail the poll`, async (t) => {
    serve(t, (req) => (req.includes('"ListStacks"') ? stacks : req.includes('"ListServers"') ? servers : junk));
    assert.equal((await poll(komodo())).length, stacks.length + servers.length);
  });

test('komodo: a list of nothing but nulls is no answer: deploy lines are not repeated', async (t) => {
  let updates: unknown = fx('komodo/updates.json');
  serve(t, (req) => {
    if (req.includes('"ListStacks"')) return stacks;
    if (req.includes('"ListServers"')) return servers;
    return req.includes('"ListUpdates"') ? updates : [];
  });
  const a = komodo();
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  await poll(a);
  assert.equal(lines.length, 3);
  updates = { updates: [null] };
  await poll(a);
  updates = fx('komodo/updates.json');
  await poll(a);
  assert.equal(lines.length, 3);
});

test('softSignal: accepts a fractional interval', () => {
  assert.equal(softSignal(new AbortController().signal, 5000.5).aborted, false);
});

const unraid = () => unraidAdapter({ url: 'http://tower.test', apiKey: 'k', intervalMs: INTERVAL });
const vms = { data: { vms: { domains: [{ id: '1', name: 'desktop', state: 'RUNNING' }] } } };
const extras = {
  data: {
    vars: { shareMoverActive: true },
    notifications: { overview: { unread: { alert: 1, warning: 0 } }, list: [] },
  },
};
const looks = (entities: Awaited<ReturnType<typeof poll>>) => ({
  vm: entities.some((e) => e.id === 'unraid:vm/1'),
  host: entities[0].status,
  alerts: entities[0].metrics?.unreadAlerts,
  mover: entities[0].metrics?.moverActive,
});

for (const [what, broken] of [
  ['failing', FAIL],
  ['hanging', HANG],
] as const)
  test(`unraid: ${what} optional queries keep VMs and the unread alert for an hour`, async (t) => {
    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    let down = false;
    serve(t, (req) => {
      if (req.includes('parityCheckStatus')) return { data: fx('unraid-array.json') };
      if (down) return broken;
      return req.includes('domains') ? vms : req.includes('shareMoverActive') ? extras : { data: {} };
    });
    const a = unraid();
    const kept = { vm: true, host: 'warn', alerts: 1, mover: undefined };
    assert.deepEqual(looks(await poll(a)), { ...kept, mover: 1 });
    down = true;
    now += OPTIONAL_KEEP_MS - 1;
    assert.deepEqual(looks(await poll(a)), kept, 'but not "mover running"');
    now += 1;
    assert.deepEqual(
      looks(await poll(a)),
      { vm: false, host: 'ok', alerts: undefined, mover: undefined },
      'an old answer stops counting',
    );
  });

test('unraid: a real answer replaces the kept one at once', async (t) => {
  let vmAnswer: unknown = vms;
  serve(t, (req) => {
    if (req.includes('parityCheckStatus')) return { data: fx('unraid-array.json') };
    return req.includes('domains') ? vmAnswer : { data: {} };
  });
  const a = unraid();
  assert.equal(looks(await poll(a)).vm, true);
  vmAnswer = { errors: [{ message: 'VMs are not available' }], data: null }; // the VM service was turned off
  assert.equal(looks(await poll(a)).vm, false);
});

for (const junk of [{}, [null], 'x', null])
  test(`unraid: lists answered as ${JSON.stringify(junk)} do not fail the poll, then or later`, async (t) => {
    const nonsense = { vms: { domains: junk }, shares: junk, notifications: { list: junk }, parityHistory: junk };
    let answer: unknown = { data: nonsense };
    serve(t, (req) => (req.includes('parityCheckStatus') ? { data: fx('unraid-array.json') } : answer));
    const a = unraid();
    assert.equal((await poll(a))[0].status, 'ok');
    answer = FAIL;
    assert.equal((await poll(a))[0].status, 'ok');
  });

test('unraid: notifications without a count keep the unread alert', async (t) => {
  let notifications: unknown = extras.data.notifications;
  serve(t, (req) =>
    req.includes('parityCheckStatus') ? { data: fx('unraid-array.json') } : { data: { notifications } },
  );
  const a = unraid();
  for (notifications of [notifications, null, { overview: null }]) assert.equal(looks(await poll(a)).alerts, 1);
});

const activity = fx('tautulli/activity-idle.json');
const history = { response: { result: 'success', data: { data: [{ stopped: 1_800_000_000 }] } } };
const tautulli = () =>
  tautulliAdapter({
    url: 'http://tautulli.test',
    apiKey: 'k',
    showTitles: false,
    container: '',
    host: '',
    intervalMs: INTERVAL,
  });

test('tautulli: a hanging optional request keeps the poll, and history is printed once', async (t) => {
  serve(t, (req) => {
    if (req.includes('get_activity')) return activity;
    return req.includes('get_recently_added') ? HANG : history;
  });
  const a = tautulli();
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  assert.equal((await poll(a))[0].id, 'tautulli:plex');
  await poll(a);
  assert.deepEqual(lines, ['stream ended']);
});

test('tautulli: a poll cut off after the history request does not print it twice', async (t) => {
  const ctl = new AbortController();
  let cut = true;
  serve(t, (req) => {
    if (req.includes('get_activity')) return activity;
    if (req.includes('get_recently_added') && cut) {
      ctl.abort(new Error('cut off'));
      return HANG;
    }
    return history;
  });
  const a = tautulli();
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  await assert.rejects(a.poll(ctl.signal), /timed out/);
  cut = false;
  await poll(a);
  assert.deepEqual(lines, ['stream ended']);
});

for (const junk of [{}, [null], 'x', null])
  test(`tautulli: lists answered as ${JSON.stringify(junk)} do not fail the poll`, async (t) => {
    const nonsense = { response: { result: 'success', data: { data: junk, recently_added: junk } } };
    serve(t, (req) => (req.includes('get_activity') ? activity : nonsense));
    assert.equal((await poll(tautulli()))[0].id, 'tautulli:plex');
  });

// Sources made of independent parts: a part that hangs (host off, packets dropped) must cost only itself.
const byId = (list: { id: string; status: string }[]) => Object.fromEntries(list.map((e) => [e.id, e.status]));

test('arr: a hanging app does not freeze the others or lose their lines, and is dimmed', async (t) => {
  const app = (name: string) => ({ url: `http://${name}.test`, apiKey: 'k' });
  const off = { url: '', apiKey: '' };
  let hang = false;
  let newest = 1;
  serve(t, (req) => {
    if (hang && req.includes('sonarr.test')) return HANG;
    if (req.includes('/history'))
      return { records: [{ id: newest, eventType: 'grabbed', date: new Date().toISOString() }] };
    return req.includes('/queue') || req.includes('/wanted') ? { totalRecords: 0 } : [];
  });
  const a = createArrAdapter({
    radarr: app('radarr'),
    sonarr: app('sonarr'),
    prowlarr: off,
    bazarr: off,
    seerr: off,
    showTitles: false,
    intervalMs: INTERVAL,
  });
  const lines: string[] = [];
  a.start?.((e) => lines.push(e.text));
  await poll(a);
  hang = true;
  newest = 2;
  lines.length = 0;
  assert.deepEqual(byId(await poll(a)), { 'arr:radarr': 'ok', 'arr:sonarr': 'down' });
  assert.deepEqual(lines, ['movie grabbed']);
});

test('services: a hanging probe does not freeze the others', async (t) => {
  serve(t, (req) => (req.includes('honcho.test') ? HANG : req.includes('/api/ps') ? { models: [] } : { version: '1' }));
  const a = createServicesAdapter({
    ollamaUrl: 'http://ollama.test',
    honchoUrl: 'http://honcho.test',
    cloudflaredMetricsUrl: '',
    intervalMs: INTERVAL,
  });
  assert.deepEqual(byId(await poll(a)), { 'services:ollama': 'ok', 'services:honcho': 'down' });
});

const container = (n: string) => ({ Id: n, Names: [`/${n}`], Image: `${n}:1`, State: 'running', Status: 'Up' });

test('docker: a container whose stats hang does not freeze the host', async (t) => {
  serve(t, (req) => {
    if (req.includes('/stuck/stats')) return HANG;
    if (req.includes('/stats')) return { memory_stats: { usage: 1000, limit: 4000 } };
    return req.includes('/info') ? { Name: 'orion' } : [container('stuck'), container('web')];
  });
  const entities = await poll(
    dockerAdapter({ url: 'http://docker.test', socket: '', enabled: true, intervalMs: INTERVAL }),
  );
  const mem = Object.fromEntries(entities.map((e) => [e.id, e.metrics?.memBytes]));
  assert.equal(mem['docker:orion/web'], 1000);
  assert.ok('docker:orion/stuck' in mem, 'still in the sky');
  assert.equal(mem['docker:orion/stuck'], undefined);
});

/** Docker listing `stuck` hanging containers before `healthy` ones; stats run four at a time. */
function stuckDocker(t: TestContext, stuck: number, healthy: number) {
  const names = [
    ...Array.from({ length: stuck }, (_, i) => `stuck${i}`),
    ...Array.from({ length: healthy }, (_, i) => `web${i}`),
  ];
  serve(t, (req) => {
    if (req.includes('/containers/stuck')) return HANG;
    if (req.includes('/stats')) return { memory_stats: { usage: 1000, limit: 4000 } };
    return req.includes('/info') ? { Name: 'orion' } : names.map(container);
  });
  return dockerAdapter({ url: 'http://docker.test', socket: '', enabled: true, intervalMs: INTERVAL });
}

test('docker: stuck containers that keep the others from being asked fail one poll, then go last', async (t) => {
  const a = stuckDocker(t, 5, 3);
  await assert.rejects(poll(a), /^Error: docker: container stats timed out$/, 'last good data stays');
  const mem = Object.fromEntries((await poll(a)).map((e) => [e.id, e.metrics?.memBytes]));
  for (const n of ['web0', 'web1', 'web2']) assert.equal(mem[`docker:orion/${n}`], 1000);
  assert.equal(mem['docker:orion/stuck0'], undefined);
});

test('docker: when no container answers with stats the poll keeps failing', async (t) => {
  const a = stuckDocker(t, 5, 0);
  for (let i = 0; i < 3; i++) await assert.rejects(poll(a), /container stats timed out/);
});

test('docker: containers that recover are asked again although others stay stuck', async (t) => {
  let hang = true;
  const names = ['stuck0', 'stuck1', 'stuck2', 'stuck3', 'web0', 'web1'];
  serve(t, (req) => {
    if (req.includes('/stats'))
      return hang || req.includes('/stuck') ? HANG : { memory_stats: { usage: 1000, limit: 4000 } };
    return req.includes('/info') ? { Name: 'orion' } : names.map(container);
  });
  const a = dockerAdapter({ url: 'http://docker.test', socket: '', enabled: true, intervalMs: INTERVAL });
  for (let i = 0; i < 2; i++) await assert.rejects(poll(a), /container stats timed out/); // all six marked as stuck
  hang = false;
  await poll(a).catch(() => {}); // may still spend its turn on the stuck ones
  const mem = Object.fromEntries((await poll(a)).map((e) => [e.id, e.metrics?.memBytes]));
  assert.equal(mem['docker:orion/web0'], 1000);
  assert.equal(mem['docker:orion/web1'], 1000);
});

test('docker: a slow answer without running containers is not a stats failure', async (t) => {
  serve(t, (req) => (req.includes('/info') ? { Name: 'orion' } : []));
  // No clock: the soft limit runs out while /info is being answered, however long that takes on this machine.
  const soft = new AbortController();
  const limits: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    limits.push(ms);
    return soft.signal;
  });
  const answer = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.toString().includes('/info')) soft.abort(new DOMException('soft limit', 'TimeoutError'));
    return answer(url, init);
  });
  const a = dockerAdapter({ url: 'http://docker.test', socket: '', enabled: true, intervalMs: INTERVAL });
  const { entities } = await a.poll(new AbortController().signal); // nothing hangs here: no cut-off to race
  assert.deepEqual(limits, [500], 'precondition: the soft limit was set, and has run out');
  assert.deepEqual(byId(entities), { 'docker:orion': 'ok' });
});
