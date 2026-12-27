// GitHub: CI runs, PRs and releases for a list of repos. Public repos work without a token (60 requests/hour per IP);
// a token raises the limit and unlocks private repos. Every request is conditional (ETag / If-None-Match): a 304
// does not count against the rate limit, so an unchanged poll is free. When the limit runs low the adapter stops
// asking until the window resets and keeps showing its last good picture.
import type { Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { NewEvent } from '../store.ts';
import type { Adapter, PollResult } from './types.ts';
import { request, softSignal } from './util.ts';
import {
  type Candidate,
  type GhPull,
  type GhRelease,
  type GhRepo,
  type GhRun,
  type RepoData,
  fromFork,
  latestPerWorkflow,
  mapRepo,
  newGithubEvents,
  parseRepos,
  repoCandidates,
} from './github-map.ts';

const API = 'https://api.github.com';
/** Stop fetching when this few requests remain in the window. */
const LOW_WATER = 5;
/** Runs asked for per request. */
const RUNS_PAGE = 50;
/** How long all repos wait for the extra requests for runs, which only a crowded one needs. */
const EXTRA_MS = 2000;
/** How old an answer may get and still be shown: access may be gone, and "CI passing" untrue. */
const MAX_STALE_MS = 60 * 60_000;

/** A kept entity whose oldest answer is from `at`: past the limit it claims nothing about CI or PRs. */
function aged(e: Entity, at: number): Entity {
  if (Date.now() - at <= MAX_STALE_MS) return e;
  const metrics = { stars: e.metrics?.stars ?? 0 };
  return { ...e, status: 'unknown', metrics, detail: 'CI unknown · PRs unknown' };
}

/** The request failed because of the rate limit (not a real error): the caller backs off. */
class RateLimited extends Error {
  resetAt: number;
  constructor(resetAt: number) {
    super('github: rate limited');
    this.resetAt = resetAt;
  }
}

export function githubAdapter(cfg: Config['github'], apiBase: string = API): Adapter {
  const repos = parseRepos(cfg.repos);
  let emit: ((e: NewEvent) => void) | null = null;
  let seen: Set<string> | undefined;
  /** when GitHub first answered, by its own clock: compared with its timestamps, so the host's clock may be off */
  let since: number | undefined;
  const cache = new Map<string, { etag: string; body: unknown; at: number }>();
  /** endpoints that failed on their last try, so each outage is logged once */
  const failing = new Set<string>();
  let backoffUntil = 0;
  let lastGood: PollResult | undefined;
  /** configured name -> the entity id its last successful fetch produced */
  const idOf = new Map<string, string>();
  /** entity id -> when GitHub gave the oldest answer it is built from */
  const okAt = new Map<string, number>();

  const headers = (etag?: string): Record<string, string> => ({
    accept: 'application/vnd.github+json',
    'user-agent': 'labsky',
    'x-github-api-version': '2022-11-28',
    ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
    ...(etag ? { 'if-none-match': etag } : {}),
  });

  /** Conditional GET. Errors name the status, never the URL's query or the token. */
  async function get<T>(path: string, signal: AbortSignal): Promise<T> {
    const hit = cache.get(path);
    const res = await request(`${apiBase}${path}`, signal, 'github', { headers: headers(hit?.etag) });
    // whole seconds, like the timestamps it is compared with
    const date = Date.parse(res.headers.get('date') ?? '');
    since ??= Number.isFinite(date) ? date : Math.floor(Date.now() / 1000) * 1000;
    const remaining = Number(res.headers.get('x-ratelimit-remaining'));
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
    const resetAt = Number.isFinite(reset) && reset > Date.now() ? reset : Date.now() + 60_000;
    if (res.headers.get('x-ratelimit-remaining') !== null && remaining <= LOW_WATER) backoffUntil = resetAt;
    if (res.status === 304 && hit) {
      await res.body?.cancel();
      hit.at = Date.now();
      return hit.body as T;
    }
    if (res.status === 403 || res.status === 429) {
      const retry = Number(res.headers.get('retry-after'));
      // a missing header reads as 0: without the check every 403 (say, a token without Actions access) would pass for
      // a rate limit, which stops all repos instead of this one request
      const none = res.headers.get('x-ratelimit-remaining') !== null && remaining === 0;
      // a secondary limit may carry no header at all, only a message saying so
      const says = /rate limit/i.test(await res.text().catch(() => ''));
      const limited = none || says || res.status === 429 || res.headers.get('retry-after') !== null;
      if (limited) {
        const until = retry > 0 ? Date.now() + retry * 1000 : resetAt;
        backoffUntil = Math.max(backoffUntil, until);
        throw new RateLimited(backoffUntil);
      }
      throw new Error('github: HTTP 403 (forbidden)');
    }
    if (res.status === 404) {
      await res.body?.cancel();
      throw new Error('github: repo not found (private? set a token)');
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`github: HTTP ${res.status}`);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error(signal.aborted ? 'github: timed out' : 'github: response is not JSON');
    }
    const etag = res.headers.get('etag');
    if (etag) cache.set(path, { etag, body, at: Date.now() });
    else cache.delete(path);
    return body as T;
  }

  /** The last answer for `path`, while it is recent enough to show. */
  function recent<T>(path: string): T | undefined {
    const hit = cache.get(path);
    return hit && Date.now() - hit.at <= MAX_STALE_MS ? (hit.body as T) : undefined;
  }

  /**
   * A best-effort get(): a failing one keeps its last answer for a while; undefined = no usable answer, so the map can
   * say "unknown", not "none". Only a rate limit still throws.
   */
  async function soft<T>(path: string, signal: AbortSignal, poll: AbortSignal): Promise<T | undefined> {
    try {
      const body = await get<T>(path, signal);
      failing.delete(path);
      return body;
    } catch (e) {
      if (e instanceof RateLimited) throw e;
      // once per outage; a poll the poller cut off is reported there (our own deadline is not: log that here)
      if (!poll.aborted && !failing.has(path)) {
        failing.add(path);
        console.warn(`[github] ${path.split('?')[0]} failed: ${(e as Error).message}`);
      }
      return recent<T>(path);
    }
  }

  const runsPathOf = (full: string) => `/repos/${full}/actions/runs?per_page=${RUNS_PAGE}`;

  async function oneRepo(full: string, signal: AbortSignal, poll: AbortSignal): Promise<RepoData & { at: number }> {
    const repo = await get<GhRepo>(`/repos/${full}`, signal);
    // runs/PRs/releases are best effort individually: a repo with Actions disabled still has stars and PRs.
    const runsPath = runsPathOf(full);
    const openPath = `/repos/${full}/pulls?state=open&per_page=100`;
    const [runs, open, pulls, releases] = await Promise.all([
      soft<{ workflow_runs?: GhRun[] }>(runsPath, signal, poll),
      soft<GhPull[]>(openPath, signal, poll),
      soft<GhPull[]>(`/repos/${full}/pulls?state=all&sort=updated&direction=desc&per_page=15`, signal, poll),
      soft<GhRelease[]>(`/repos/${full}/releases?per_page=5`, signal, poll),
    ]);
    // a cached answer makes the entity as old as that answer, so the two ages do not add up
    const used = [`/repos/${full}`, ...(runs ? [runsPath] : []), ...(open ? [openPath] : [])];
    return {
      at: Math.min(...used.map((p) => cache.get(p)?.at ?? Date.now())),
      repo,
      runs: runs && (runs.workflow_runs ?? []),
      openPrs: open?.length,
      pulls: pulls ?? [],
      releases: releases ?? [],
    };
  }

  /**
   * Forks' PR runs can fill the whole page and push the default branch's last run off it: then ask for that branch's
   * runs too. Only then, because it is one more request against the rate limit, and never at the cost of the rest:
   * with the limit low or reached, the repo goes without.
   */
  async function addBranchRuns(d: RepoData & { at: number }, full: string, signal: AbortSignal, poll: AbortSignal) {
    const branch = d.repo.default_branch;
    const crowded = (runs: GhRun[] = []) => runs.length >= RUNS_PAGE && runs.some((r) => fromFork(r, d.repo));
    if (!branch || !crowded(d.runs)) return;
    const path = `${runsPathOf(full)}&branch=${encodeURIComponent(branch)}`;
    let answer: { workflow_runs?: GhRun[] } | undefined;
    try {
      answer = Date.now() < backoffUntil ? recent(path) : await soft(path, signal, poll);
    } catch {
      answer = recent(path); // rate limited: get() has set the back-off
    }
    d.branchRuns = answer?.workflow_runs;
    // CI rests on this answer, and so on its age, only when the first page has no finished run of the branch
    if (answer && !latestPerWorkflow(d.runs ?? [], d.repo).length) {
      d.at = Math.min(d.at, cache.get(path)?.at ?? Date.now());
    }
    // GitHub matches the branch by name only, so forks' own `main` can crowd this page as well
    d.runsCut = !d.branchRuns || crowded(d.branchRuns);
  }

  return {
    id: 'github',
    label: 'GitHub',
    intervalMs: cfg.intervalMs,
    async poll(signal) {
      if (!repos.length) return { entities: [] };
      // while rate limited nothing is asked, so what we have ages too
      const held = (prev: PollResult) => ({ entities: prev.entities.map((e) => aged(e, okAt.get(e.id) ?? 0)) });
      if (Date.now() < backoffUntil && lastGood) return held(lastGood);
      // a hanging request has to fail before the poller cuts the poll off, for old answers to be dropped
      const bounded = softSignal(signal, cfg.intervalMs);
      const results = await Promise.allSettled(repos.map((r) => oneRepo(r, bounded, signal)));
      const limited = results.find((r) => r.status === 'rejected' && r.reason instanceof RateLimited);
      if (limited) {
        // keep what we had; with nothing yet, say so (the poller shows the error and retries)
        if (lastGood) return held(lastGood);
        throw new Error('github: rate limited (set LABSKY_GITHUB_TOKEN for a higher limit)');
      }
      // after every repo has its own answers, so these extra requests cannot use up the limit those need
      const brief = AbortSignal.any([bounded, AbortSignal.timeout(EXTRA_MS)]);
      await Promise.all(
        results.map((r, i) => (r.status === 'fulfilled' ? addBranchRuns(r.value, repos[i], brief, signal) : null)),
      );
      const entities: Entity[] = [];
      const cands: Candidate[] = [];
      const errors: string[] = [];
      results.forEach((r, i) => {
        if (r.status === 'fulfilled') {
          const e = mapRepo(r.value);
          idOf.set(repos[i], e.id);
          okAt.set(e.id, r.value.at);
          entities.push(e);
          cands.push(...repoCandidates(r.value, { showPrivate: cfg.showPrivate }));
        } else {
          errors.push(`${repos[i]}: ${(r.reason as Error).message}`);
        }
      });
      // a repo that failed this time keeps its previous body rather than vanishing, until that is too old to trust
      // (matched by the id that repo last produced: ids use GitHub's canonical full_name, which can differ from the
      // configured spelling in case or after a rename)
      const have = new Set(entities.map((e) => e.id));
      const failed = new Set(repos.filter((_, i) => results[i].status === 'rejected').map((n) => idOf.get(n)));
      const kept: Entity[] = [];
      let expired = false;
      for (const old of lastGood?.entities ?? []) {
        if (have.has(old.id) || !failed.has(old.id)) continue;
        const now = aged(old, okAt.get(old.id) ?? 0);
        expired ||= now.status !== old.status && now.status === 'unknown';
        kept.push(now);
      }
      // With every repo failing, throw so the source shows the error. Except once, when a body has just expired: the
      // store only takes entities from a poll that returns.
      if (!entities.length && !expired) throw new Error(errors[0]);
      const r = newGithubEvents(seen, cands, since);
      seen = r.seen;
      for (const ev of r.events) emit?.(ev);
      lastGood = { entities: [...entities, ...kept] };
      return lastGood;
    },
    start(e) {
      emit = e;
    },
    stop() {
      emit = null;
    },
  };
}
