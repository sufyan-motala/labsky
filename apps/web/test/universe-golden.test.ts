// Regression net for the Universe split: the per-frame output buffers of a fixed script must not change.
// Digests were recorded from the pre-split universe.ts. If you change visuals ON PURPOSE, re-record them
// (print run() and paste); a refactor must never need to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './universe-golden.ts';

const GOLDEN: Record<string, string> = {
  layout: 'c947fa35a4a9',
  idle: 'eee0b9186b2f',
  events: 'ea186cd61490',
  settled: 'a417b5f5cf91',
  spot: '73e5aedd9c9f',
  wpp: 'f289023d0c74',
  refresh: '38fa15c1f98a',
  belt: 'e6e11940acbf',
  dust: 'e09e15d56aff',
};

test('universe: deterministic script reproduces the recorded buffer digests', () => {
  assert.deepEqual(run(), GOLDEN);
});
