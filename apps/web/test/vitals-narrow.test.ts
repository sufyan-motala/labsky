// The vitals strip is one row per host; where it is too narrow for "label bar value" in each column the cells
// overprinted each other (phones, short landscape). CSS only, so this pins the rule; the layout needs a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');

test('a narrow vitals strip drops the bars and stacks label over value', () => {
  assert.match(css, /#vitals\{[^}]*container-type:inline-size/);
  const narrow = /@container \(max-width:33em\)\{(.*?)\n\}/s.exec(css)?.[1] ?? '';
  assert.match(narrow, /#vitals s\{display:none\}/);
  assert.match(narrow, /#vitals span\{[^}]*flex-direction:column/);
  assert.match(narrow, /#vitals em\{[^}]*min-width:0/);
});
