// Vault (Obsidian-style markdown notes): the notes you link, drawn as a galaxy of their own.
// One host body per vault, one planet per top-level folder, one moon per note; every [[wikilink]] between two notes
// is an edge. Read-only and local: it reads .md files from a mounted directory, nothing else.
// Privacy by construction: only folders on the allowlist are read, note names matching the exclude pattern are
// dropped (and every link to them), and only the file NAME ever reaches the screen: never a note's content.
// Symlinks, hidden entries and files over 512 KB are skipped.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Edge, Entity } from '@labsky/model';
import type { Config } from '../config.ts';
import type { Adapter, PollResult } from './types.ts';

export interface NoteFile {
  /** path relative to the vault root, forward slashes: `Knowledge/Unraid.md` */
  path: string;
  text: string;
}

export interface VaultOpts {
  folders: string[];
  /** case-insensitive regex tested against the note path */
  exclude: RegExp | null;
  maxNotes: number;
  maxEdges: number;
}

const MAX_FILE = 512 * 1024;
const ID = 'vault';

/** `[[Target]]`, `[[Target|alias]]`, `[[Target#Heading]]`: the target, lower-cased, or undefined. */
export function wikilinks(text: string): string[] {
  const body = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const out: string[] = [];
  for (const m of body.matchAll(/!?\[\[([^\]\n]+)\]\]/g)) {
    let t = m[1];
    // Inside a markdown table Obsidian writes the alias pipe escaped (`[[Note\|alias]]`): the `\` is not part of the name.
    t = t.split(/\\?\|/)[0].split('#')[0].trim();
    if (t.includes('/')) t = t.slice(t.lastIndexOf('/') + 1);
    if (t) out.push(t.toLowerCase());
  }
  return out;
}

const stem = (p: string) => p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/i, '');

/** Pure mapping: the files in, entities and edges out. */
export function mapVault(files: NoteFile[], o: VaultOpts): PollResult {
  const allowed = new Set(o.folders.map((f) => f.toLowerCase()));
  const kept = files.filter((f) => {
    const top = f.path.split('/')[0].toLowerCase();
    return f.path.includes('/') && allowed.has(top) && !o.exclude?.test(f.path);
  });

  // Resolve link targets by file stem; on a clash the first path (sorted) wins, like a stable guess.
  kept.sort((a, b) => a.path.localeCompare(b.path));
  const byStem = new Map<string, string>();
  for (const f of kept) if (!byStem.has(stem(f.path).toLowerCase())) byStem.set(stem(f.path).toLowerCase(), f.path);

  const links = new Map<string, Set<string>>();
  const degree = new Map<string, number>();
  for (const f of kept) {
    for (const t of wikilinks(f.text)) {
      const to = byStem.get(t);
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

/** Recursively collect .md files under the allowed top-level folders. No symlinks, no hidden entries. */
async function walk(root: string, rel: string, out: NoteFile[], signal: AbortSignal): Promise<void> {
  const entries = await readdir(join(root, rel), { withFileTypes: true });
  for (const e of entries) {
    if (signal.aborted) throw new Error('vault: timed out');
    if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(root, p, out, signal);
    else if (e.isFile() && /\.md$/i.test(e.name)) {
      const full = join(root, p);
      if ((await stat(full)).size > MAX_FILE) continue;
      out.push({ path: p, text: await readFile(full, 'utf8') });
    }
  }
}

export function parseExclude(src: string): RegExp | null {
  const s = src.trim();
  if (!s) return null;
  try {
    return new RegExp(s, 'i');
  } catch {
    throw new Error('vault: bad VAULT_EXCLUDE regex');
  }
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
      for (const f of opts.folders) {
        try {
          await walk(c.dir, f, files, signal);
        } catch (err) {
          // A time-budget abort is a timeout, not 'read failed'. Fresh error: an fs error raced with
          // the abort carries a vault path in its message, which must not reach the status text.
          if (signal.aborted) throw new Error('vault: timed out');
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
            throw new Error(`vault: ${(err as NodeJS.ErrnoException).code ?? 'read failed'}`);
        }
      }
      return mapVault(files, opts);
    },
  };
}
