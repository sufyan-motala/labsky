// End-to-end idle slow-down: the real main.ts polls a local fake Prometheus, and the fake counts the polls.
// The idle factor is left at its default (10), so with a 500 ms interval idle polls are 5 s apart: a wide enough gap
// that a loaded machine cannot confuse the two paces.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const INTERVAL = 500;
const IDLE = INTERVAL * 10;
const WAIT_MS = 15_000;
const TOKEN = 'fixture-token';

const children: ReturnType<typeof spawn>[] = [];
after(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Answers every query with an empty vector. One poll sends many queries; the first one ever seen marks a poll. */
async function fakePrometheus() {
  const polls: number[] = [];
  let marker: string | undefined;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (b) => (body += b));
    req.on('end', () => {
      marker ??= body;
      if (body === marker) polls.push(performance.now());
      res.setHeader('content-type', 'application/json');
      res.end('{"status":"success","data":{"resultType":"vector","result":[]}}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    polls,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Holds /api/stream open once its first bytes (the snapshot) are in; the returned function hangs up. */
async function view(base: string): Promise<() => void> {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/stream`, { signal: AbortSignal.any([ac.signal, AbortSignal.timeout(30_000)]) });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  await reader.read();
  void (async () => {
    while (!(await reader.read()).done);
  })().catch(() => {}); // aborted
  return () => ac.abort();
}

async function scenario(historyEnv: Record<string, string>, historyOn: boolean): Promise<void> {
  const prom = await fakePrometheus();
  const child = spawn(process.execPath, [MAIN], {
    env: {
      PATH: process.env.PATH,
      PORT: '0',
      LISTEN_HOST: '127.0.0.1',
      LABSKY_DOCKER: '0',
      LABSKY_FLUSH_MS: '50',
      LABSKY_WEB_DIST: '/nonexistent-labsky-dist',
      LABSKY_AGENTS: 'helper', // history records nothing until there is an entity
      LABSKY_EVENT_TOKEN: TOKEN,
      LABSKY_HISTORY_SAMPLE_S: '1',
      PROMETHEUS_URL: prom.url,
      LABSKY_PROMETHEUS_INTERVAL: String(INTERVAL),
      ...historyEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout!.on('data', (b) => (out += b));
  child.stderr!.on('data', (b) => (err += b));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let leave = () => {};
  try {
    const listening = /listening on http:\/\/[^:]+:(\d+)/;
    await until(() => listening.test(out) || child.exitCode !== null, 'main.ts to listen');
    const port = listening.exec(out)?.[1];
    assert.ok(port, `main.ts did not start: ${err}`);
    const base = `http://127.0.0.1:${port}`;
    await until(() => prom.polls.length > 0, 'the first poll');

    // Nobody watches: idle pace, and an event emitted meanwhile still reaches the history.
    const posted = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'unwatched fixture event' }),
    });
    assert.equal(posted.status, 202);
    await sleep(1500);
    if (historyOn) {
      let body = '';
      for (let i = 0; i < 3 && !body.includes('unwatched fixture event'); i++) {
        if (i) await sleep(1000);
        const res = await fetch(`${base}/api/history`);
        assert.equal(res.status, 200, 'history is on');
        body = await res.text();
      }
      assert.match(body, /unwatched fixture event/, 'history recorded an event nobody watched');
    } else {
      const res = await fetch(`${base}/api/history`);
      assert.equal(res.status, 404, 'history is off');
      await res.text();
    }
    const idleFor = performance.now() - prom.polls[0];
    const idlePolls = prom.polls.length;
    assert.ok(idlePolls <= 1 + Math.floor(idleFor / IDLE), `${idlePolls} polls in ${Math.round(idleFor)} ms unwatched`);

    // The first viewer triggers a poll at once, and the pace is normal while it stays.
    const opened = performance.now();
    leave = await view(base);
    await until(() => prom.polls.length > idlePolls, 'the wake-up poll');
    const woke = prom.polls[idlePolls] - opened;
    assert.ok(woke < INTERVAL * 3, `first viewer waited ${Math.round(woke)} ms for a poll`);
    await until(() => prom.polls.length >= idlePolls + 4, 'polls at the normal pace');
    const span = prom.polls[idlePolls + 3] - prom.polls[idlePolls];
    assert.ok(span < IDLE, `3 watched intervals took ${Math.round(span)} ms`);
    assert.ok(span > INTERVAL * 3 * 0.7, `3 watched intervals took only ${Math.round(span)} ms`);

    // A lone viewer reloading over and over: still about one poll per interval.
    const reloadFrom = performance.now();
    const beforeReloads = prom.polls.length;
    let reloads = 0;
    while (performance.now() - reloadFrom < INTERVAL * 4) {
      leave();
      await sleep(60); // long enough for the server to see the old stream go
      leave = await view(base);
      await sleep(20);
      reloads++;
    }
    const reloadPolls = prom.polls.length - beforeReloads;
    const allowed = Math.ceil((performance.now() - reloadFrom) / INTERVAL) + 1;
    assert.ok(reloadPolls <= allowed, `${reloadPolls} polls over ${reloads} reloads, expected at most ${allowed}`);
    assert.ok(reloadPolls >= 1, 'reloading does not starve the source either');

    // Everyone leaves: at most the poll already due at the normal pace, then idle again.
    leave();
    const left = performance.now();
    const beforeLeave = prom.polls.length;
    await sleep(INTERVAL * 4);
    const after = prom.polls.length - beforeLeave;
    const most = 2 + Math.floor((performance.now() - left) / IDLE); // 2: one may be in flight as the viewer goes
    assert.ok(after <= most, `${after} polls after the last viewer left, expected at most ${most}`);
  } finally {
    leave();
    child.kill('SIGTERM');
    await exited;
    prom.close();
  }
  assert.equal(child.exitCode, 0, `main.ts exited cleanly; stderr: ${err}`);
}

// Side by side: each is mostly waiting.
test('idle e2e: main.ts slows down unwatched, wakes for a viewer', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('history on (default)', () => scenario({}, true)),
    t.test('history off', () => scenario({ LABSKY_HISTORY_HOURS: '0' }, false)),
  ]);
});
