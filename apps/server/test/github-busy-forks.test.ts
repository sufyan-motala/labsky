// A busy repo: runs for forks' pull requests can fill the whole page of runs, pushing the default branch's last run off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { githubAdapter } from '../src/adapters/github.ts';
import { type GhRun, mapRepo } from '../src/adapters/github-map.ts';
import type { NewEvent } from '../src/store.ts';

const REPO = { id: 1, name: 'widget', full_name: 'example-owner/widget', default_branch: 'main' };
const OWN = { id: 1, full_name: 'example-owner/widget' };
const FORK = { id: 2, full_name: 'some-stranger/widget' };

const run = (
  id: number,
  conclusion: string,
  head_branch: string,
  head_repository: GhRun['head_repository'],
): GhRun => ({
  id,
  name: 'CI',
  head_branch,
  head_repository,
  status: 'completed',
  conclusion,
  workflow_id: 1,
  updated_at: new Date(Date.UTC(2026, 11, 1, 0, id)).toISOString(),
});
const forkRuns = (n: number) => Array.from({ length: n }, (_, i) => run(100 + n - i, 'success', 'topic', FORK));

interface ServerOpts {
  repos?: string[];
  /** requests left in the rate-limit window; every answer costs one */
  left?: number;
  /** status of every answer to a request for one branch's runs */
  branchStatus?: number;
  /** never answers a request for one branch's runs */
  branchHangs?: boolean;
  /** delays each repo's answers by its place in the list, so the first is done long before the last */
  stagger?: boolean;
}

/** Polls once against a server that filters and pages runs as GitHub does. `runs` is newest first. */
async function poll(
  runs: GhRun[],
  { repos = ['widget'], left = 5000, branchStatus = 200, branchHangs, stagger }: ServerOpts = {},
) {
  const asked: string[] = [];
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    const [, , , name, sub] = url.pathname.split('/');
    if (stagger) await new Promise((r) => setTimeout(r, repos.indexOf(name) * 40));
    const reset = String(Math.floor(Date.now() / 1000) + 600);
    res.setHeader('x-ratelimit-reset', reset);
    res.setHeader('x-ratelimit-remaining', String(Math.max(0, left - 1)));
    if (left-- <= 0) return void res.writeHead(403).end('{}');
    let body: unknown = sub ? [] : { ...REPO, name, full_name: `example-owner/${name}` };
    if (url.pathname.endsWith('/actions/runs')) {
      asked.push(url.search);
      const branch = url.searchParams.get('branch');
      if (branch !== null && branchHangs) return;
      if (branch !== null) res.statusCode = branchStatus;
      const all = branch === null ? runs : runs.filter((r) => r.head_branch === branch);
      body = { workflow_runs: all.slice(0, Number(url.searchParams.get('per_page'))) };
    }
    res.setHeader('content-type', 'application/json');
    res.setHeader('date', 'Tue, 01 Dec 2026 00:00:00 GMT');
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const a = githubAdapter(
    { repos: repos.map((r) => `example-owner/${r}`).join(), token: '', intervalMs: 60_000, showPrivate: false },
    `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
  );
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  try {
    const { entities } = await a.poll(new AbortController().signal);
    return { entity: entities[0], entities, asked, events };
  } finally {
    a.stop?.();
    srv.closeAllConnections();
    srv.close();
  }
}

test("github: fork runs filling the page do not hide the default branch's failure", async () => {
  const { entity, events } = await poll([...forkRuns(50), run(1, 'failure', 'main', OWN)]);
  assert.equal(entity.status, 'warn');
  assert.equal(entity.metrics?.failingRuns, 1);
  assert.equal(entity.detail, '1 failing run · 0 open PRs');
  // the terminal still shows the newest runs only
  assert.ok(events.every((e) => e.text === 'widget CI: CI passed on a fork'));
});

test('github: a page that is not full, or has no fork runs, costs no second request for runs', async () => {
  const own = run(1, 'success', 'main', OWN);
  for (const runs of [
    [...forkRuns(48), own],
    Array.from({ length: 60 }, (_, i) => run(60 - i, 'success', 'main', OWN)),
  ]) {
    const { entity, asked } = await poll(runs);
    assert.equal(entity.detail, 'CI passing · 0 open PRs');
    assert.deepEqual(asked, ['?per_page=50']);
  }
});

const HIDDEN = [...forkRuns(50), run(1, 'failure', 'main', OWN)];

for (const [what, left, asks] of [
  ['is not made when the limit is low', 5 + 5, 1],
  ['is made while there is room for it', 5 + 6, 2],
] as const) {
  test(`github: the extra request for runs ${what}, and the repo still shows`, async () => {
    // the four requests per repo leave `left - 5`; low water is 5
    const { entity, asked } = await poll(HIDDEN, { left });
    assert.equal(asked.length, asks);
    assert.equal(entity.metrics?.openPrs, 0);
  });
}

test('github: the extra requests for runs never use up what other repos need', async () => {
  const repos = Array.from({ length: 11 }, (_, i) => `r${i}`);
  // 11 repos x 5 requests out of 60 leaves 5; the first repos are done before the last have asked for anything
  const { entities, asked } = await poll(HIDDEN, { repos, left: 60, stagger: true });
  assert.equal(entities.length, 11);
  assert.ok(entities.every((e) => e.detail === 'CI unknown · 0 open PRs' && e.metrics?.openPrs === 0));
  assert.equal(asked.length, 11);
});

for (const [what, status] of [
  ['fails', 500],
  ['is rate limited', 429],
] as const) {
  test(`github: when the extra request for runs ${what}, CI is unknown, not healthy`, async (ctx) => {
    ctx.mock.method(console, 'warn', () => {});
    const { entity } = await poll(HIDDEN, { branchStatus: status });
    assert.equal(entity.detail, 'CI unknown · 0 open PRs');
    assert.equal(entity.metrics?.failingRuns, undefined);
  });
}

test("github: forks' own main filling the default branch's page too reads as unknown", async () => {
  const forksMain = Array.from({ length: 50 }, (_, i) => run(100 - i, 'success', 'main', FORK));
  const { entity } = await poll([...forksMain, run(1, 'failure', 'main', OWN)]);
  assert.equal(entity.detail, 'CI unknown · 0 open PRs');
  assert.equal(entity.metrics?.failingRuns, undefined);
});

for (const [what, own] of [
  ['in progress', { ...run(200, '', 'main', OWN), status: 'in_progress', conclusion: null }],
  ['cancelled', run(200, 'cancelled', 'main', OWN)],
] as const) {
  test(`github: a run ${what} among forks' own main does not make CI known`, async () => {
    const forksMain = (n: number) => Array.from({ length: n }, (_, i) => run(100 - i, 'success', 'main', FORK));
    const hidden = await poll([own, ...forksMain(49), run(1, 'failure', 'main', OWN)]);
    assert.equal(hidden.entity.detail, 'CI unknown · 0 open PRs');
    assert.equal(hidden.entity.metrics?.failingRuns, undefined);
    // the last finished run is still on the page
    const shown = await poll([own, ...forksMain(48), run(1, 'failure', 'main', OWN)]);
    assert.equal(shown.entity.detail, '1 failing run · 0 open PRs');
  });
}

// one fork run among the default branch's own: the page is full, but the last run is on it
const mixed = (last: string) => [
  run(200, 'success', 'topic', FORK),
  run(199, last, 'main', OWN),
  ...Array.from({ length: 49 }, (_, i) => run(198 - i, 'success', 'main', OWN)),
];

for (const [what, opts] of [
  ['fails', { branchStatus: 500 }],
  ['is rate limited', { branchStatus: 429 }],
  ['is not made', { left: 5 + 5 }],
] as const) {
  test(`github: when the extra request for runs ${what}, a default-branch run on the page still counts`, async (ctx) => {
    ctx.mock.method(console, 'warn', () => {});
    const passing = (await poll(mixed('success'), opts)).entity;
    assert.equal(passing.detail, 'CI passing · 0 open PRs');
    assert.equal(passing.metrics?.failingRuns, 0);
    const failing = (await poll(mixed('failure'), opts)).entity;
    assert.equal(failing.detail, '1 failing run · 0 open PRs');
    assert.equal(failing.metrics?.failingRuns, 1);
  });
}

test('github: without room for extra requests, repos with a default-branch run on the page keep their CI', async () => {
  const repos = Array.from({ length: 11 }, (_, i) => `r${i}`);
  const { entities, asked } = await poll(mixed('success'), { repos, left: 60, stagger: true });
  assert.equal(entities.length, 11);
  assert.ok(entities.every((e) => e.detail === 'CI passing · 0 open PRs' && e.metrics?.failingRuns === 0));
  assert.equal(asked.length, 11);
});

test('github: the newest run counts, whichever list of runs has it', () => {
  const base = { repo: REPO, openPrs: 0, pulls: [], releases: [] };
  const [pass, fail] = [run(1, 'success', 'main', OWN), run(2, 'failure', 'main', OWN)];
  assert.equal(mapRepo({ ...base, runs: [pass], branchRuns: [fail, pass] }).metrics?.failingRuns, 1);
  assert.equal(mapRepo({ ...base, runs: [fail, pass], branchRuns: [pass] }).metrics?.failingRuns, 1);
  // a re-run keeps the id
  const rerun = { ...fail, conclusion: 'success', run_attempt: 2 };
  assert.equal(mapRepo({ ...base, runs: [fail], branchRuns: [rerun] }).metrics?.failingRuns, 0);
});

test('github: a hanging extra request for runs holds the poll up only briefly', async (ctx) => {
  ctx.mock.method(console, 'warn', () => {});
  const t0 = performance.now();
  const { entity } = await poll(mixed('success'), { branchHangs: true });
  assert.ok(performance.now() - t0 < 6000); // the poll's own deadline is 14.5 s
  assert.equal(entity.detail, 'CI passing · 0 open PRs');
});

for (const [what, runs, late] of [
  ['does not age a repo with a default-branch run on the page', mixed('success'), 'CI passing · 0 open PRs'],
  ['ages a repo whose CI rests on it', HIDDEN, 'CI unknown · PRs unknown'],
] as const) {
  test(`github: an old answer to the extra request for runs ${what}`, async (ctx) => {
    ctx.mock.method(console, 'warn', () => {});
    ctx.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 14) });
    let broken = /^$/;
    ctx.mock.method(globalThis, 'fetch', async (input: string) => {
      if (broken.test(input)) return new Response('{}', { status: 500 });
      const { pathname, searchParams } = new URL(input);
      const branch = searchParams.get('branch');
      const page = runs.filter((r) => branch === null || r.head_branch === branch).slice(0, 50);
      const body = pathname.endsWith('/runs') ? { workflow_runs: page } : pathname.endsWith('/widget') ? REPO : [];
      return new Response(JSON.stringify(body), { headers: { etag: '"1"' } });
    });
    const a = githubAdapter({ repos: 'example-owner/widget', token: '', intervalMs: 60_000, showPrivate: false });
    const detail = async () => (await a.poll(new AbortController().signal)).entities[0].detail;
    const first = await detail();
    broken = /branch=/;
    ctx.mock.timers.tick(50 * 60_000);
    assert.equal(await detail(), first);
    broken = /./;
    ctx.mock.timers.tick(15 * 60_000);
    // the poll throws while every repo fails and nothing has just expired; what the store holds then stays as it was
    const then = await detail().catch(() => first);
    assert.equal(then, late);
  });
}
