// The vitals strip is one row per host. Where it is too narrow for "label bar value" in each column (phones, short
// landscape) the cells overprinted each other. The layout itself needs a browser, so this only pins the rules that
// prevent it: no bars when narrow, the strip never gets taller, and a long hostname (not a value) gives way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const css = read('style.css');

test('a narrow vitals strip drops the bars and stays one line per host', () => {
  assert.match(css, /#vitals\{[^}]*container-type:inline-size/);
  const narrow = /@container \(max-width:33em\)\{(.*?)\n\}/s.exec(css)?.[1] ?? '';
  assert.match(narrow, /#vitals s\{display:none\}/);
  assert.doesNotMatch(narrow, /flex-direction:column|flex-wrap/);
});

test('a long hostname is ellipsized instead of squeezing the values', () => {
  assert.match(css, /#vitals bdi\{overflow:hidden;text-overflow:ellipsis\}/);
  assert.match(read('hud.ts'), /minmax\(0,max-content\) repeat\([^`]*,minmax\(max-content,1fr\)\)/);
});
