import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mapVault, parseExclude, vaultAdapter, wikilinks } from '../src/adapters/vault.ts';

const o = { folders: ['Knowledge', 'Hermes'], exclude: parseExclude('financ|health'), maxNotes: 50, maxEdges: 50 };

test('vault: wikilink parsing handles alias, heading, path, code and embeds', () => {
  const t = 'a [[One]] b [[Two|alias]] c [[Three#Head]] d [[dir/Four]] ![[Five]] `[[no]]`\n```\n[[nope]]\n```';
  assert.deepEqual(wikilinks(t), ['one', 'two', 'three', 'four', 'five']);
});

test('vault: an alias pipe escaped for a markdown table still links', () => {
  // String.raw: the note really holds `[[One\|first]]`, one backslash
  const t = String.raw`| [[One\|first]] | [[dir/Two#Head\|x]] ![[Three\|300]] |`;
  assert.deepEqual(wikilinks(t), ['one', 'two', 'three']);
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
