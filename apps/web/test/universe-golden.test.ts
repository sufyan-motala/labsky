// Re-recorded for the meteor shower (blocked DNS): idle and everything after moved; layout, belt, dust did not.
// Re-recorded again for afterglow (embers from agent events): events/settled/spot/wpp/refresh moved; layout, idle, belt, dust did not.
// Digests re-recorded deliberately for activity glow + link heat: layout/idle/belt/dust (calm sky) are unchanged; events onward moved.
// Regression net for the Universe split: the per-frame output buffers of a fixed script must not change.
// Digests were recorded from the pre-split universe.ts. If you change visuals ON PURPOSE, re-record them
// (print run() and paste); a refactor must never need to. Re-recorded once for subagent-tinted comets and beams
// (events, settled, spot, wpp, refresh); layout, idle, belt and dust are unchanged.
// Re-recorded for one speed per moon shell (moon omega): layout and everything after it moved; belt, dust did not.
// Re-recorded for whole turns per shader-clock wrap: disk omega moved by < 0.00005 rad/s, and only the disks with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './universe-golden.ts';

const GOLDEN: Record<string, string> = {
  layout: 'a01938bb2447',
  idle: '9a2fadb9028f',
  events: 'bb120593f1e3',
  settled: '4b93e62ad68d',
  spot: '715438f417a3',
  wpp: 'dd4ccf843bb1',
  refresh: '515bcbf6efb0',
  belt: 'a964d29039d0',
  dust: 'e09e15d56aff',
};

test('universe: deterministic script reproduces the recorded buffer digests', () => {
  assert.deepEqual(run(), GOLDEN);
});

// NEUTRAL RULE for afterglow: with the effect off (?afterglow=0) no body ever holds heat, so the whole script must
// reproduce the digests recorded BEFORE afterglow existed, byte for byte, events included.
const PRE_AFTERGLOW: Record<string, string> = {
  ...GOLDEN,
  events: '4fe2d3582b64',
  settled: 'ee2022f25740',
  spot: '066044dee140',
  wpp: '0f8d5cde2fa9',
  refresh: 'edb86235ff38',
};

test('afterglow: zero heat is byte-identical to the pre-afterglow output', () => {
  const g = globalThis as unknown as { location?: unknown };
  g.location = { search: '?afterglow=0' };
  try {
    assert.deepEqual(run(), PRE_AFTERGLOW);
  } finally {
    delete g.location;
  }
});
