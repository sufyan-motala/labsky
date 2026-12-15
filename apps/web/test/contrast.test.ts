/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CSS_COLORS, SCENE_STATUS } from '../src/scene/palette-hex.ts';
import { MAX_LABELS, LabelPlacer } from '../src/scene/placer.ts';

type RGB = [number, number, number];
const hex = (s: string): RGB => [1, 3, 5].map((i) => Number.parseInt(s.slice(i, i + 2), 16)) as RGB;
const lin = (c: number): number => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = (c: RGB): number => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
function ratio(a: RGB, b: RGB): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
const over = (c: RGB, a: number, base: RGB): RGB => [0, 1, 2].map((i) => c[i] * a + base[i] * (1 - a)) as RGB;

test('--faint reaches 4.5:1 on the page background and on the brightest stage glow', () => {
  const bg = hex(CSS_COLORS.bg);
  // style.css #stage: a blue and a violet radial glow over --bg (peak alphas .22 and .10).
  const glow = over([110, 60, 160], 0.1, over([40, 70, 140], 0.22, bg));
  const faint = hex(CSS_COLORS.faint);
  assert.ok(ratio(faint, bg) >= 4.5, `on bg: ${ratio(faint, bg)}`);
  assert.ok(ratio(faint, glow) >= 4.5, `on glow: ${ratio(faint, glow)}`);
});

test('style.css :root --faint fallback matches the shared palette', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  assert.equal(/--faint:(#[0-9a-f]{6})/i.exec(css)?.[1], CSS_COLORS.faint);
  assert.ok(SCENE_STATUS.down);
});

test('index.html: landmarks and a quiet log', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<main /);
  assert.match(html, /<header /);
  assert.match(html, /<aside id="term"/);
  assert.match(html, /id="log" role="log" aria-live="off"/);
  assert.doesNotMatch(html, /aria-live="polite"/);
});

test('placer refuses the label past MAX_LABELS (HUD.tag must then create no element)', () => {
  const P = new LabelPlacer();
  for (let i = 0; i < MAX_LABELS; i++) assert.equal(P.add(1), i);
  assert.equal(P.add(1), -1);
  assert.equal(P.count, MAX_LABELS);
});
