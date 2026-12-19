// Re-recorded again for afterglow (embers from agent events): events/settled/spot/wpp/refresh moved; layout, idle, belt, dust did not.
// Digests re-recorded deliberately for activity glow + link heat: layout/idle/belt/dust (calm sky) are unchanged; events onward moved.
// Regression net for the Universe split: the per-frame output buffers of a fixed script must not change.
// Digests were recorded from the pre-split universe.ts. If you change visuals ON PURPOSE, re-record them
// (print run() and paste); a refactor must never need to. Re-recorded once for subagent-tinted comets and beams
// (events, settled, spot, wpp, refresh); layout, idle, belt and dust are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './universe-golden.ts';

const GOLDEN: Record<string, string> = {
  layout: 'c947fa35a4a9',
  idle: 'a45ac64eb46b',
  events: '27d17b63136f',
  settled: '5ccd7238fbdf',
  spot: '512c9e4993c8',
  wpp: '9d17b8d77de0',
  refresh: '646b5939d46d',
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
  events: '62caf62175b2',
  settled: 'bf08c5bbfe61',
  spot: '1296ccc965c0',
  wpp: '8d89001446bd',
  refresh: 'cba97823581e',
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
