/// <reference types="node" />
// The spotlight card says why a body is lit up: the newest event about it. Sources that recover or start late (also
// after a server restart) report older lines after newer live ones; those must not replace the reason on the card.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import type { LabEvent, Snapshot } from '@labsky/model';

/** Just enough of an element for the constructor, the agent status and the card. */
class El {
  textContent = '';
  innerHTML = '';
  className = '';
  offsetWidth = 120;
  offsetHeight = 40;
  children: El[] = [];
  classList = { toggle() {} };
  setAttribute() {}
}
const card = new El();
card.children = Array.from({ length: 5 }, () => new El());

async function makeHud() {
  const g = globalThis as unknown as Record<string, unknown>;
  g.document = {
    documentElement: { style: { setProperty() {} } },
    getElementById: (id: string) => (id === 'card' ? card : new El()),
  };
  const realInterval = globalThis.setInterval;
  g.setInterval = () => 0;
  try {
    const { Hud } = await import('../src/hud.ts');
    const { Store } = await import('../src/state.ts');
    const store = new Store();
    const hud = new Hud(store);
    hud.line = () => null; // the log is not under test, and the fake DOM has no element siblings
    store.on((c) => hud.events(c.events));
    return { store, hud };
  } finally {
    g.setInterval = realInterval;
  }
}

const reason = () => card.children[4].textContent;

test('a late, older line about a body does not replace the newer reason on its card', async () => {
  const { store, hud } = await makeHud();
  const now = Date.now();
  const ev = (id: number, ageMs: number, text: string): LabEvent => ({
    id,
    ts: now - ageMs,
    source: 's',
    level: 'warn',
    text,
    target: 'app',
  });
  store.applySnapshot({
    v: 1,
    rev: 1,
    ts: now,
    site: '',
    entities: [{ id: 'app', kind: 'service', label: 'app', status: 'warn', source: 's', metrics: {} }],
    edges: [],
    sources: [],
    events: [ev(1, 60_000, 'app is unhealthy')],
  } as unknown as Snapshot);
  hud.spotlight('app');
  assert.match(reason(), /app is unhealthy$/);

  store.applyDelta({ rev: 2, events: [ev(2, 2 * 3600_000, 'imported 1 episode')] } as never);
  hud.refreshCard();
  assert.match(reason(), /app is unhealthy$/, 'history from two hours ago must not blank the reason');

  store.applyDelta({ rev: 3, events: [ev(3, 5 * 60_000, 'grabbed 1 episode')] } as never);
  hud.refreshCard();
  assert.match(reason(), /app is unhealthy$/, 'nor may an older line that is still fresh replace it');

  store.applyDelta({ rev: 4, events: [ev(4, 60_000, 'same second'), ev(5, 0, 'app is healthy')] } as never);
  hud.refreshCard();
  assert.match(reason(), /app is healthy$/, 'a newer line still does');
});

test('a run that just finished is news, although its line carries the time it started', async () => {
  const { store, hud } = await makeHud();
  const now = Date.now();
  const line = (id: number, ageMs: number, text: string, seenAgoMs?: number): LabEvent => ({
    id,
    ts: now - ageMs,
    ...(seenAgoMs === undefined ? {} : { seenTs: now - seenAgoMs }),
    source: 's',
    level: 'info',
    text,
    target: 'app',
  });
  store.applySnapshot({
    v: 1,
    rev: 1,
    ts: now,
    site: '',
    entities: [{ id: 'app', kind: 'service', label: 'app', status: 'ok', source: 's', metrics: {} }],
    edges: [],
    sources: [],
    events: [line(1, 120_000, 'app: deploy started'), line(2, 60_000, 'app: update available')],
  } as unknown as Snapshot);
  hud.spotlight('app');
  assert.match(reason(), /update available$/);

  store.applyDelta({ rev: 2, events: [line(3, 120_000, 'app: deploy failed', 10_000)] } as never);
  hud.refreshCard();
  assert.match(reason(), /deploy failed$/, 'it failed after the update showed up');

  store.applyDelta({ rev: 3, events: [line(4, 30_000, 'late line')] } as never);
  hud.refreshCard();
  assert.match(reason(), /deploy failed$/, 'a line from before the failure does not replace it');

  store.applyDelta({ rev: 4, events: [line(5, 5_000, 'app is healthy')] } as never);
  hud.refreshCard();
  assert.match(reason(), /app is healthy$/, 'one from after it does');
});

test('a long run that just finished is fresh, and stays up for as long as any other line', async (t) => {
  const { store, hud } = await makeHud();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const MIN = 60_000;
  const failed: LabEvent = {
    id: 1,
    ts: now - 20 * MIN,
    seenTs: now,
    source: 's',
    level: 'crit',
    text: 'app: deploy failed',
    target: 'app',
  };
  store.applySnapshot({
    v: 1,
    rev: 1,
    ts: now,
    site: '',
    entities: [{ id: 'app', kind: 'service', label: 'app', status: 'ok', source: 's', metrics: {} }],
    edges: [],
    sources: [],
    events: [failed],
  } as unknown as Snapshot);
  hud.spotlight('app');
  assert.match(reason(), /deploy failed$/, 'it started 20 minutes ago but failed just now');

  now += 14 * MIN;
  hud.refreshCard();
  assert.match(reason(), /deploy failed$/);
  now += MIN;
  hud.refreshCard();
  assert.equal(reason(), '');
});

/** Real Komodo adapter and server store in front of the card; only Komodo's answers and the clock are made up. */
async function komodoLab(t: TestContext) {
  const clock = { now: 1_800_000_000_000 };
  t.mock.method(Date, 'now', () => clock.now);
  let runs: object[] | undefined = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { type, params } = JSON.parse(init.body as string);
    const kind = params.query?.['target.type'];
    const body = {
      ListStacks: [{ id: 's1', name: 'app', info: { state: 'running', services: [] } }],
      ListServers: [],
      ListProcedures: [{ id: 'p1', name: 'backup' }],
      ListAlerts: { alerts: [] },
      ListUpdates: runs && { updates: runs.filter((r) => (r as { target: { type: string } }).target.type === kind) },
    }[type as string];
    return body ? new Response(JSON.stringify(body)) : new Response('no', { status: 500 });
  });
  const { komodoAdapter } = await import('../../server/src/adapters/komodo.ts');
  const { Store: ServerStore } = await import('../../server/src/store.ts');
  const { store, hud } = await makeHud();
  const server = new ServerStore('lab', ['komodo']);
  const a = komodoAdapter({ url: 'http://komodo.test', apiKey: 'k', apiSecret: 's', hosts: '', intervalMs: 15_000 });
  a.start?.((e) => server.addEvent(e));
  const poll = async (answer: object[] | undefined) => {
    runs = answer;
    server.applyResult('komodo', (await a.poll(new AbortController().signal)).entities);
    server.flush();
  };
  server.applyResult('docker', [{ id: 'komodo', kind: 'service', label: 'komodo', status: 'ok', source: 'docker' }]);
  await poll([]);
  store.applySnapshot(server.snapshot());
  server.subscribe((f) => store.applyDelta(f.delta));
  const card = (id: string) => {
    hud.spotlight(id);
    hud.refreshCard();
    return reason();
  };
  return { clock, server, poll, card };
}

const stackRun = (id: string, operation: string, start_ts: number, status: string) => ({
  id,
  operation,
  start_ts,
  status,
  success: status === 'Complete' ? true : undefined,
  target: { type: 'Stack', id: 's1' },
});
const procRun = (id: string, start_ts: number, status: string) => ({
  ...stackRun(id, 'RunProcedure', start_ts, status),
  target: { type: 'Procedure', id: 'p1' },
});

test('komodo: a run that starts right after another one ended takes over the card', async (t) => {
  const { clock, poll, card } = await komodoLab(t);
  const T = clock.now;
  clock.now = T + 15_000;
  await poll([stackRun('a', 'PullStack', T + 5000, 'InProgress'), procRun('c', T + 5000, 'InProgress')]);
  assert.match(card('komodo:stack/app'), /pull started$/);
  clock.now = T + 30_000;
  const next = [
    stackRun('b', 'DeployStack', T + 25_000, 'InProgress'),
    stackRun('a', 'PullStack', T + 5000, 'Complete'),
    procRun('d', T + 25_000, 'InProgress'),
    procRun('c', T + 5000, 'Complete'),
  ];
  await poll(next);
  assert.match(card('komodo:stack/app'), /deploy started$/);
  assert.match(card('komodo'), /backup: started$/);
});

test('komodo: after a gap, the later of two runs is still the one on the card', async (t) => {
  const { clock, poll, card } = await komodoLab(t);
  const T = clock.now;
  await poll([stackRun('a', 'PullStack', T, 'InProgress')]);
  await poll(undefined);
  clock.now = T + 10 * 60_000;
  await poll([stackRun('b', 'DeployStack', T + 60_000, 'InProgress'), stackRun('a', 'PullStack', T, 'Complete')]);
  assert.match(card('komodo:stack/app'), /deploy started$/);
});

test('komodo: an old deploy first met after a gap does not hide what happened since', async (t) => {
  const { clock, server, poll, card } = await komodoLab(t);
  const T = clock.now;
  await poll(undefined);
  clock.now = T + 12 * 60_000;
  server.addEvent({ source: 'docker', level: 'warn', text: 'app is unhealthy', target: 'komodo:stack/app' });
  clock.now = T + 13 * 60_000;
  await poll([stackRun('a', 'DeployStack', T, 'Complete')]);
  assert.match(card('komodo:stack/app'), /app is unhealthy$/);
});

test('tautulli: an ended stream takes over the card, though Plex listed it for a while after it stopped', async (t) => {
  const T = 1_800_000_000_000;
  let now = T;
  t.mock.method(Date, 'now', () => now);
  let sessions: object[] = [];
  let rows: object[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    const cmd = new URL(url).searchParams.get('cmd');
    const data = cmd === 'get_activity' ? { sessions } : cmd === 'get_history' ? { data: rows } : {};
    return new Response(JSON.stringify({ response: { result: 'success', data } }));
  });
  const { tautulliAdapter } = await import('../../server/src/adapters/tautulli.ts');
  const { Store: ServerStore } = await import('../../server/src/store.ts');
  const { store, hud } = await makeHud();
  const server = new ServerStore('lab', ['tautulli']);
  const a = tautulliAdapter({
    url: 'http://tautulli.test',
    apiKey: 'k',
    showTitles: false,
    container: '',
    host: '',
    intervalMs: 15_000,
  });
  a.start?.((e) => server.addEvent(e));
  const pollAt = async (at: number) => {
    now = at;
    server.applyResult('tautulli', (await a.poll(new AbortController().signal)).entities);
    server.flush();
    hud.spotlight('tautulli:plex');
    hud.refreshCard();
  };
  await pollAt(T);
  store.applySnapshot(server.snapshot());
  server.subscribe((f) => store.applyDelta(f.delta));

  const stopped = T + 20_000;
  sessions = [{ session_key: '1', full_title: 'Film', friendly_name: 'Viewer', state: 'playing' }];
  await pollAt(T + 15_000);
  assert.match(reason(), /stream started/);
  sessions = [{ session_key: '1', full_title: 'Film', friendly_name: 'Viewer', state: 'paused' }];
  await pollAt(T + 30_000); // over already, but Plex still lists it
  assert.match(reason(), /stream paused$/);
  sessions = [];
  rows = [{ row_id: 1, stopped: stopped / 1000, full_title: 'Film', friendly_name: 'Viewer' }];
  await pollAt(T + 45_000);
  assert.match(reason(), /stream ended$/);
  const end = server.snapshot().events.find((e) => e.text === 'stream ended');
  assert.equal(end?.ts, stopped, 'its time stays the logged one, so a seeded copy matches');
});
