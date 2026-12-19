// Re-recorded for the meteor shower (blocked DNS): idle and everything after moved; layout, belt, dust did not.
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
  idle: 'fd88ab51e3fc',
  events: 'c9771a169f94',
  settled: 'c862c41f5a94',
  spot: '0f2659d7e3bf',
  wpp: '38ee63b21489',
  refresh: '93bd92340a85',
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
  events: 'f61a9835d0f9',
  settled: '7062cd7d5ac6',
  spot: '17fd14393c1f',
  wpp: '3ed796b21098',
  refresh: 'e0747f4dd9d4',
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
