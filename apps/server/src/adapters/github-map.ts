// Pure mapping for the GitHub adapter: REST responses -> one entity per repo + terminal lines.
import type { Entity } from '@labsky/model';
import type { NewEvent } from '../store.ts';

export interface GhRepo {
  id?: number;
  name: string;
  full_name: string;
  private?: boolean;
  default_branch?: string;
  stargazers_count?: number;
}
export interface GhRun {
  id: number;
  /** 1 for the first run; a re-run keeps the id and counts up */
  run_attempt?: number;
  name?: string | null;
  head_branch?: string | null;
  /** where that branch lives: another repo for a fork's PR, null when the fork is gone */
  head_repository?: { id?: number; full_name?: string } | null;
  status?: string | null;
  conclusion?: string | null;
  workflow_id?: number;
  updated_at?: string;
  run_started_at?: string;
}
export interface GhPull {
  number: number;
  title?: string;
  state?: string;
  created_at?: string;
  closed_at?: string | null;
  merged_at?: string | null;
}
export interface GhRelease {
  id: number;
  tag_name?: string;
  name?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
}

export interface RepoData {
  repo: GhRepo;
  /** undefined: GitHub never answered (no Actions access, say), which is not the same as none */
  runs?: GhRun[];
  /** older runs of the default branch, when `runs` may have lost its last one; they count for status, not for lines */
  branchRuns?: GhRun[];
  /** `branchRuns` was needed but is missing or crowded too: CI is unknown unless either has a finished run of the branch */
  runsCut?: boolean;
  openPrs?: number;
  pulls: GhPull[];
  releases: GhRelease[];
}

/** `owner/repo,owner/repo` -> unique (case-insensitively) valid names. Anything that is not `owner/repo` is skipped, not an error. */
export function parseRepos(list: string): string[] {
  const out: string[] = [];
  for (const raw of list.split(',')) {
    const r = raw
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/, '')
      .replace(/\/+$/, '');
    // GitHub names are case-insensitive: two spellings would fetch one repo twice and emit the same entity id twice
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r) && !out.some((o) => o.toLowerCase() === r.toLowerCase()))
      out.push(r);
  }
  return out;
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const DONE_BAD = new Set(['cancelled', 'skipped', 'neutral', 'stale', 'action_required']);

/** The run is for a fork's PR. Its `head_branch` is the fork's own, often also called `main`. */
export function fromFork(r: GhRun, repo: GhRepo): boolean {
  const head = r.head_repository;
  if (head === null) return true;
  // by id where both have one: after a rename, runs kept from before it still carry the old name
  if (head?.id !== undefined && repo.id !== undefined) return head.id !== repo.id;
  return (head?.full_name ?? repo.full_name).toLowerCase() !== repo.full_name.toLowerCase();
}

/** Latest completed run per workflow on the repo's own default branch. */
export function latestPerWorkflow(runs: GhRun[], repo: GhRepo): GhRun[] {
  const branch = repo.default_branch;
  const seen = new Set<number | string>();
  const out: GhRun[] = [];
  for (const r of runs) {
    if (r.status !== 'completed' || !r.conclusion || DONE_BAD.has(r.conclusion)) continue;
    if ((branch && r.head_branch !== branch) || fromFork(r, repo)) continue;
    const k = r.workflow_id ?? r.name ?? r.id;
    if (seen.has(k)) continue; // runs are newest first
    seen.add(k);
    out.push(r);
  }
  return out;
}

/** Private repos' branch names, tag names and workflow names stay off the wall unless the operator opts in. */
export interface MapOpts {
  showPrivate?: boolean;
}

export const repoId = (full: string) => `github:${full}`;

export function mapRepo(d: RepoData): Entity {
  // either list may be an older, kept answer, so neither can simply go first
  const runs = [...(d.runs ?? []), ...(d.branchRuns ?? [])];
  runs.sort((a, b) => b.id - a.id || (b.run_attempt ?? 1) - (a.run_attempt ?? 1));
  const latest = latestPerWorkflow(runs, d.repo);
  const failing = latest.filter((r) => FAILED.has(r.conclusion ?? '')).length;
  const known = d.runs && (!d.runsCut || latest.length > 0);
  const parts: string[] = [];
  if (failing) parts.push(`${failing} failing run${failing === 1 ? '' : 's'}`);
  else if (!known) parts.push('CI unknown');
  else if (latest.length) parts.push('CI passing');
  parts.push(d.openPrs === undefined ? 'PRs unknown' : `${d.openPrs} open PR${d.openPrs === 1 ? '' : 's'}`);
  return {
    id: repoId(d.repo.full_name),
    kind: 'service',
    label: d.repo.name,
    status: failing ? 'warn' : 'ok',
    source: 'github',
    // owner/repo, not just repo: same-named repos of different owners must not merge
    keys: [`app:github-${d.repo.full_name.toLowerCase()}`],
    weak: true,
    category: 'infra',
    // left out when unknown: 0 would read as healthy
    metrics: {
      ...(d.openPrs !== undefined && { openPrs: d.openPrs }),
      ...((known || failing > 0) && { failingRuns: failing }),
      stars: d.repo.stargazers_count ?? 0,
    },
    detail: parts.join(' · '),
  };
}

const ms = (s?: string | null) => (s ? Date.parse(s) : NaN);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Candidate lines for one repo, each with a stable dedupe key and its real timestamp. */
export interface Candidate {
  key: string;
  ev: NewEvent;
}

export function repoCandidates(d: RepoData, opts: MapOpts = {}): Candidate[] {
  const hide = !!d.repo.private && !opts.showPrivate;
  const id = repoId(d.repo.full_name);
  const name = d.repo.name;
  const out: Candidate[] = [];
  const add = (key: string, ts: number, level: 'info' | 'warn', text: string) => {
    if (Number.isFinite(ts))
      out.push({ key: `${d.repo.full_name}:${key}`, ev: { source: 'github', level, text, target: id, ts } });
  };
  for (const r of d.runs ?? []) {
    if (r.status !== 'completed' || !r.conclusion || DONE_BAD.has(r.conclusion)) continue;
    const ok = r.conclusion === 'success';
    const wf = hide ? 'workflow' : (r.name ?? 'workflow');
    const on = hide ? '' : fromFork(r, d.repo) ? ' on a fork' : ` on ${clip(r.head_branch ?? '?', 24)}`;
    add(
      `run:${r.id}:${r.run_attempt ?? 1}`,
      ms(r.updated_at),
      ok ? 'info' : 'warn',
      `${name} CI: ${wf} ${ok ? 'passed' : 'failed'}${on}`,
    );
  }
  // PR titles only for public repos (or with the opt-in): a private repo's titles can say more than a wall screen should
  const title = (p: GhPull) => (hide || !p.title ? '' : `: ${clip(p.title, 60)}`);
  for (const p of d.pulls) {
    if (p.merged_at) add(`pr:${p.number}:merged`, ms(p.merged_at), 'info', `${name} PR #${p.number} merged${title(p)}`);
    else if (p.state === 'closed')
      add(`pr:${p.number}:closed:${p.closed_at}`, ms(p.closed_at), 'info', `${name} PR #${p.number} closed${title(p)}`);
    else add(`pr:${p.number}:opened`, ms(p.created_at), 'info', `${name} PR #${p.number} opened${title(p)}`);
  }
  for (const r of d.releases) {
    if (r.draft) continue;
    const tag = hide ? '' : ` ${clip(r.tag_name ?? r.name ?? '', 30)}`;
    add(
      `rel:${r.id}`,
      ms(r.published_at),
      'info',
      `${name} ${r.prerelease ? 'pre-release' : 'release'}${tag} published`,
    );
  }
  return out;
}

/** Bound on remembered keys (one poll lists at most ~70 per repo); the current poll's are always kept. */
const MAX_SEEN = 5000;

/**
 * New lines out of every repo's candidates. `seen` = keys already reported; undefined = first poll, which seeds only
 * the `seed` most recent candidates overall (everything else is marked seen so it never shows up later).
 * Keys outlive the poll that saw them: a repo or endpoint that fails once contributes no candidates, and forgetting
 * its keys would announce its whole history again when it recovers.
 * `since` = when GitHub first answered (its clock). Anything older that shows up later is history, not news: a repo
 * or endpoint that failed on the first poll was never seeded, and an old PR re-enters the list when someone comments.
 */
export function newGithubEvents(
  seen: Set<string> | undefined,
  cands: Candidate[],
  since = 0,
  seed = 3,
): { events: NewEvent[]; seen: Set<string> } {
  const next = new Set(seen);
  for (const c of cands) {
    next.delete(c.key); // re-added at the end: the oldest keys are the ones GitHub stopped listing longest ago
    next.add(c.key);
  }
  let excess = next.size - Math.max(MAX_SEEN, cands.length);
  for (const k of next) {
    if (excess-- <= 0) break;
    next.delete(k);
  }
  const fresh = (seen ? cands.filter((c) => !seen.has(c.key) && (c.ev.ts ?? 0) >= since) : [...cands]).sort(
    (a, b) => (b.ev.ts ?? 0) - (a.ev.ts ?? 0),
  );
  if (!seen) fresh.splice(seed);
  return { events: fresh.map((c) => c.ev).sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0)), seen: next };
}
