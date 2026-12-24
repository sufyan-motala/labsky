// Requests an adapter can do without (alerts, VMs, history) must not cost the poll its required data, whether they
// fail, hang or answer nonsense. The poller cuts a poll off after min(interval, 15s) and discards it.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { komodoAdapter } from '../src/adapters/komodo.ts';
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
