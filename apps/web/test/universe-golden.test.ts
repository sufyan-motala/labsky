// Regression net for the Universe split: the per-frame output buffers of a fixed script must not change.
// Digests were recorded from the pre-split universe.ts. If you change visuals ON PURPOSE, re-record them
// (print run() and paste); a refactor must never need to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './universe-golden.ts';

const GOLDEN: Record<string, string> = {
  layout: 'c947fa35a4a9',
  idle: 'a45ac64eb46b',
  events: '35bc3f8a526e',
  settled: 'e159cd0a29e6',
  spot: '8e3574fa4a43',
  wpp: '2a051b0390c6',
  refresh: '0e0a17c59a9d',
  belt: 'a964d29039d0',
  dust: 'e09e15d56aff',
};

test('universe: deterministic script reproduces the recorded buffer digests', () => {
  assert.deepEqual(run(), GOLDEN);
});
