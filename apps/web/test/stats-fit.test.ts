/// <reference types="node" />
// The header stats stay on one line by hiding low-priority ones when the row overflows (Hud.fitStats). The row is
// right-aligned, and overflow on its left side is not part of scrollWidth: with a plain flex-end the fitter never saw
// it and "HOSTS" was cut off. A fake row with real arithmetic drives the fitter; the CSS half is pinned by a rule check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const GAP = 15;

class Stat {
  id: string;
  w: number;
  flags = new Set<string>();
  classList = {
    add: (n: string) => this.flags.add(n),
    remove: (n: string) => this.flags.delete(n),
    contains: (n: string) => this.flags.has(n),
  };
  constructor(id: string, w: number) {
    this.id = id;
    this.w = w;
  }
}

// Widths measured in Chromium at 844x390 with DEMO=1.
const all = [
  new Stat('st-hosts', 41),
  new Stat('st-work', 74),
  new Stat('st-alerts', 49),
  new Stat('st-wan', 176),
  new Stat('st-dl', 79),
  new Stat('st-streams', 57),
  new Stat('st-power', 74),
  new Stat('st-agent', 122),
];
const shown = () => all.filter((s) => !s.flags.has('fit') && !s.flags.has('hide'));
const row = {
  children: all,
  textContent: 'stats',
  clientWidth: 0,
  get scrollWidth() {
    const need = shown().reduce((a, s) => a + s.w, 0) + GAP * (shown().length - 1);
    return Math.max(this.clientWidth, need);
  },
};

const g = globalThis as unknown as Record<string, unknown>;
g.document = { getElementById: (id: string) => (id === 'stats' ? row : all.find((s) => s.id === id)) };
g.innerWidth = 844;
const { Hud } = await import('../src/hud.ts');
const fitStats = (Hud.prototype as unknown as { fitStats(this: { fitSig: string }): void }).fitStats;

function fit(width: number): string[] {
  row.clientWidth = width;
  fitStats.call({ fitSig: '' });
  return shown().map((s) => s.id.slice(3));
}

test('everything shows when it fits, and comes back when there is room again', () => {
  const every = ['hosts', 'work', 'alerts', 'wan', 'dl', 'streams', 'power', 'agent'];
  assert.deepEqual(fit(940), every);
  fit(292);
  assert.deepEqual(fit(940), every);
});

test('a phone in landscape drops the low-priority stats, not the hosts', () => {
  assert.deepEqual(fit(535), ['hosts', 'work', 'alerts', 'wan', 'agent']);
});

test('the narrowest phones drop the agent last; hosts, workloads and alerts always stay whole', () => {
  assert.deepEqual(fit(320), ['hosts', 'work', 'alerts']);
  assert.ok(row.scrollWidth <= row.clientWidth);
});

test('the right-aligned row overflows on the side scrollWidth counts', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  assert.match(css, /^#stats\{[^}]*justify-content:safe flex-end[;}]/m);
});

// #stats and, beside the chip, #sources have flex base 0, so both fit the first line: the sources and the chip moved up
// next to the stats, which lost their room (at 1920 px five were hidden). Only a full-width item between them breaks it.
test('the frame-rate chip and the sources line start a second header row', () => {
  const css = readFileSync(new URL('../src/overlay.ts', import.meta.url), 'utf8');
  const style = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  const brk = /^#top\.has-fps::after\{content:"";order:(\d+);flex:0 0 100%\}/m.exec(css);
  assert.ok(brk, 'a full-width break is needed');
  const sources = Number(/^#sources\{order:(\d+)/m.exec(style)?.[1]);
  const chip = Number(/^#top #st-fps\{order:(\d+)/m.exec(css)?.[1]);
  assert.ok(Number(brk[1]) < sources && sources < chip, 'break, then sources, then chip');
});
