// The vitals strip is one row per host. Where it is too narrow for "label bar value" in each column (phones, short
// landscape) the cells overprinted each other. The layout itself needs a browser, so this works out the row width from
// the lengths in style.css (monospace: one letter = 0.602em) and checks who gives way: bars and gaps before a short
// hostname, a long hostname before the values, and no bars only where that column set really has no room for them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const css = read('style.css');
const CH = 0.602;

/** First capture of `re` in the stylesheet, as a number. */
function num(re: RegExp): number {
  const m = re.exec(css);
  assert.ok(m, `style.css has no ${re}`);
  return Number(m[1]);
}

const barMin = num(/#vitals s\{flex:1;min-width:([\d.]+)em/);
const valueCh = num(/#vitals em\{font-style:normal;min-width:([\d.]+)ch/);
const gapMin = num(/#vitals\{--g:[^}]*gap:\.3em clamp\(([\d.]+)em,\(100% - var\(--need\)\)\/var\(--n\),var\(--g\)\)/);

/** Row width in strip ems, without column gaps: 8-letter name, "cpu <bar> 100%" per value column, temperature. */
function content(values: number, temp: boolean): number {
  const name = 0.94 * (8 * (CH + 0.14) + 0.5 + 0.55);
  const caption = 0.9 * 3 * (CH + 0.08);
  const value = valueCh * CH;
  return name + values * (caption + 0.5 + barMin + 0.5 + value) + (temp ? value : 0);
}

const SETS = [
  { sel: '#vitals', values: 2, temp: false },
  { sel: '#vitals.temp', values: 2, temp: true },
  { sel: '#vitals.gpu', values: 3, temp: false },
  { sel: '#vitals.gpu.temp', values: 3, temp: true },
].map((s) => {
  const esc = s.sel.replaceAll('.', '\\.');
  return {
    ...s,
    gaps: num(new RegExp(`${esc}\\{(?:--g:[^;]*;)?--n:(\\d)`)),
    need: num(new RegExp(`${esc}\\{(?:--g:[^;]*;)?--n:\\d;--need:([\\d.]+)em`)),
    cutoff: num(new RegExp(`@container \\(max-width:([\\d.]+)em\\)\\{${esc} s\\{display:none\\}`)),
  };
});

for (const s of SETS)
  test(`${s.sel}: bars show exactly where the row fits, and gaps shrink before a short hostname`, () => {
    const row = content(s.values, s.temp);
    assert.equal(s.gaps, s.values + (s.temp ? 1 : 0));
    // The gap formula hands out what is left after --need, so --need must cover the row (and not much more).
    assert.ok(s.need >= row && s.need < row + 0.5, `--need ${s.need}em, row ${row.toFixed(2)}em`);
    // Just above the cutoff the row still fits; the cutoff is not higher than it has to be.
    const min = row + s.gaps * gapMin;
    assert.ok(Math.abs(s.cutoff - min) < 0.5, `cutoff ${s.cutoff}em, row with minimum gaps ${min.toFixed(2)}em`);
  });

test('cpu+mem hosts keep their bars on a phone and a small desktop', () => {
  // Strip widths measured in Chromium: 28.7em at 390x844, 30.8em at 1024x768.
  assert.ok(SETS[0].cutoff < 28.7);
  assert.ok(SETS[1].cutoff < 28.7);
});

test('the strip stays one line per host', () => {
  assert.match(css, /#vitals\{container-type:inline-size\}/);
  for (const rule of css.match(/@container .*/g) ?? []) assert.doesNotMatch(rule, /flex-direction:column|flex-wrap/);
});

test('a long hostname is ellipsized instead of squeezing the values', () => {
  assert.match(css, /#vitals bdi\{overflow:hidden;text-overflow:ellipsis\}/);
  assert.match(read('hud.ts'), /minmax\(0,max-content\) repeat\([^`]*,minmax\(max-content,1fr\)\)/);
});

test('the strip carries the column-set classes the cutoffs select on', () => {
  const hud = read('hud.ts');
  assert.match(hud, /el\.classList\.toggle\('gpu', v\.gpu\)/);
  assert.match(hud, /el\.classList\.toggle\('temp', v\.temp\)/);
});
