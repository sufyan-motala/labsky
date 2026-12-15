/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CSS_COLORS, SCENE_STATUS, applyPaletteVars } from '../src/scene/palette-hex.ts';
import { AGENT_C } from '../src/scene/palette.ts';
import { STATUS } from '../src/scene/util.ts';

const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');

test('style.css :root fallbacks equal the palette (first paint unchanged)', () => {
  for (const [k, v] of Object.entries(CSS_COLORS)) {
    const m = css.match(new RegExp(`--${k}:(#[0-9a-f]{6})`));
    assert.ok(m, `--${k} missing in :root`);
    assert.equal(m[1], v, `--${k}`);
  }
});

test('applyPaletteVars writes every shared var, and none that .tv overrides', () => {
  const set: Record<string, string> = {};
  applyPaletteVars({
    style: {
      setProperty: (k: string, v: string) => {
        set[k] = v;
      },
    },
  } as unknown as HTMLElement);
  assert.equal(set['--ok'], '#5fe0a8');
  assert.equal(set['--crit'], '#ff4d5e');
  assert.equal(Object.keys(set).length, Object.keys(CSS_COLORS).length);
  for (const k of ['--fg', '--dim', '--label', '--pill', '--line']) assert.equal(set[k], undefined);
});

test('scene colours come from the palette and keep their values', () => {
  assert.equal(STATUS.warn.getHexString(), SCENE_STATUS.warn.slice(1));
  assert.equal(STATUS.crit.getHexString(), 'ff4d5e');
  assert.equal(AGENT_C.getHexString(), 'c4b2ff');
});

test('warn / crit are one colour: the scene tints equal the HUD values and the stylesheet fallbacks', () => {
  assert.equal(SCENE_STATUS.warn, CSS_COLORS.warn);
  assert.equal(SCENE_STATUS.crit, CSS_COLORS.crit);
  assert.equal(STATUS.warn.getHexString(), 'ffb547');
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  assert.ok(css.includes('--warn:' + CSS_COLORS.warn));
  assert.ok(css.includes('--crit:' + CSS_COLORS.crit));
});
