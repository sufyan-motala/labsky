import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { githubAdapter } from '../src/adapters/github.ts';
import { mapRepo, newGithubEvents, parseRepos, repoCandidates } from '../src/adapters/github-map.ts';
import type { NewEvent } from '../src/store.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/github/${n}`, import.meta.url), 'utf8'));
const data = () => ({
  repo: fx('repo.json'),
  runs: fx('runs.json').workflow_runs,
  openPrs: 1,
  pulls: fx('pulls.json'),
  releases: fx('releases.json'),
});

test('github: parseRepos accepts owner/repo, urls, dedupes, skips junk', () => {
  assert.deepEqual(parseRepos(' a/b, https://github.com/c/d.git ,a/b,nonsense,/x'), ['a/b', 'c/d']);
  assert.deepEqual(parseRepos(''), []);
});

test('github: parseRepos dedupes case-insensitively (GitHub names are), keeping the first spelling', () => {
  assert.deepEqual(parseRepos('Example-Owner/Widget,example-owner/widget,https://github.com/EXAMPLE-OWNER/WIDGET'), [
    'Example-Owner/Widget',
  ]);
});

test('github: repo entity is a weak service with metrics; failing default-branch run warns', () => {
  const e = mapRepo(data());
  assert.equal(e.id, 'github:example-owner/widget');
  assert.equal(e.kind, 'service');
  assert.equal(e.weak, true);
  assert.deepEqual(e.keys, ['app:github-example-owner/widget']);
  assert.equal(e.category, 'infra');
  // CI: latest completed main run failed (feature-branch success and in-progress run are ignored); Docs passed
  assert.deepEqual(e.metrics, { openPrs: 1, failingRuns: 1, stars: 42 });
  assert.equal(e.status, 'warn');
  assert.equal(e.detail, '1 failing run · 1 open PR');
  const ok = mapRepo({ ...data(), runs: [] });
  assert.equal(ok.status, 'ok');
});

test('github: candidate lines for runs, PRs, releases (titles on public repos only)', () => {
  const texts = repoCandidates(data()).map((c) => c.ev.text);
  assert.ok(texts.includes('widget CI: CI passed on feature/a-very-long-bra…'));
  assert.ok(texts.includes('widget CI: CI failed on main'));
  assert.ok(texts.includes('widget PR #12 opened: Add the thing'));
  assert.ok(texts.includes('widget PR #11 merged: Fix the other thing'));
  assert.ok(texts.includes('widget PR #10 closed: Abandoned idea'));
  assert.ok(texts.includes('widget release v1.2.0 published'));
  assert.ok(!texts.some((t) => /in_progress|#101/.test(t)));
  const priv = repoCandidates({ ...data(), repo: { ...fx('repo.json'), private: true } }).map((c) => c.ev.text);
  assert.ok(priv.includes('widget PR #12 opened'));
  assert.ok(priv.includes('widget CI: workflow failed'));
  assert.ok(priv.includes('widget release published'));
  assert.ok(!priv.some((t) => /main|feature|v1\.2\.0|Add the thing/.test(t)));
  const opt = repoCandidates({ ...data(), repo: { ...fx('repo.json'), private: true } }, { showPrivate: true }).map(
    (c) => c.ev.text,
  );
  assert.ok(opt.includes('widget CI: CI failed on main'));
  assert.ok(opt.includes('widget release v1.2.0 published'));
  assert.ok(opt.includes('widget PR #12 opened: Add the thing'));
});

test('github: same-named repos of different owners get distinct stitching keys', () => {
  const a = mapRepo(data());
  const b = mapRepo({ ...data(), repo: { ...fx('repo.json'), full_name: 'other-owner/widget' } });
  assert.notDeepEqual(a.keys, b.keys);
});

test('github: first poll seeds 3 newest with real ts; later polls only new ones', () => {
  const c = repoCandidates(data());
  const a = newGithubEvents(undefined, c);
  assert.equal(a.events.length, 3);
  assert.equal(a.events[2].ts, Date.parse('2026-12-13T20:00:00Z'));
  assert.deepEqual(newGithubEvents(a.seen, c).events, []);
  const d = data();
  d.runs = [
    {
      id: 200,
      name: 'CI',
      head_branch: 'main',
      status: 'completed',
      conclusion: 'success',
      workflow_id: 1,
      updated_at: '2026-12-13T22:00:00Z',
    },
    ...d.runs,
  ];
  const b = newGithubEvents(a.seen, repoCandidates(d));
  assert.deepEqual(
    b.events.map((e) => e.text),
    ['widget CI: CI passed on main'],
  );
});

function stubFetch(handler: (url: string, headers: Headers) => Response) {
  const real = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    urls.push(url);
    return handler(url, new Headers(init.headers));
  }) as typeof fetch;
  return { urls, restore: () => (globalThis.fetch = real) };
}

const json = (body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      etag: '"v1"',
      'x-ratelimit-remaining': '50',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600),
      ...extra,
    },
  });
const route = (url: string) =>
  url.includes('/actions/runs')
    ? fx('runs.json')
    : url.includes('state=open')
      ? [fx('pulls.json')[0]]
      : url.includes('/pulls')
        ? fx('pulls.json')
        : url.includes('/releases')
          ? fx('releases.json')
          : fx('repo.json');

test('github: ETag revalidation (304 serves the cache), token sent only as bearer, lines not repeated', async () => {
  const s = stubFetch((url, h) =>
    h.get('if-none-match')
      ? new Response(null, { status: 304, headers: { 'x-ratelimit-remaining': '50' } })
      : json(route(url)),
  );
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: 'tok', intervalMs: 1, showPrivate: false });
    const got: NewEvent[] = [];
    a.start?.((e) => got.push(e));
    const r1 = await a.poll(new AbortController().signal);
    const r2 = await a.poll(new AbortController().signal);
    assert.deepEqual(r2.entities, r1.entities);
    assert.equal(r1.entities[0].metrics?.openPrs, 1);
    assert.equal(got.length, 3);
    assert.equal(s.urls.length, 10);
  } finally {
    s.restore();
  }
});

test('github: rate limit keeps last good, backs off without fetching, never throws', async () => {
  let limited = false;
  const s = stubFetch((url) =>
    limited
      ? new Response('{}', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) },
        })
      : json(route(url)),
  );
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: '', intervalMs: 1, showPrivate: false });
    const r1 = await a.poll(new AbortController().signal);
    limited = true;
    // the cached etags are sent -> a 403 limit response while revalidating
    const r2 = await a.poll(new AbortController().signal);
    assert.deepEqual(r2, r1);
    const n = s.urls.length;
    const r3 = await a.poll(new AbortController().signal);
    assert.deepEqual(r3, r1);
    assert.equal(s.urls.length, n, 'no requests while backing off');
  } finally {
    s.restore();
  }
});

test('github: low remaining triggers back off after a successful poll; no-token error never leaks', async () => {
  const s = stubFetch((url) => json(route(url), { 'x-ratelimit-remaining': '2' }));
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: 'sekrit', intervalMs: 1, showPrivate: false });
    await a.poll(new AbortController().signal);
    const n = s.urls.length;
    await a.poll(new AbortController().signal);
    assert.equal(s.urls.length, n);
  } finally {
    s.restore();
  }
  const s2 = stubFetch(() => new Response('{}', { status: 404 }));
  try {
    const a = githubAdapter({ repos: 'example-owner/gone', token: 'sekrit', intervalMs: 1, showPrivate: false });
    await assert.rejects(
      a.poll(new AbortController().signal),
      (e: Error) => /not found/.test(e.message) && !/sekrit/.test(e.message),
    );
  } finally {
    s2.restore();
  }
});

test('github: rate limited with nothing cached throws a clear error', async () => {
  const s = stubFetch(() => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: '', intervalMs: 1, showPrivate: false });
    await assert.rejects(a.poll(new AbortController().signal), /rate limited/);
  } finally {
    s.restore();
  }
});

for (const [what, forbidden, ids] of [
  ['an endpoint', '/widget/actions/runs', ['github:example-owner/other', 'github:example-owner/widget']],
  ['a repo', '/repos/example-owner/widget', ['github:example-owner/other']],
] as const) {
  test(`github: a 403 on ${what} that is not a rate limit leaves the rest alone`, async () => {
    const other = { ...fx('repo.json'), id: 2, name: 'other', full_name: 'example-owner/other' };
    const s = stubFetch((url) =>
      url.includes(forbidden)
        ? new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '4000' } })
        : json(url.endsWith('/repos/example-owner/other') ? other : route(url)),
    );
    try {
      const a = githubAdapter({
        repos: 'example-owner/widget,example-owner/other',
        token: 'tok',
        intervalMs: 1,
        showPrivate: false,
      });
      const poll = () => a.poll(new AbortController().signal);
      assert.deepEqual((await poll()).entities.map((e) => e.id).sort(), ids);
      const n = s.urls.length;
      await poll();
      assert.ok(s.urls.length > n, 'no back-off');
    } finally {
      s.restore();
    }
  });
}

test('github: an endpoint that never answers reads as unknown, and is logged once per outage', async (ctx) => {
  const warn = ctx.mock.method(console, 'warn', () => {});
  let fail = true;
  const s = stubFetch((url) =>
    fail && /actions\/runs|state=open/.test(url)
      ? new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '4000' } })
      : json(route(url)),
  );
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: 'sekrit', intervalMs: 1, showPrivate: false });
    const poll = async () => (await a.poll(new AbortController().signal)).entities[0];
    let e = await poll();
    assert.equal(e.detail, 'CI unknown · PRs unknown');
    assert.deepEqual(Object.keys(e.metrics ?? {}), ['stars']);
    await poll();
    const lines = warn.mock.calls.map((c) => String(c.arguments[0]));
    assert.equal(lines.length, 2, 'one line per endpoint, not per poll');
    assert.match(lines.join(), /widget\/actions\/runs failed: .*403/);
    assert.doesNotMatch(lines.join(), /sekrit/);
    fail = false;
    e = await poll();
    assert.equal(e.metrics?.openPrs, 1);
    assert.equal(typeof e.metrics?.failingRuns, 'number');
    fail = true;
    await poll();
    assert.equal(warn.mock.callCount(), 4, 'a new outage is logged again');
  } finally {
    s.restore();
  }
});

test('github: a failing-CI warning survives a failed runs request', async (ctx) => {
  ctx.mock.method(console, 'warn', () => {});
  let fail = false;
  const s = stubFetch((url) =>
    fail && url.includes('/actions/runs') ? new Response('{}', { status: 502 }) : json(route(url)),
  );
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: '', intervalMs: 1, showPrivate: false });
    const first = await a.poll(new AbortController().signal);
    assert.equal(first.entities[0].status, 'warn');
    fail = true;
    assert.deepEqual(await a.poll(new AbortController().signal), first);
  } finally {
    s.restore();
  }
});

for (const [what, body, extra] of [
  ['Retry-After', '{}', { 'retry-after': '60' }],
  ['only a message', '{"message":"You have exceeded a secondary rate limit."}', {}],
] as const) {
  test(`github: a secondary limit (403 with ${what}) keeps last good and backs off`, async () => {
    let limited = false;
    const s = stubFetch((url) =>
      limited && url.includes('/actions/runs')
        ? new Response(body, { status: 403, headers: { 'x-ratelimit-remaining': '4000', ...extra } })
        : json(route(url)),
    );
    try {
      const a = githubAdapter({ repos: 'example-owner/widget', token: 'tok', intervalMs: 1, showPrivate: false });
      const first = await a.poll(new AbortController().signal);
      limited = true;
      assert.deepEqual(await a.poll(new AbortController().signal), first);
      const n = s.urls.length;
      await a.poll(new AbortController().signal);
      assert.equal(s.urls.length, n, 'no requests while backing off');
    } finally {
      s.restore();
    }
  });
}

test('github: a repo configured in other casing keeps its last body when one poll fails', async () => {
  // The entity id comes from the API's canonical full_name; the config may spell it differently (or name a renamed
  // repo). A failing poll must still keep that repo's previous body rather than drop it.
  let failWidget = false;
  const other = { ...fx('repo.json'), id: 2, name: 'other', full_name: 'example-owner/other' };
  const s = stubFetch((url) =>
    url.includes('/other')
      ? json(url.endsWith('/repos/example-owner/other') ? other : route(url))
      : failWidget
        ? new Response('{}', { status: 500 })
        : json(route(url)),
  );
  try {
    const a = githubAdapter({
      repos: 'Example-Owner/Widget,example-owner/other',
      token: '',
      intervalMs: 1,
      showPrivate: false,
    });
    const r1 = await a.poll(new AbortController().signal);
    const ids1 = r1.entities.map((e) => e.id).sort();
    assert.deepEqual(ids1, ['github:example-owner/other', 'github:example-owner/widget']);
    failWidget = true;
    const r2 = await a.poll(new AbortController().signal);
    assert.deepEqual(r2.entities.map((e) => e.id).sort(), ids1);
  } finally {
    s.restore();
  }
});

for (const [what, broken] of [
  ['an endpoint', '/actions/runs'],
  ['a whole repo', '/repos/example-owner/widget'],
] as const) {
  test(`github: ${what} that fails once does not repeat its history when it recovers`, async () => {
    let fail = false;
    const other = { ...fx('repo.json'), id: 2, name: 'other', full_name: 'example-owner/other' };
    const s = stubFetch((url) =>
      fail && url.includes(broken)
        ? new Response('{}', { status: 500 })
        : json(url.endsWith('/repos/example-owner/other') ? other : route(url)),
    );
    try {
      const a = githubAdapter({
        repos: 'example-owner/widget,example-owner/other',
        token: '',
        intervalMs: 1,
        showPrivate: false,
      });
      const lines: NewEvent[] = [];
      a.start?.((e) => lines.push(e));
      const poll = () => a.poll(new AbortController().signal);
      await poll();
      lines.length = 0; // the first poll's seed
      fail = true;
      await poll();
      fail = false;
      await poll();
      assert.deepEqual(
        lines.map((e) => e.text),
        [],
      );
    } finally {
      s.restore();
    }
  });
}

for (const [what, broken] of [
  ['an endpoint', '/repos/example-owner/widget/actions/runs'],
  ['a whole repo', '/repos/example-owner/widget'],
] as const) {
  test(`github: ${what} that fails on the first poll recovers with its news, not its history`, async () => {
    let fail = true;
    let runs = fx('runs.json').workflow_runs;
    const other = { ...fx('repo.json'), id: 2, name: 'other', full_name: 'example-owner/other' };
    const s = stubFetch((url) => {
      if (fail && url.includes(broken)) return new Response('{}', { status: 500 });
      if (url.includes('/widget/actions/runs')) return json({ workflow_runs: runs });
      return json(url.endsWith('/repos/example-owner/other') ? other : route(url));
    });
    try {
      const a = githubAdapter({
        repos: 'example-owner/widget,example-owner/other',
        token: '',
        intervalMs: 1,
        showPrivate: false,
      });
      const lines: NewEvent[] = [];
      a.start?.((e) => lines.push(e));
      const poll = () => a.poll(new AbortController().signal);
      await poll();
      assert.equal(lines.length, 3);
      lines.length = 0; // the first poll's seed
      // finished while it was still failing: this one is news
      const updated_at = new Date(Date.now() + 1000).toISOString();
      runs = [
        { ...runs[0], id: 900, name: 'Nightly', status: 'completed', conclusion: 'success', updated_at },
        ...runs,
      ];
      fail = false;
      await poll();
      assert.equal(lines.length, 1);
      assert.match(lines[0].text, /^widget CI: Nightly passed/);
    } finally {
      s.restore();
    }
  });
}

test("github: what counts as history goes by GitHub's clock, from its first answer", async () => {
  // The host runs 10 min fast. Every repo fails at first; one recovers on the second poll, the other on the third.
  const t0 = Math.floor(Date.now() / 1000) * 1000 - 600_000;
  const at = (s: number) => new Date(t0 + s * 1000).toISOString();
  const run = (id: number, name: string, updated_at: string) => ({
    ...fx('runs.json').workflow_runs[0],
    id,
    name,
    status: 'completed',
    conclusion: 'success',
    updated_at,
  });
  let now = 0;
  const down = new Set(['widget', 'other']);
  const s = stubFetch((url) => {
    const name = url.includes('/other') ? 'other' : 'widget';
    const date = new Date(t0 + now * 1000).toUTCString();
    if (down.has(name)) return new Response('{}', { status: 500, headers: { date } });
    if (url.includes('/actions/runs'))
      return json(
        { workflow_runs: name === 'widget' ? [run(1, 'Before', at(-1)), run(2, 'Outage', at(0))] : [] },
        { date },
      );
    if (url.includes('/pulls') || url.includes('/releases')) return json([], { date });
    return json({ ...fx('repo.json'), name, full_name: `example-owner/${name}` }, { date });
  });
  try {
    const a = githubAdapter({
      repos: 'example-owner/widget,example-owner/other',
      token: '',
      intervalMs: 1,
      showPrivate: false,
    });
    const lines: NewEvent[] = [];
    a.start?.((e) => lines.push(e));
    const poll = () => a.poll(new AbortController().signal);
    await assert.rejects(poll());
    now = 120;
    down.delete('other');
    await poll();
    now = 240;
    down.delete('widget');
    await poll();
    assert.deepEqual(
      lines.map((e) => e.text.split(' passed')[0]),
      ['widget CI: Outage'],
    );
  } finally {
    s.restore();
  }
});

test('github: remembered keys are bounded, dropping the ones not listed for longest', () => {
  const cand = (n: number) => ({ key: `r:${n}`, ev: { source: 'github', text: `${n}`, ts: n } as NewEvent });
  const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => cand(from + i));
  let { seen } = newGithubEvents(undefined, range(0, 100));
  for (let from = 100; from < 12_000; from += 100) seen = newGithubEvents(seen, [cand(0), ...range(from, 100)]).seen;
  assert.equal(seen.size, 5000);
  assert.ok(seen.has('r:0') && seen.has('r:11999') && !seen.has('r:1'));
  // more than the bound in one poll: none of them may be forgotten, or they would repeat
  const many = range(20_000, 6000);
  const big = newGithubEvents(seen, many);
  assert.deepEqual(newGithubEvents(big.seen, many).events, []);
});

test('github: a re-run (same run id) and a second close of a PR are news, not repeats', () => {
  const run = { ...fx('runs.json').workflow_runs[0], id: 900, name: 'CI', head_branch: 'main', status: 'completed' };
  const pr = { number: 77, title: 'Flaky', state: 'closed', created_at: '2026-12-13T10:00:00Z', merged_at: null };
  const at = (runs: object[], pulls: object[]) =>
    repoCandidates({ ...data(), runs, pulls, releases: [] } as Parameters<typeof repoCandidates>[0]);
  const failed = { ...run, run_attempt: 1, conclusion: 'failure', updated_at: '2026-12-13T12:00:00Z' };
  const passed = { ...run, run_attempt: 2, conclusion: 'success', updated_at: '2026-12-13T13:00:00Z' };
  const first = at([failed], [{ ...pr, closed_at: '2026-12-13T12:30:00Z' }]);
  const again = at([passed], [{ ...pr, closed_at: '2026-12-13T13:30:00Z' }]);
  const a = newGithubEvents(undefined, first);
  const b = newGithubEvents(a.seen, again);
  assert.deepEqual(
    b.events.map((e) => e.text),
    ['widget CI: CI passed on main', 'widget PR #77 closed: Flaky'],
  );
  assert.deepEqual(newGithubEvents(b.seen, again).events, []);
});

for (const [what, broken, expired] of [
  ['the runs request', /actions\/runs/, 'CI unknown · 1 open PR'],
  ['the PR requests', /\/pulls/, '1 failing run · PRs unknown'],
  ['a whole repo', /example-owner\/widget/, 'CI unknown · PRs unknown'],
] as const) {
  test(`github: the last answer for ${what} is shown for an hour of failures, then reads as unknown`, async (ctx) => {
    ctx.mock.method(console, 'warn', () => {});
    ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T00:00:00Z') });
    let fail = false;
    const other = { ...fx('repo.json'), id: 2, name: 'other', full_name: 'example-owner/other' };
    const s = stubFetch((url, h) => {
      if (fail && broken.test(url)) return new Response('{}', { status: 404 });
      if (h.get('if-none-match')) return new Response(null, { status: 304 });
      return json(url.includes('/other') ? (url.endsWith('/other') ? other : route(url)) : route(url));
    });
    try {
      const a = githubAdapter({
        repos: 'example-owner/widget,example-owner/other',
        token: 'tok',
        intervalMs: 1,
        showPrivate: false,
      });
      const poll = async () =>
        (await a.poll(new AbortController().signal)).entities.find((e) => e.id === 'github:example-owner/widget');
      const first = await poll();
      // a 304 is an answer too: the hour counts from the latest one
      ctx.mock.timers.tick(45 * 60_000);
      await poll();
      fail = true;
      ctx.mock.timers.tick(59 * 60_000);
      assert.deepEqual(await poll(), first);
      ctx.mock.timers.tick(2 * 60_000);
      const old = await poll();
      assert.equal(old?.detail, expired);
      if (what === 'a whole repo') {
        assert.equal(old?.status, 'unknown');
        assert.deepEqual(old?.metrics, { stars: 42 });
      }
      fail = false;
      assert.deepEqual(await poll(), first);
    } finally {
      s.restore();
    }
  });
}

test('github: with every repo failing, an old body turns unknown once, then the source shows the error', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T00:00:00Z') });
  let fail = false;
  const s = stubFetch((url) => (fail ? new Response('{}', { status: 404 }) : json(route(url))));
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: 'tok', intervalMs: 1, showPrivate: false });
    const poll = () => a.poll(new AbortController().signal);
    await poll();
    fail = true;
    await assert.rejects(poll(), /not found/);
    ctx.mock.timers.tick(61 * 60_000);
    assert.equal((await poll()).entities[0].detail, 'CI unknown · PRs unknown');
    await assert.rejects(poll(), /not found/);
  } finally {
    s.restore();
  }
});

test('github: rate limited for over an hour, the kept body reads as unknown', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T00:00:00Z') });
  let limited = false;
  const s = stubFetch((url) =>
    limited ? new Response('{}', { status: 429, headers: { 'retry-after': '7200' } }) : json(route(url)),
  );
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: 'tok', intervalMs: 1, showPrivate: false });
    const poll = async () => (await a.poll(new AbortController().signal)).entities[0].detail;
    const first = await poll();
    limited = true;
    assert.equal(await poll(), first); // the limited answer
    assert.equal(await poll(), first); // backing off
    ctx.mock.timers.tick(61 * 60_000);
    assert.equal(await poll(), 'CI unknown · PRs unknown');
  } finally {
    s.restore();
  }
});

test('github: a cached part does not get a second hour when the whole repo then fails', async (ctx) => {
  ctx.mock.method(console, 'warn', () => {});
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T00:00:00Z') });
  let broken = /^$/;
  const s = stubFetch((url) => (broken.test(url) ? new Response('{}', { status: 404 }) : json(route(url))));
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: 'tok', intervalMs: 1, showPrivate: false });
    const poll = async () => (await a.poll(new AbortController().signal)).entities[0].detail;
    await poll();
    broken = /actions\/runs/;
    ctx.mock.timers.tick(59 * 60_000);
    await poll();
    broken = /./;
    ctx.mock.timers.tick(2 * 60_000);
    assert.equal(await poll(), 'CI unknown · PRs unknown');
  } finally {
    s.restore();
  }
});

test('github: hanging requests end before the poller cuts the poll off, so old answers still expire', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T00:00:00Z') });
  const warn = ctx.mock.method(console, 'warn', () => {});
  let hang = false;
  let only = /./;
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, init: RequestInit) =>
    hang && only.test(url)
      ? new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
      : Promise.resolve(json(route(url)))) as typeof fetch;
  try {
    const a = githubAdapter({ repos: 'example-owner/widget', token: 'tok', intervalMs: 2000, showPrivate: false });
    // the poller's own signal stays quiet: it would only fire at 2s here
    const poll = async () => (await a.poll(new AbortController().signal)).entities[0].detail;
    await poll();
    hang = true;
    ctx.mock.timers.tick(61 * 60_000);
    // AbortSignal.timeout does not keep the process alive by itself
    const alive = setInterval(() => {}, 100);
    try {
      assert.equal(await poll(), 'CI unknown · PRs unknown');
      // a hanging sub-request succeeds as a poll, so the log is the only sign of it
      only = /actions\/runs/;
      assert.equal(await poll(), 'CI unknown · 1 open PR');
      assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /actions\/runs failed/);
    } finally {
      clearInterval(alive);
    }
  } finally {
    globalThis.fetch = real;
  }
});

test("github: a fork's PR from its own main is not this repo's main", () => {
  const run = (id: number, conclusion: string, head: { full_name: string } | null) => ({
    id,
    name: 'CI',
    workflow_id: 1,
    head_branch: 'main',
    status: 'completed',
    conclusion,
    updated_at: `2026-12-13T20:00:0${id}Z`,
    head_repository: head,
  });
  const own = { full_name: 'Example-Owner/Widget' }; // names are case-insensitive
  for (const fork of [{ full_name: 'someone/widget' }, null]) {
    // null: the fork was deleted
    const green = { ...data(), runs: [run(2, 'failure', fork), run(1, 'success', own)] };
    assert.equal(mapRepo(green).status, 'ok');
    assert.equal(mapRepo(green).detail, 'CI passing · 1 open PR');
    const broken = { ...data(), runs: [run(2, 'success', fork), run(1, 'failure', own)] };
    assert.equal(mapRepo(broken).status, 'warn');
    assert.deepEqual(
      repoCandidates(broken)
        .filter((c) => c.key.includes(':run:'))
        .map((c) => c.ev.text),
      ['widget CI: CI passed on a fork', 'widget CI: CI failed on main'],
    );
    assert.equal(mapRepo({ ...data(), runs: [run(2, 'failure', fork)] }).metrics?.failingRuns, 0);
  }
  // runs kept from before a rename have the old name, but the same id
  const renamed = { ...run(1, 'failure', own), head_repository: { id: 7, full_name: 'example-owner/old-name' } };
  assert.equal(mapRepo({ ...data(), repo: { ...data().repo, id: 7 }, runs: [renamed] }).status, 'warn');
  assert.equal(mapRepo({ ...data(), repo: { ...data().repo, id: 8 }, runs: [renamed] }).status, 'ok');
});
