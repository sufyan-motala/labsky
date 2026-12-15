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
  events: '26cbc9e17b36',
  settled: '274ad9be4bff',
  spot: 'eb3dbcbec0bc',
  wpp: '35f1104bd0e4',
  refresh: '0e50a21620cf',
  belt: 'a964d29039d0',
  dust: 'e09e15d56aff',
};

test('universe: deterministic script reproduces the recorded buffer digests', () => {
  assert.deepEqual(run(), GOLDEN);
});
