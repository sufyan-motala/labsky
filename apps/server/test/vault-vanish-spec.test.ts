// Spec tests: a vault that changes while it is being read. To hit the gap between listing and reading every time, the
// fs/promises functions are wrapped: a hook runs right after the real call for a given path has finished.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vaultAdapter } from '../src/adapters/vault.ts';

function vault(t: TestContext, notes: string[], folders: string) {
  const dir = mkdtempSync(join(tmpdir(), 'vault-spec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const n of notes) {
    mkdirSync(dirname(join(dir, n)), { recursive: true });
    writeFileSync(join(dir, n), '');
  }
  const a = vaultAdapter({ dir, folders, exclude: '', maxNotes: 50, maxEdges: 50, intervalMs: 1 });
  const notesNow = async (signal = new AbortController().signal) =>
    (await a.poll(signal)).entities
      .filter((e) => e.kind === 'service')
      .map((e) => e.label)
      .sort();
  return { dir, a, notesNow, rm: (p: string) => rmSync(join(dir, p), { recursive: true }) };
}

/** Run `hook` once, right after `fn` has answered for `path`. Returns whether it ran. */
function after(t: TestContext, fn: 'readdir' | 'stat', path: string, hook: () => void): () => boolean {
  const real = fsp[fn] as (...a: unknown[]) => Promise<unknown>;
  let ran = false;
  const m = t.mock.method(fsp, fn, (async (...args: unknown[]) => {
    const r = await real(...args);
    if (!ran && args[0] === path) {
      ran = true;
      hook();
    }
    return r;
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    m.mock.restore();
    syncBuiltinESMExports();
  });
  return () => ran;
}

/** The message names neither the vault directory nor any other path. */
const noPath = (dir: string, re: RegExp) => (e: Error) => {
  assert.match(e.message, re);
  assert.ok(!e.message.includes(dir) && !e.message.includes('/'), e.message);
  return true;
};

const NOTES = ['One/A.md', 'One/B.md', 'One/C.md', 'One/Sub/D.md', 'One/Sub/E.md', 'Two/F.md'];

for (const gone of ['A', 'B', 'C']) {
  test(`vault: note ${gone} deleted after the listing costs only itself`, async (t) => {
    const v = vault(t, NOTES, 'One,Two');
    const ran = after(t, 'readdir', join(v.dir, 'One'), () => v.rm(`One/${gone}.md`));
    const expected = ['A', 'B', 'C', 'D', 'E', 'F'].filter((n) => n !== gone);
    assert.deepEqual(await v.notesNow(), expected);
    assert.ok(ran());
    assert.deepEqual(await v.notesNow(), expected); // and the next, quiet poll agrees
  });
}

test('vault: a note deleted between its stat and its read costs only itself', async (t) => {
  const v = vault(t, NOTES, 'One,Two');
  const ran = after(t, 'stat', join(v.dir, 'One/B.md'), () => v.rm('One/B.md'));
  assert.deepEqual(await v.notesNow(), ['A', 'C', 'D', 'E', 'F']);
  assert.ok(ran());
});

test('vault: a nested note deleted after the listing costs only itself', async (t) => {
  const v = vault(t, NOTES, 'One,Two');
  const ran = after(t, 'readdir', join(v.dir, 'One/Sub'), () => v.rm('One/Sub/D.md'));
  assert.deepEqual(await v.notesNow(), ['A', 'B', 'C', 'E', 'F']);
  assert.ok(ran());
});

test('vault: a subfolder deleted after the listing costs only its own notes', async (t) => {
  const v = vault(t, NOTES, 'One,Two');
  const ran = after(t, 'readdir', join(v.dir, 'One'), () => v.rm('One/Sub'));
  assert.deepEqual(await v.notesNow(), ['A', 'B', 'C', 'F']);
  assert.ok(ran());
});

test('vault: a whole top folder deleted while being read leaves the later folders', async (t) => {
  const v = vault(t, NOTES, 'One,Two');
  const ran = after(t, 'readdir', join(v.dir, 'One'), () => v.rm('One'));
  assert.deepEqual(await v.notesNow(), ['F']);
  assert.ok(ran());
});

for (const at of ['One', 'Two']) {
  test(`vault: unmounted while ${at} is being read fails the poll, not an empty or partial vault`, async (t) => {
    const v = vault(t, NOTES, 'One,Two');
    const ran = after(t, 'readdir', join(v.dir, at), () => {
      for (const f of ['One', 'Two']) v.rm(f); // what an unmount leaves: the bare mount point
    });
    await assert.rejects(v.notesNow(), noPath(v.dir, /^vault: no VAULT_FOLDERS folder found$/));
    assert.ok(ran());
  });
}

test('vault: missing allowlisted folders are tolerated in any position', async (t) => {
  for (const folders of ['Gone,Two', 'Two,Gone', 'Gone,Two,Lost'])
    assert.deepEqual(await vault(t, NOTES, folders).notesNow(), ['F'], folders);
});

test('vault: no allowlisted folder, or no vault dir, rejects without a path', async (t) => {
  const v = vault(t, NOTES, 'Gone,Lost');
  await assert.rejects(v.notesNow(), noPath(v.dir, /^vault: /));
  const w = vault(t, NOTES, 'One,Two');
  rmSync(w.dir, { recursive: true });
  await assert.rejects(w.notesNow(), noPath(w.dir, /^vault: /));
});

test('vault: an existing but empty folder is an empty vault, alone or beside a missing one', async (t) => {
  for (const folders of ['Empty', 'Empty,Gone', 'Gone,Empty']) {
    const v = vault(t, NOTES, folders);
    mkdirSync(join(v.dir, 'Empty'));
    const r = await v.a.poll(new AbortController().signal);
    assert.deepEqual(
      r.entities.map((e) => e.id),
      ['vault:root'],
      folders,
    );
    assert.deepEqual(r.edges, []);
  }
});

test('vault: a folder path that is a file fails the poll with only the code', async (t) => {
  for (const folders of ['Plain', 'One,Plain', 'Plain,One', 'Gone,Plain']) {
    const v = vault(t, NOTES, folders);
    writeFileSync(join(v.dir, 'Plain'), '');
    await assert.rejects(v.notesNow(), noPath(v.dir, /^vault: ENOTDIR$/), folders);
  }
});

test('vault: a note that cannot be read for another reason still fails the poll', async (t) => {
  const v = vault(t, NOTES, 'One,Two');
  const ran = after(t, 'stat', join(v.dir, 'One/B.md'), () => {
    throw Object.assign(new Error(`EIO: i/o error, stat '${v.dir}/One/B.md'`), { code: 'EIO' });
  });
  await assert.rejects(v.notesNow(), noPath(v.dir, /^vault: EIO$/));
  assert.ok(ran());
});

test('vault: an abort during the walk says timed out, also when a note vanished', async (t) => {
  const v = vault(t, NOTES, 'One,Two');
  const ac = new AbortController();
  const ran = after(t, 'readdir', join(v.dir, 'One'), () => {
    v.rm('One/A.md');
    ac.abort();
  });
  await assert.rejects(v.notesNow(ac.signal), noPath(v.dir, /^vault: timed out$/));
  assert.ok(ran());
});
