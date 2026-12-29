import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mapVault, parseExclude, vaultAdapter, wikilinks } from '../src/adapters/vault.ts';

const o = { folders: ['Knowledge', 'Hermes'], exclude: parseExclude('financ|health'), maxNotes: 50, maxEdges: 50 };

test('vault: wikilink parsing handles alias, heading, path, code and embeds', () => {
  const t = 'a [[One]] b [[Two|alias]] c [[Three#Head]] d [[dir/Four]] ![[Five]] `[[no]]`\n```\n[[nope]]\n```';
  assert.deepEqual(wikilinks(t), ['one', 'two', 'three', 'dir/four', 'five']);
});

test('vault: an alias pipe escaped for a markdown table still links', () => {
  // String.raw: the note really holds `[[One\|first]]`, one backslash
  const t = String.raw`| [[One\|first]] | [[dir/Two#Head\|x]] ![[Three\|300]] |`;
  assert.deepEqual(wikilinks(t), ['one', 'dir/two', 'three']);
});

test('vault: a link with a path goes to that note, not to another one of the same name', () => {
  const linksOf = (text: string) => {
    const r = mapVault(
      [
        { path: 'Hermes/Overview.md', text: '' },
        { path: 'Hermes/Sub/Deep/Overview.md', text: '' },
        { path: 'Knowledge/Overview.md', text: '' },
        { path: 'Knowledge/Start.md', text },
      ],
      o,
    );
    return r.edges?.map((e) => [e.from, e.to].find((x) => x !== 'vault:note:Knowledge/Start.md')?.slice(11));
  };
  assert.deepEqual(linksOf('[[Knowledge/Overview]]'), ['Knowledge/Overview.md']);
  assert.deepEqual(linksOf('[[knowledge/overview.md#Top|x]]'), ['Knowledge/Overview.md']);
  assert.deepEqual(linksOf('[[Deep/Overview]]'), ['Hermes/Sub/Deep/Overview.md'], 'the end of a path is enough');
  assert.deepEqual(linksOf('[[../Knowledge/Overview]]'), ['Knowledge/Overview.md']);
  assert.deepEqual(linksOf('[[Vault/Knowledge/Overview]]'), ['Knowledge/Overview.md'], 'VAULT_DIR below the real root');
  assert.deepEqual(linksOf('[[Private/Overview]]'), [], 'a note that is not read links to nothing');
  assert.deepEqual(linksOf('[[Overview]]'), ['Hermes/Overview.md'], 'no path: the first one');
});

test('vault: a relative link starts at the folder of its own note', () => {
  const linksOf = (text: string) =>
    mapVault(
      [
        { path: 'Hermes/Overview.md', text: '' },
        { path: 'Hermes/Sub/Overview.md', text: '' },
        { path: 'Knowledge/Overview.md', text: '' },
        { path: 'Knowledge/Sub/Overview.md', text: '' },
        { path: 'Knowledge/Sub/Start.md', text },
      ],
      o,
    ).edges?.map((e) => [e.from, e.to].find((x) => !x.endsWith('Start.md'))?.slice(11));
  assert.deepEqual(linksOf('[[../Overview]]'), ['Knowledge/Overview.md']);
  assert.deepEqual(linksOf('[[./Overview]]'), ['Knowledge/Sub/Overview.md']);
  assert.deepEqual(linksOf('[[../Sub/Overview]]'), ['Knowledge/Sub/Overview.md']);
  assert.deepEqual(linksOf('[[Knowledge/Sub/../Overview]]'), ['Knowledge/Overview.md']);
  assert.deepEqual(linksOf('[[../../../Vault/Hermes/Overview]]'), ['Hermes/Overview.md'], 'above VAULT_DIR and back');
  assert.deepEqual(linksOf('[[../Missing]]'), []);
  assert.deepEqual(linksOf('[[../../../Overview]]'), [], 'a note above VAULT_DIR, not a namesake below it');
});

test('vault: a target too long to be a path is not a link', () => {
  assert.deepEqual(wikilinks(`[[${'a/'.repeat(100_000)}One]] [[Two]]`), ['two']);
});

test('vault: an accent that only composes in lower case still links', () => {
  for (const name of ['H\u0331anukkah', 'T\u0308x', 'J\u030cy']) {
    for (const link of [name, `Knowledge/${name}`]) {
      const r = mapVault(
        [
          { path: `Knowledge/${name}.md`, text: '' },
          { path: 'Knowledge/Start.md', text: `[[${link}]]` },
        ],
        o,
      );
      assert.equal(r.edges?.length, 1, link);
    }
  }
});

test('vault: an excluded name stays hidden however its accent is spelled', () => {
  const nfc = 'Priv\u00e9';
  const nfd = 'Prive\u0301';
  for (const [pattern, name] of [
    [nfc, nfd],
    [nfd, nfc],
    [nfc, nfc],
    [nfd, nfd],
  ]) {
    const r = mapVault([{ path: `Knowledge/${name}.md`, text: '' }], { ...o, exclude: parseExclude(pattern) });
    assert.ok(!JSON.stringify(r).includes('Priv'), `${escape(pattern)} hides ${escape(name)}`);
  }
});

test('vault: matching both spellings never shows what the pattern as written hid', () => {
  for (const [pattern, path] of [
    ['Prive\u0301?', 'Knowledge/Prive.md'],
    ['Secr[e\u0301]t', 'Knowledge/Secret.md'],
    ['Re\u0301*sume', 'Knowledge/Resume.md'],
    ['a(?=\u0338)', 'Knowledge/a\u0338.md'],
    ['\u1e96', 'Knowledge/H\u0331.md'],
  ]) {
    assert.ok(parseExclude(pattern)?.test(path), `${escape(pattern)} hides ${escape(path)}`);
  }
});

test('vault: a folder exempted from the exclude stays visible when both spell it alike', () => {
  for (const name of ['Caf\u00e9', 'Cafe\u0301', 'H\u0331anukkah', 'STRA\u1e9eE', '\u0130stanbul']) {
    const exclude = parseExclude(`^Notes/(?!${name}/)`);
    assert.equal(exclude?.test(`Notes/${name}/a.md`), false, `${escape(name)} is exempt`);
    assert.equal(exclude?.test('Notes/Other/a.md'), true);
  }
});

test('vault: an exemption typed without a literal accent still covers a decomposed folder', () => {
  for (const pattern of ['^Notes/(?!Cafe)', '^Notes/(?!Cafe\\u0301/)']) {
    const exclude = parseExclude(pattern);
    assert.equal(exclude?.test('Notes/Cafe\u0301/a.md'), false, pattern);
    assert.equal(exclude?.test('Notes/Other/a.md'), true, pattern);
  }
});

test('vault: matching both spellings hides nothing that only the regex syntax around an accent allows', () => {
  for (const [pattern, path] of [
    // The mark is optional, repeated or in a class: a plain Cafe is exempt too.
    ['^Notes/(?!Cafe\u0301?/)', 'Notes/Cafe/a.md'],
    ['^Notes/(?!Cafe\\u0301?/)', 'Notes/Cafe/a.md'],
    ['^Notes/(?!Cafe\u0301*/)', 'Notes/Cafe/a.md'],
    ['^Notes/(?!Cafe\u0301{0,1}/)', 'Notes/Cafe/a.md'],
    ['^Notes/(?!Caf[e\u0301]+/)', 'Notes/Cafe/a.md'],
    // The mark follows an escape: `w` is not the letter it sits on.
    ['^Notes/[^\\w\u0301]', 'Notes/Other.md'],
    ['^Notes/(?!\\w\u0301)', 'Notes/e\u0301.md'],
    ['^Notes/(?!\\u006e\u0303)', 'Notes/n\u0303.md'],
    // Another accent in the pattern does not change what the plain name exempts.
    ['^Notes/(?!Cafe|Priv\u00e9)', 'Notes/Cafe\u0301/a.md'],
    ['^Notes/(?!Cafe|Prive\u0301)', 'Notes/Cafe\u0301/a.md'],
  ]) {
    assert.equal(new RegExp(pattern, 'i').test(path), false, 'shown by the pattern as written');
    assert.equal(parseExclude(pattern)?.test(path), false, `${escape(pattern)} shows ${escape(path)}`);
  }
});

test('vault: an accent in a class, quantified or in Korean hides both spellings', () => {
  for (const [pattern, name] of [
    ['Priv[e\u00e9]/', 'Prive\u0301'],
    ['Priv[\u00e0-\u00ff]+/', 'Prive\u0301'],
    ['Priv\u00e9+/', 'Prive\u0301'],
    ['(?:Priv\u00e9|Rose)+/', 'Prive\u0301'],
    ['(?:[\\w\u0080-\uffff])?/', 'e\u0301'],
    ['^Notes/[\\w\u0080-\uffff]/', 'e\u0301'],
    ['^Notes/[\\w\u0080-\uffff]+/', 'Prive\u0301'],
    ['^Notes/[\u304c]/', '\u304b\u3099'],
    ['\uac00\uac01/', '\uac00\uac01'.normalize('NFD')],
    ['\uac00\uac01/'.normalize('NFD'), '\uac00\uac01'],
  ]) {
    assert.ok(parseExclude(pattern)?.test(`Notes/${name}/a.md`), `${escape(pattern)} hides ${escape(name)}`);
  }
});

test('vault: a repeated part of the exclude that matches letters and accents takes no exponential time', () => {
  // Decomposed, and no pattern matches to the end: every way to split a letter and its accents would be tried.
  const paths = ['Ti\u1ebfng Vi\u1ec7t \u0111\u1ec1 \u00e9\u00e9 ', '\u00e9', '\u1ebf'].map(
    (s) => `Notes/${s.repeat(40).normalize('NFD')}.md`,
  );
  for (const part of [
    '[\\w\u0080-\uffff ]+',
    '[\\w\\x80-\\xff\\u0100-\\uffff ]+',
    '[\\w\u0080-\uffff ]{1,400}',
    '(?:[\\w\u0080-\uffff ])+',
    '(?:[\\w ]|[\u0080-\uffff])+',
    '(?:[\\w ][\u0080-\uffff]?)+',
    '(?:(?:[\\w ]|[\u0080-\uffff]))*',
    '(?:[a-z ]|\u00e9|[\u0300-\u036f])+',
    '(?:[a-z ]|\u00e9|\u0301)+',
    '(?:\u00e9|e\u0301)+',
    '(?:\u00e9|e\u0301?)+',
    '[e\u00ea\u1ebf\u0301]+',
    '(?:\u00ea|[\u1ebf\u0301])+',
  ]) {
    const exclude = parseExclude(`^Notes/${part} private\\.md$`);
    for (const path of paths) {
      // vm: the only way to stop a regex that is still running.
      const hidden = runInNewContext('test()', { test: () => exclude?.test(path) }, { timeout: 2000 });
      assert.equal(hidden, false, escape(part));
    }
  }
});

test('vault: an escaped accent in the exclude hides both spellings', () => {
  for (const pattern of ['Priv\\u00e9', 'Prive\\u0301', 'PRIV\\u00C9', 'Priv\\xe9', 'Priv[\\xe0-\\xff]']) {
    for (const name of ['Priv\u00e9', 'Prive\u0301']) {
      assert.ok(parseExclude(pattern)?.test(`Knowledge/${name}.md`), `${pattern} hides ${escape(name)}`);
    }
  }
  // Not accents: an escaped backslash before "u0301", and escaped regex syntax.
  assert.equal(parseExclude('e\\\\u0301')?.test('e\u0301'), false);
  assert.equal(parseExclude('\u00e9\\u002e')?.test('\u00e9x'), false);
});

test('vault: an accent links however the file system spells it', () => {
  const r = mapVault(
    [
      { path: 'Knowledge/Cafe\u0301/Menu.md', text: '' },
      { path: 'Knowledge/Start.md', text: '[[Knowledge/Caf\u00e9/Menu]]' },
    ],
    o,
  );
  assert.equal(r.edges?.length, 1);
});

test('vault: allowlist, exclude, edges, dedupe and parents', () => {
  const r = mapVault(
    [
      { path: 'Knowledge/Unraid.md', text: '[[Docker]] [[Finance-Cards]] [[Hermes-Setup]]' },
      { path: 'Knowledge/Docker.md', text: '[[Unraid]]' },
      { path: 'Knowledge/Finance-Cards.md', text: '[[Unraid]]' },
      { path: 'Hermes/Hermes-Setup.md', text: 'x' },
      { path: 'Private/Messages.md', text: '[[Unraid]]' },
      { path: 'Home.md', text: '[[Unraid]]' },
    ],
    o,
  );
  const labels = r.entities.map((e) => e.label).sort();
  assert.deepEqual(labels, ['Docker', 'Hermes', 'Hermes-Setup', 'Knowledge', 'Unraid', 'vault']);
  assert.equal(r.edges?.length, 2); // Unraid-Docker (deduped both ways), Unraid-Hermes-Setup; excluded and Private dropped
  const un = r.entities.find((e) => e.label === 'Unraid');
  assert.equal(un?.parent, 'vault:dir:Knowledge');
  assert.equal(un?.metrics?.links, 2);
  assert.ok(!JSON.stringify(r).includes('Finance'));
});

test('vault: caps keep the best-connected notes', () => {
  const files = [
    { path: 'Knowledge/Hub.md', text: '[[A]] [[B]]' },
    { path: 'Knowledge/A.md', text: '' },
    { path: 'Knowledge/B.md', text: '' },
    { path: 'Knowledge/Lone.md', text: '' },
  ];
  const r = mapVault(files, { ...o, maxNotes: 3 });
  assert.ok(!r.entities.some((e) => e.label === 'Lone'));
  assert.equal(r.edges?.length, 2);
});

test('vault: adapter reads only allowed folders, skips symlinks and hidden, tolerates a missing folder', async (t) => {
  const d = mkdtempSync(join(tmpdir(), 'vault-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  mkdirSync(join(d, 'Knowledge'));
  mkdirSync(join(d, 'Private'));
  mkdirSync(join(d, 'Knowledge', '.obsidian'));
  writeFileSync(join(d, 'Knowledge', 'A.md'), '[[B]]');
  writeFileSync(join(d, 'Knowledge', 'B.md'), '');
  writeFileSync(join(d, 'Knowledge', '.obsidian', 'C.md'), '');
  writeFileSync(join(d, 'Private', 'S.md'), '[[A]]');
  symlinkSync(join(d, 'Private', 'S.md'), join(d, 'Knowledge', 'Link.md'));
  const a = vaultAdapter({
    dir: d,
    folders: 'Knowledge,Missing',
    exclude: '',
    maxNotes: 50,
    maxEdges: 50,
    intervalMs: 1,
  });
  const r = await a.poll(new AbortController().signal);
  assert.deepEqual(
    r.entities
      .filter((e) => e.kind === 'service')
      .map((e) => e.label)
      .sort(),
    ['A', 'B'],
  );
  assert.equal(r.edges?.length, 1);
});

test('vault: bad exclude regex fails loudly', () => {
  assert.throws(() => parseExclude('('), /VAULT_EXCLUDE/);
});

test('vault: an aborted walk reports a timeout, not a read failure', async (t) => {
  const d = mkdtempSync(join(tmpdir(), 'vault-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  mkdirSync(join(d, 'Notes'));
  writeFileSync(join(d, 'Notes', 'A.md'), '');
  const a = vaultAdapter({ dir: d, folders: 'Notes', exclude: '', maxNotes: 50, maxEdges: 50, intervalMs: 1 });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(a.poll(ac.signal), /vault: timed out/);
});

/** A signal whose first look (the walk's per-entry check, so after the folder was listed) runs `then`. */
function onFirstEntry(then: () => void): AbortSignal {
  const s = new AbortController().signal;
  let done = false;
  Object.defineProperty(s, 'aborted', {
    get() {
      if (!done) {
        done = true;
        then();
      }
      return false;
    },
  });
  return s;
}

const labels = (r: { entities: { id: string; label: string }[] }) =>
  r.entities
    .filter((e) => e.id.startsWith('vault:note:'))
    .map((e) => e.label)
    .sort();

test('vault: a note or folder that disappears mid-walk costs only itself', async (t) => {
  const d = mkdtempSync(join(tmpdir(), 'vault-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  mkdirSync(join(d, 'Notes'));
  // Directory order is up to the file system: many leavers, so some stayer always comes after one.
  const gone: string[] = [];
  for (let i = 0; i < 20; i++) {
    gone.push(join(d, 'Notes', `gone${i}.md`), join(d, 'Notes', `dir${i}`));
    writeFileSync(join(d, 'Notes', `gone${i}.md`), '');
    mkdirSync(join(d, 'Notes', `dir${i}`));
    writeFileSync(join(d, 'Notes', `stay${i}.md`), '');
  }
  const a = vaultAdapter({ dir: d, folders: 'Notes', exclude: '', maxNotes: 50, maxEdges: 50, intervalMs: 1 });
  const r = await a.poll(onFirstEntry(() => gone.forEach((p) => rmSync(p, { recursive: true }))));
  assert.deepEqual(labels(r), Array.from({ length: 20 }, (_, i) => `stay${i}`).sort());
});

test('vault: none of the folders there (not mounted) fails the poll instead of reading as an empty vault', async (t) => {
  const d = mkdtempSync(join(tmpdir(), 'vault-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const cfg = { folders: 'Notes, Work', exclude: '', maxNotes: 50, maxEdges: 50, intervalMs: 1 };
  const signal = new AbortController().signal;
  const none = { message: 'vault: no VAULT_FOLDERS folder found' };
  await assert.rejects(vaultAdapter({ ...cfg, dir: d }).poll(signal), none);
  await assert.rejects(vaultAdapter({ ...cfg, dir: join(d, 'nope') }).poll(signal), none);
  mkdirSync(join(d, 'Work')); // there but empty: a real, empty vault
  assert.deepEqual(labels(await vaultAdapter({ ...cfg, dir: d }).poll(signal)), []);
});

test('vault: a note full of unclosed brackets is parsed quickly, and links around them still count', () => {
  const run = '['.repeat(512 * 1024);
  const start = performance.now();
  assert.deepEqual(wikilinks(`${run}\n[[[One]] [[a]b]] [[Two]]`), ['[one', 'two']);
  assert.ok(performance.now() - start < 2000);
});
