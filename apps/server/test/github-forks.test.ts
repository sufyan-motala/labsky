// Workflow runs for a fork's pull request: `head_branch` is the fork's branch, so its `main` is not this repo's `main`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { githubAdapter } from '../src/adapters/github.ts';
import { type GhRepo, type GhRun, mapRepo, repoCandidates } from '../src/adapters/github-map.ts';
import type { NewEvent } from '../src/store.ts';

const REPO: GhRepo = { name: 'widget', full_name: 'example-owner/widget', default_branch: 'main', stargazers_count: 7 };
const FORK = { full_name: 'some-stranger/widget-copy' };
const OWN = { full_name: 'example-owner/widget' };

const run = (id: number, conclusion: string, extra: Partial<GhRun> = {}): GhRun => ({
  id,
  name: 'CI',
  head_branch: 'main',
  status: 'completed',
  conclusion,
  workflow_id: 1,
  updated_at: new Date(Date.UTC(2026, 11, 1, 0, id)).toISOString(),
  ...extra,
});
const data = (runs: GhRun[], repo: Partial<GhRepo> = {}) => ({
  repo: { ...REPO, ...repo },
  runs,
  openPrs: 0,
  pulls: [],
  releases: [],
});
const texts = (runs: GhRun[], repo: Partial<GhRepo> = {}, showPrivate = false) =>
  repoCandidates(data(runs, repo), { showPrivate }).map((c) => c.ev.text);

for (const [what, head_repository] of [
  ['a fork', FORK],
  ['a deleted fork', null],
  ['a fork with the same repo name', { full_name: 'some-stranger/widget' }],
] as const) {
  test(`github forks: ${what} failing on its main leaves a passing repo passing`, () => {
    const own = run(1, 'success', { head_repository: OWN });
    const e = mapRepo(data([run(2, 'failure', { head_repository }), own]));
    assert.deepEqual(e, mapRepo(data([own])));
    assert.equal(e.status, 'ok');
    assert.equal(e.metrics?.failingRuns, 0);
    assert.equal(e.detail, 'CI passing · 0 open PRs');
  });

  test(`github forks: ${what} passing on its main does not hide the repo's own failure`, () => {
    const own = run(1, 'failure', { head_repository: OWN });
    const e = mapRepo(data([run(2, 'success', { head_repository }), own]));
    assert.deepEqual(e, mapRepo(data([own])));
    assert.equal(e.status, 'warn');
    assert.equal(e.metrics?.failingRuns, 1);
    assert.equal(e.detail, '1 failing run · 0 open PRs');
  });

  test(`github forks: with only runs from ${what}, the repo has no CI verdict`, () => {
    for (const conclusion of ['success', 'failure'])
      assert.deepEqual(mapRepo(data([run(1, conclusion, { head_repository })])), mapRepo(data([])));
  });

  test(`github forks: ${what} does not count when the default branch is not known`, () => {
    const e = mapRepo(data([run(1, 'failure', { head_repository })], { default_branch: undefined }));
    assert.equal(e.status, 'ok');
    assert.equal(e.metrics?.failingRuns, 0);
  });

  test(`github forks: the line for ${what} says so, naming neither fork nor branch`, () => {
    for (const head_branch of ['main', 'secret-branch', null])
      assert.deepEqual(
        texts([
          run(2, 'failure', { head_repository, head_branch }),
          run(1, 'success', { head_repository, head_branch }),
        ]),
        ['widget CI: CI failed on a fork', 'widget CI: CI passed on a fork'],
      );
  });

  test(`github forks: a private repo's line says nothing about ${what} unless opted in`, () => {
    const runs = [run(1, 'failure', { head_repository })];
    assert.deepEqual(texts(runs, { private: true }), ['widget CI: workflow failed']);
    assert.deepEqual(texts(runs, { private: true }, true), ['widget CI: CI failed on a fork']);
  });
}

for (const [what, extra] of [
  ['with the same name', { head_repository: OWN }],
  ['with a name differing only in case', { head_repository: { full_name: 'Example-Owner/Widget' } }],
  ['without a head_repository field', {}],
] as const) {
  test(`github forks: a run ${what} is the repo's own`, () => {
    const bad = mapRepo(data([run(2, 'failure', extra), run(1, 'success', extra)]));
    assert.equal(bad.status, 'warn');
    assert.equal(bad.metrics?.failingRuns, 1);
    assert.equal(mapRepo(data([run(1, 'success', extra)])).detail, 'CI passing · 0 open PRs');
    assert.deepEqual(texts([run(1, 'failure', extra), run(2, 'success', { ...extra, head_branch: 'topic' })]), [
      'widget CI: CI failed on main',
      'widget CI: CI passed on topic',
    ]);
    assert.deepEqual(texts([run(1, 'failure', extra)], { private: true }), ['widget CI: workflow failed']);
  });
}

test('github forks: through the adapter, over http', async () => {
  let runs = [
    run(3, 'failure', { head_repository: FORK }),
    run(2, 'failure', { head_repository: null, workflow_id: 2, name: 'Docs' }),
    run(1, 'success', { head_repository: OWN }),
  ];
  const srv = createServer((req, res) => {
    const url = req.url ?? '';
    const body = url.includes('/actions/runs') ? { workflow_runs: runs } : /\/(pulls|releases)\?/.test(url) ? [] : REPO;
    res.setHeader('content-type', 'application/json');
    // the adapter treats lines older than its first answer as history
    res.setHeader('date', 'Tue, 01 Dec 2026 00:00:00 GMT');
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const a = githubAdapter(
    { repos: 'example-owner/widget', token: '', intervalMs: 60_000, showPrivate: false },
    `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
  );
  const got: NewEvent[] = [];
  a.start?.((e) => got.push(e));
  try {
    const [first] = (await a.poll(new AbortController().signal)).entities;
    assert.equal(first.status, 'ok');
    assert.equal(first.metrics?.failingRuns, 0);
    assert.equal(first.detail, 'CI passing · 0 open PRs');
    assert.deepEqual(
      got.map((e) => e.text),
      ['widget CI: CI passed on main', 'widget CI: Docs failed on a fork', 'widget CI: CI failed on a fork'],
    );

    got.length = 0;
    runs = [run(5, 'success', { head_repository: FORK }), run(4, 'failure', { head_repository: OWN }), ...runs];
    const [second] = (await a.poll(new AbortController().signal)).entities;
    assert.equal(second.status, 'warn');
    assert.equal(second.metrics?.failingRuns, 1);
    assert.equal(second.detail, '1 failing run · 0 open PRs');
    assert.deepEqual(
      got.map((e) => e.text),
      ['widget CI: CI failed on main', 'widget CI: CI passed on a fork'],
    );
  } finally {
    a.stop?.();
    srv.closeAllConnections();
    srv.close();
  }
});
