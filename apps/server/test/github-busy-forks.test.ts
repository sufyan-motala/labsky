// A busy repo: runs for forks' pull requests can fill the whole page of runs, pushing the default branch's last run off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { githubAdapter } from '../src/adapters/github.ts';
import type { GhRun } from '../src/adapters/github-map.ts';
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

/** Polls once against a server that filters and pages runs as GitHub does. `runs` is newest first. */
async function poll(runs: GhRun[]) {
  const asked: string[] = [];
  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    let body: unknown = url.pathname.endsWith('/widget') ? REPO : [];
    if (url.pathname.endsWith('/actions/runs')) {
      asked.push(url.search);
      const branch = url.searchParams.get('branch');
      const all = branch === null ? runs : runs.filter((r) => r.head_branch === branch);
      body = { workflow_runs: all.slice(0, Number(url.searchParams.get('per_page'))) };
    }
    res.setHeader('content-type', 'application/json');
    res.setHeader('date', 'Tue, 01 Dec 2026 00:00:00 GMT');
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const a = githubAdapter(
    { repos: 'example-owner/widget', token: '', intervalMs: 60_000, showPrivate: false },
    `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
  );
  const events: NewEvent[] = [];
  a.start?.((e) => events.push(e));
  try {
    const [entity] = (await a.poll(new AbortController().signal)).entities;
    return { entity, asked, events };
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
