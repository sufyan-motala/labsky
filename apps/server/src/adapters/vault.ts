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
  // The closing `]]` is optional so that an unclosed run is consumed once: requiring it retries from every `[` in the
  // run, and one note of them then stalls the server for minutes.
  for (const m of body.matchAll(/\[\[([^\]\n]+)(\]\])?/g)) {
    if (!m[2]) continue;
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

/** `\u0301` or `\xe9` as the character itself, so it is seen as part of the letter before it. ASCII stays escaped: it may be syntax. */
const unescapeAccents = (s: string) =>
  s.replace(/\\(?:u([\da-fA-F]{4})|x([\da-fA-F]{2})|.)/gs, (m, u?: string, x?: string) => {
    const code = Number.parseInt(u ?? x ?? '0', 16);
    return code > 0x7f ? String.fromCharCode(code) : m;
  });

// What to step over whole (an escape), a class, or a letter with its marks (Korean: with its vowel and final). A mark
// after an escape, a class or regex syntax is left alone: it does not belong to a known letter.
const ATOM =
  /\\(?:u[\da-fA-F]{4}|x[\da-fA-F]{2}|c[A-Za-z]|.)|(\[(?:\\.|[^\]\\])*\])|([\u1100-\u1112][\u1161-\u1175][\u11a8-\u11c2]?|[^\\[\](){}|^$.*+?=!<>:\p{M}]\p{M}*)(?=([?*+{])?)/gsu;

// The same, and every other character that matches something: `.`, or a mark on its own.
const ANY_ATOM = new RegExp(`${ATOM.source}|[^\\\\[\\](){}|^$*+?]`, ATOM.flags);

// `?`, `{1}` and `{0,1}` do not repeat.
const REPEAT = /^(?:[*+]|\{(?!(?:0,)?1\})\d)/;

/** Start and end of every repeated group, an outer one after those inside it. */
function repeatedGroups(src: string): [number, number][] {
  const open: number[] = [];
  const out: [number, number][] = [];
  for (const { 0: m, index } of src.matchAll(/\\.|\[(?:\\.|[^\]\\])*\]|[()]/gs)) {
    if (m === '(') open.push(index);
    else if (m === ')') {
      const start = open.pop() ?? 0;
      if (REPEAT.test(src.slice(index + 1))) out.push([start, index]);
    }
  }
  return out;
}

type Known = (spelling: string) => boolean;

/**
 * Whether the parts of a repeated piece of the pattern already add up to a spelling. Adding it there again gives every
 * such letter in a path two ways to match, and a path that fails in the end is tried in all 2^n combinations.
 */
function knownIn(repeated: string): Known {
  const atoms = Array.from(repeated.matchAll(ANY_ATOM), ([m, , letter, quantifier]) =>
    letter && quantifier && m.length > 1 ? `${m}*` : m,
  );
  const re = new RegExp(`^(?:${atoms.join('|')})+$`, 'i');
  return (spelling) => {
    // A part that matches `ê` gets its other spelling too, so `ê` and a mark add up to a decomposed `ế`.
    for (let i = 1; i === 1 || i < spelling.length; i++) {
      if (re.test(spelling.slice(0, i).normalize('NFC') + spelling.slice(i))) return true;
    }
    return false;
  };
}

/** A class matches one character, so `[eé]` also needs the longer spelling of the accented letters in it. */
function bothInClass(cls: string, known: Known): string {
  if (cls.startsWith('[^') || !/[^\0-\x7f]/.test(cls)) return cls;
  const re = new RegExp(cls, 'i');
  const spelled = new Set<string>();
  for (let code = 0xc0; code <= 0xffff; code++) {
    if (code === 0xac00) code = 0xd7a4; // Korean syllables: 11172 more spellings, and not accents.
    const c = String.fromCharCode(code);
    const nfd = c.normalize('NFD').toLowerCase();
    if (nfd.length > 1 && re.test(c) && !known(nfd)) spelled.add(nfd);
  }
  return spelled.size ? `(?:${[cls, ...spelled].join('|')})` : cls;
}

/** The pattern with every accented letter matching both of its spellings: `é` becomes `(?:é|e\u0301)`. */
function bothSpellings(pattern: string): string {
  const src = unescapeAccents(pattern);
  const groups = repeatedGroups(src).map(([start, end]) => ({ start, end, known: knownIn(src.slice(start, end)) }));
  return src.replace(
    ATOM,
    (m, cls: string | undefined, letter: string | undefined, quantifier: string | undefined, at: number) => {
      const group = groups.findLast((g) => g.start < at && at < g.end);
      if (cls) {
        const repeated = REPEAT.test(src.slice(at + m.length));
        return bothInClass(cls, group?.known ?? (repeated ? knownIn(cls) : () => false));
      }
      const nfd = m.normalize('NFD');
      // In a decomposed `e\u0301?` only the mark is optional, not the letter.
      if (!letter || nfd.length === 1 || (quantifier && m.length > 1)) return m;
      // fold: a few letters only have a composed form in lower case (H + U+0331).
      const others = [m.normalize('NFC'), nfd, fold(m)].filter((f) => f !== m && !group?.known(f));
      return others.length ? `(?:${[...new Set([m, ...others])].join('|')})` : m;
    },
  );
}

/**
 * macOS stores accented names decomposed, and a pattern may be typed either way, so an accented letter in the pattern
 * matches both spellings. The path is tested as stored: composing it would make `^Notes/(?!Cafe)` stop recognising a
 * decomposed Café and hide what it exempts. The pattern as written applies too, so this never shows what it hides.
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
  let both: RegExp;
  try {
    both = new RegExp(bothSpellings(s), 'i');
  } catch {
    return written; // An accent in a group name cannot have two spellings.
  }
  return { test: (path) => written.test(path) || both.test(path) };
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
      // One missing folder is fine; all of them means the vault is not mounted: keep the last picture, dimmed. Looked at
      // again after reading: an unmount halfway makes every note not read yet look deleted.
      const still = await Promise.allSettled(opts.folders.map((f) => stat(join(c.dir, f))));
      if (!found || still.every((r) => r.status === 'rejected'))
        throw new Error('vault: no VAULT_FOLDERS folder found');
      return mapVault(files, opts);
    },
  };
}
