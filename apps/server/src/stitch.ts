// The stitcher: per-adapter pictures -> ONE merged view (AGENTS.md "Stitching (server)"). Pure, so it is easy to test,
// and linear-ish in the number of entities: it runs once per flush over a few hundred bodies.
import type { Edge, Entity, Kind, Status } from '@labsky/model';

export interface SourceData {
  source: string;
  entities: Entity[];
  edges: Edge[];
}

export interface Stitched {
  entities: Entity[];
  edges: Edge[];
  /** A reference (id, member id, `key:<k>`, `~text`) -> merged entity id, or undefined. */
  resolve(ref: string): string | undefined;
}

const RANK: Record<Status, number> = { ok: 0, unknown: 1, down: 2, warn: 3, crit: 4 };
// `~text` parents: a machine is the likeliest thing to orbit, then a group, then a workload.
const PARENT_KIND: Partial<Record<Kind, number>> = { host: 0, stack: 1, service: 2 };

interface Group {
  members: Entity[]; // in registration order
  primary: Entity;
  merged: Entity;
}

/** `sources` must be in adapter registration order: earlier sources win ties. */
export function stitch(sources: SourceData[]): Stitched {
  // 1. Union-find over every reported entity; members sharing a key (or, defensively, an id) join.
  const all: Entity[] = [];
  for (const s of sources) for (const e of s.entities) all.push(e);
  const up = all.map((_, i) => i);
  const find = (i: number): number => {
    while (up[i] !== i) i = up[i] = up[up[i]];
    return i;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) up[Math.max(ra, rb)] = Math.min(ra, rb); // the root is always the earliest member
  };
  const firstWith = new Map<string, number>();
  const join = (token: string, i: number) => {
    const j = firstWith.get(token);
    if (j === undefined) firstWith.set(token, i);
    else union(j, i);
  };
  all.forEach((e, i) => {
    join(`id\u0000${e.id}`, i);
    if (e.keys) for (const k of e.keys) join(`key\u0000${k.toLowerCase()}`, i);
  });

  // 2. Groups in order of their earliest member, so output order is stable.
  const byRoot = new Map<number, Entity[]>();
  all.forEach((e, i) => {
    const r = find(i);
    const list = byRoot.get(r);
    if (list) list.push(e);
    else byRoot.set(r, [e]);
  });

  const groups: Group[] = [];
  const idTo = new Map<string, Group>(); // every member id -> its group
  const keyTo = new Map<string, Group>();
  for (const members of byRoot.values()) {
    const primary = members.find((m) => !m.weak) ?? members[0];
    const g: Group = { members, primary, merged: merge(primary, members) };
    groups.push(g);
    for (const m of members) if (!idTo.has(m.id)) idTo.set(m.id, g);
    for (const k of g.merged.keys ?? []) keyTo.set(k, g);
  }

  // 3. References.
  const labelCache = new Map<string, Group | undefined>();
  // exact label first, then (for parents) host > stack > service > anything else, then registration order
  const byLabel = (text: string, forParent: boolean, skip?: Group): Group | undefined => {
    const needle = text.toLowerCase();
    if (!needle) return undefined;
    const ck = `${forParent ? 'p' : 'e'}${needle}`;
    if (!skip && labelCache.has(ck)) return labelCache.get(ck);
    let best: Group | undefined;
    let bestScore = Infinity;
    for (const g of groups) {
      if (g === skip) continue;
      const label = g.merged.label.toLowerCase();
      if (!label.includes(needle)) continue;
      const score = (label === needle ? 0 : 10) + (forParent ? (PARENT_KIND[g.merged.kind] ?? 3) : 0);
      if (score < bestScore) [best, bestScore] = [g, score];
    }
    if (!skip) labelCache.set(ck, best);
    return best;
  };
  const lookup = (ref: string, forParent: boolean): Group | undefined => {
    const exact = idTo.get(ref);
    if (exact) return exact;
    if (ref.startsWith('key:')) return keyTo.get(ref.slice(4).toLowerCase());
    if (ref.startsWith('~')) return byLabel(ref.slice(1), forParent);
    return undefined;
  };

  // Parent = the first member (primary first) whose parent resolves to another body; `~text` never picks itself.
  const parentOf = (g: Group): Group | undefined => {
    for (const m of [g.primary, ...g.members.filter((x) => x !== g.primary)]) {
      if (!m.parent) continue;
      let p = lookup(m.parent, true);
      if (p === g && m.parent.startsWith('~')) p = byLabel(m.parent.slice(1), true, g); // rare: uncached rescan
      if (p && p !== g) return p;
    }
    return undefined;
  };

  const parent = new Map<Group, Group>();
  for (const g of groups) {
    const p = parentOf(g);
    if (p) parent.set(g, p);
  }
  // Break cycles (a bad config can make two bodies orbit each other): walk up, cut where we meet ourselves.
  const done = new Set<Group>();
  for (const g of groups) {
    const path = new Set<Group>();
    let cur: Group | undefined = g;
    while (cur && !done.has(cur)) {
      if (path.has(cur)) {
        parent.delete(cur);
        break;
      }
      path.add(cur);
      cur = parent.get(cur);
    }
    for (const x of path) done.add(x);
  }

  const entities = groups.map((g) => {
    const p = parent.get(g);
    const { parent: _, ...rest } = g.merged;
    return p ? { ...rest, parent: p.merged.id } : rest;
  });

  // 4. Edges: ends follow the merge; dangling or self edges are dropped; first id wins.
  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const s of sources) {
    for (const ed of s.edges) {
      if (seen.has(ed.id)) continue;
      const from = lookup(ed.from, false);
      const to = lookup(ed.to, false);
      if (!from || !to || from === to) continue;
      seen.add(ed.id);
      edges.push(
        from.merged.id === ed.from && to.merged.id === ed.to ? ed : { ...ed, from: from.merged.id, to: to.merged.id },
      );
    }
  }

  return { entities, edges, resolve: (ref) => lookup(ref, false)?.merged.id };
}

/** Field-by-field merge of one group (parent is resolved later, against the whole view). */
function merge(primary: Entity, members: Entity[]): Entity {
  if (members.length === 1) {
    const { weak: _, ...rest } = primary;
    if (rest.keys) {
      const keys = uniqLower(rest.keys);
      return { ...rest, keys };
    }
    return rest;
  }
  const ordered = [primary, ...members.filter((m) => m !== primary)];
  const hasStrong = members.some((m) => !m.weak);

  let status: Status = 'ok';
  for (const m of ordered) {
    if (hasStrong && m.weak && (m.status === 'down' || m.status === 'unknown')) continue;
    if (RANK[m.status] > RANK[status]) status = m.status;
  }

  let metrics: Record<string, number> | undefined;
  // strong members first (in order), then weak ones only fill gaps
  for (const m of [...ordered.filter((x) => !x.weak), ...ordered.filter((x) => x.weak)]) {
    if (!m.metrics) continue;
    metrics ??= {};
    for (const [k, v] of Object.entries(m.metrics)) if (!(k in metrics)) metrics[k] = v;
  }

  const keys = uniqLower(ordered.flatMap((m) => m.keys ?? []));
  const out: Entity = { id: primary.id, kind: primary.kind, label: primary.label, status, source: primary.source };
  const parent = ordered.find((m) => m.parent)?.parent; // placeholder; replaced after resolution
  if (parent) out.parent = parent;
  if (keys.length) out.keys = keys;
  const category = ordered.find((m) => m.category)?.category;
  if (category) out.category = category;
  if (metrics) out.metrics = metrics;
  const detail = ordered.find((m) => m.detail)?.detail;
  if (detail) out.detail = detail;
  return out;
}

function uniqLower(keys: string[]): string[] {
  return [...new Set(keys.map((k) => k.toLowerCase()))];
}
