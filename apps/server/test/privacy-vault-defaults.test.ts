// The default VAULT_EXCLUDE is a privacy guard: with no env set, notes on these subjects must never reach the wall.
// The words are spelled out here on purpose, so dropping one from config.ts fails a test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseExclude } from '../src/adapters/vault.ts';

const PRIVATE = [
  'financ',
  'bank',
  'tax',
  'health',
  'invest',
  'crypto',
  'career',
  'interview',
  'travel',
  'garmin',
  'private',
  'secret',
  'password',
  'medical',
  'salary',
  'journal',
  'imessage',
  'imsg',
  'message',
  'marathon',
  'entry-level',
  'job',
  'resume',
  'android',
];

test('vault: the default exclude hides every private subject, in a file or folder name, in any case', async () => {
  const saved = process.env.VAULT_EXCLUDE;
  delete process.env.VAULT_EXCLUDE;
  try {
    const url = `${new URL('../src/config.ts', import.meta.url).href}?vault-defaults`;
    const { config } = (await import(url)) as typeof import('../src/config.ts');
    const exclude = parseExclude(config.vault.exclude);
    for (const word of PRIVATE) {
      assert.equal(exclude?.test(`Knowledge/my ${word} notes.md`), true, word);
      assert.equal(exclude?.test(`Knowledge/${word.toUpperCase()}/a.md`), true, `${word} folder`);
    }
    assert.equal(exclude?.test('Knowledge/gardening.md'), false);
  } finally {
    if (saved !== undefined) process.env.VAULT_EXCLUDE = saved;
  }
});
