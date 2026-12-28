// Vault (Obsidian-style markdown notes): the notes you link, drawn as a galaxy of their own.
// One host body per vault, one planet per top-level folder, one moon per note; every [[wikilink]] between two notes
// is an edge. Read-only and local: it reads .md files from a mounted directory, nothing else.
// Privacy by construction: only folders on the allowlist are read, note names matching the exclude pattern are
// dropped (and every link to them), and only the file NAME ever reaches the screen: never a note's content.
// Symlinks, hidden entries and files over 512 KB are skipped.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { Edge, Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { Adapter, PollResult } from './types.ts';

export interface NoteFile {
  /** path relative to the vault root, forward slashes: `Knowledge/Unraid.md` */
  path: string;
  text: string;
}

type Exclude = { test(path: string): boolean };

export interface VaultOpts {
  folders: string[];
  /** case-insensitive regex tested against the note path */
  exclude: Exclude | null;
  maxNotes: number;
  maxEdges: number;
}

const MAX_FILE = 512 * 1024;
const MAX_TARGET = 1024; // longer than a real path; resolving takes time that grows with the number of folders
const ID = 'vault';

/** The targets of `[[Target]]`, `[[Target|alias]]`, `[[Target#Heading]]` and `[[Folder/Target]]`, lower-cased. */
export function wikilinks(text: string): string[] {
  const body = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const out: string[] = [];
  for (const m of body.matchAll(/!?\[\[([^\]\n]+)\]\]/g)) {
    let t = m[1];
    // Inside a markdown table Obsidian writes the alias pipe escaped (`[[Note\|alias]]`): the `\` is not part of the name.
    t = t.split(/\\?\|/)[0].split('#')[0].trim();
    t = t.replace(/\.md$/i, '');
    if (t && t.length <= MAX_TARGET) out.push(t.toLowerCase());
  }
  return out;
}

const stem = (p: string) => p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/i, '');

/** Lower-cased, and one spelling for accents: macOS writes them as two characters in file names. */
const fold = (s: string) => s.toLowerCase().normalize('NFC');

/**
 * Finds the note a link means. Obsidian writes a path when the name alone is not unique. The path can start above or
 * below VAULT_DIR, so the shorter of the two only has to end the other; with several candidates the first path (sorted)
 * wins, a stable guess. A path that fits no note points at one that is not read: no link. Maps, not a scan per link: a
 * vault can hold thousands of notes named "index".
 */
function linkResolver(sorted: string[]): (target: string, from: string) => string | undefined {
  const full = new Map<string, string>();
  const endings = new Map<string, string>(); // "a/b/c", "b/c" and "c" of every path
  for (const p of sorted) {
    const name = fold(p.replace(/\.md$/i, ''));
    if (!full.has(name)) full.set(name, p);
    for (let rest = name; ; rest = rest.slice(rest.indexOf('/') + 1)) {
      if (!endings.has(rest)) endings.set(rest, p);
      if (!rest.includes('/')) break;
    }
  }
  return (target, from) => {
    const relative = /^\.\.?\//.test(target);
    let t = fold(relative ? posix.join(posix.dirname(from), target) : posix.normalize(target));
    if (relative && !t.startsWith('../')) return full.get(t);
    t = t.replace(/^(?:\.\.\/|\/)+/, '');
    // One that climbs out of VAULT_DIR names its place, so a note elsewhere with the same ending is not it.
    const hit = full.get(t) ?? (relative ? undefined : endings.get(t));
    if (hit) return hit;
    while (t.includes('/')) {
      t = t.slice(t.indexOf('/') + 1);
      const below = full.get(t);
      if (below) return below;
    }
    return undefined;
  };
}

/** Pure mapping: the files in, entities and edges out. */
export function mapVault(files: NoteFile[], o: VaultOpts): PollResult {
  const allowed = new Set(o.folders.map((f) => f.toLowerCase()));
  const kept = files.filter((f) => {
    const top = f.path.split('/')[0].toLowerCase();
    return f.path.includes('/') && allowed.has(top) && !o.exclude?.test(f.path);
  });

  kept.sort((a, b) => a.path.localeCompare(b.path));
  const resolve = linkResolver(kept.map((f) => f.path));

  const links = new Map<string, Set<string>>();
  const degree = new Map<string, number>();
  for (const f of kept) {
    for (const t of wikilinks(f.text)) {
      const to = resolve(t, f.path);
      if (!to || to === f.path) continue;
      const pair = f.path < to ? `${f.path}\n${to}` : `${to}\n${f.path}`;
      let s = links.get(pair);
      if (!s) links.set(pair, (s = new Set()));
      s.add(f.path);
    }
  }
  for (const pair of links.keys()) for (const p of pair.split('\n')) degree.set(p, (degree.get(p) ?? 0) + 1);

  // Keep the best-connected notes when the vault is bigger than the budget.
  const ranked = [...kept].sort(
    (a, b) => (degree.get(b.path) ?? 0) - (degree.get(a.path) ?? 0) || a.path.localeCompare(b.path),
  );
  const shown = new Set(ranked.slice(0, o.maxNotes).map((f) => f.path));

  const entities: Entity[] = [
    {
      id: `${ID}:root`,
      kind: 'host',
      label: 'vault',
      status: 'ok',
      source: ID,
      category: 'data',
      keys: ['app:vault'],
      detail: `${shown.size} notes`,
    },
  ];
  const folders = new Map<string, number>();
  for (const f of kept)
    if (shown.has(f.path)) folders.set(f.path.split('/')[0], (folders.get(f.path.split('/')[0]) ?? 0) + 1);
  for (const [name, n] of [...folders].sort()) {
    entities.push({
      id: `${ID}:dir:${name}`,
      kind: 'stack',
      label: name,
      status: 'ok',
      source: ID,
      category: 'data',
      parent: `${ID}:root`,
      detail: `${n} notes`,
    });
  }
  for (const f of kept) {
    if (!shown.has(f.path)) continue;
    const d = degree.get(f.path) ?? 0;
    entities.push({
      id: `${ID}:note:${f.path}`,
      kind: 'service',
      label: stem(f.path).slice(0, 28),
      status: 'ok',
      source: ID,
      category: 'data',
      parent: `${ID}:dir:${f.path.split('/')[0]}`,
      metrics: { links: d },
      detail: `${d} link${d === 1 ? '' : 's'}`,
    });
  }

  const edges: Edge[] = [];
  const sorted = [...links.keys()].filter((pair) => pair.split('\n').every((p) => shown.has(p))).sort();
  for (const pair of sorted) {
    if (edges.length >= o.maxEdges) break;
    const [a, b] = pair.split('\n');
    edges.push({ id: `${ID}:${a}>${b}`, from: `${ID}:note:${a}`, to: `${ID}:note:${b}`, kind: 'link' });
  }
  return { entities, edges };
}

/** The value, or undefined when the path no longer exists. Any other error is thrown. */
const ifThere = <T>(p: Promise<T>): Promise<T | undefined> =>
  p.catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });

/**
 * Recursively collect .md files under the allowed top-level folders. No symlinks, no hidden entries. Editors and sync
 * tools rename and delete while we read, so an entry that is gone by its turn is skipped, not the rest of the folder.
 * False when `rel` itself does not exist.
 */
async function walk(root: string, rel: string, out: NoteFile[], signal: AbortSignal): Promise<boolean> {
  const entries = await ifThere(readdir(join(root, rel), { withFileTypes: true }));
  if (!entries) return false;
  for (const e of entries) {
    if (signal.aborted) throw new Error('vault: timed out');
    if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(root, p, out, signal);
    else if (e.isFile() && /\.md$/i.test(e.name)) {
      const full = join(root, p);
      const info = await ifThere(stat(full));
      if (!info || info.size > MAX_FILE) continue;
      const text = await ifThere(readFile(full, 'utf8'));
      if (text !== undefined) out.push({ path: p, text });
    }
  }
  return true;
}

/**
 * One spelling for accents, letter case kept: lower-casing a whole pattern would turn `\S` into `\s`. A few letters
 * only have a composed form in lower case (H + U+0331), so just those are lower-cased.
 */
const compose = (s: string) =>
  s.normalize('NFC').replace(/\p{L}\p{M}+/gu, (m) => {
    const lower = fold(m);
    return lower.length < m.length ? lower : m;
  });

/** `\u0301` as the character itself, so it composes with the letter before it. ASCII stays escaped: it may be syntax. */
const unescapeAccents = (s: string) =>
  s.replace(/\\(?:u([\da-f]{4})|.)/gi, (m, hex?: string) => {
    const code = hex ? Number.parseInt(hex, 16) : 0;
    return code > 0x7f ? String.fromCharCode(code) : m;
  });

/**
 * macOS stores accented names decomposed, and a pattern may be typed either way. So the pattern is tried as written on
 * the path as stored, then with both composed. Never mix the two: a composed exemption, `^Notes/(?!Café/)`, does not
 * recognise a decomposed path and would hide what it exempts. A pattern without accents is only tried as written: it has
 * no second spelling, and `^Notes/(?!Cafe)` exempts a decomposed Café only while its accent is a separate character.
 */
export function parseExclude(src: string): Exclude | null {
  const s = src.trim();
  if (!s) return null;
  let written: RegExp;
  try {
    written = new RegExp(s, 'i');
  } catch {
    throw new Error('vault: bad VAULT_EXCLUDE regex');
  }
  const c = compose(unescapeAccents(s));
  if (c === c.normalize('NFD')) return written;
  let composed: RegExp | null = null;
  try {
    composed = new RegExp(c, 'i');
  } catch {
    // Composing can break a contrived pattern; the one as written still applies.
  }
  return { test: (path) => written.test(path) || (composed?.test(compose(path)) ?? false) };
}

export function vaultAdapter(c: Config['vault']): Adapter {
  const opts: VaultOpts = {
    folders: c.folders
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    exclude: parseExclude(c.exclude),
    maxNotes: c.maxNotes,
    maxEdges: c.maxEdges,
  };
  return {
    id: ID,
    label: 'Vault',
    intervalMs: c.intervalMs,
    async poll(signal) {
      const files: NoteFile[] = [];
      let found = false;
      for (const f of opts.folders) {
        try {
          if (await walk(c.dir, f, files, signal)) found = true;
        } catch (err) {
          // A time-budget abort is a timeout, not 'read failed'. Fresh error: an fs error raced with
          // the abort carries a vault path in its message, which must not reach the status text.
          if (signal.aborted) throw new Error('vault: timed out');
          throw new Error(`vault: ${(err as NodeJS.ErrnoException).code ?? 'read failed'}`);
        }
      }
      // One missing folder is fine; all of them means the vault is not mounted: keep the last picture, dimmed.
      if (!found) throw new Error('vault: no VAULT_FOLDERS folder found');
      return mapVault(files, opts);
    },
  };
}
