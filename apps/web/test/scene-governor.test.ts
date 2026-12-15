/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dustFor,
  govAction,
  ladderPixelRatio,
  ladderSamples,
  ladderSlow,
  nextLevel,
  slowThreshold,
  starsFor,
} from '../src/quality.ts';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('govAction: fixed ?q is stats only; a climb is refused while the tier-0 ladder has degraded', () => {
  assert.equal(govAction(null, 2, 0, true), 'none');
  assert.equal(govAction(3, 2, 0, false), 'none');
  assert.equal(govAction(3, 2, 0, true), 'apply');
  assert.equal(govAction(1, 2, 0, true), 'apply');
  assert.equal(govAction(1, 2, 2, true), 'apply'); // a drop is always fine
  assert.equal(govAction(1, 0, 1, true), 'sync');
  assert.equal(govAction(1, 0, 0, true), 'apply');
});

test('dust / stars thin out from ladder level 2', () => {
  assert.equal(dustFor(0), 1);
  assert.equal(dustFor(1), 1);
  assert.equal(dustFor(2), 0.5);
  assert.equal(dustFor(3), 0.5);
  assert.equal(starsFor(1), 1);
  assert.equal(starsFor(2), 0.6);
});

test('nextLevel: 0 -> 1 -> 2 -> 3 (while pr > 0.65), then nothing', () => {
  assert.equal(nextLevel(0, 1), 1);
  assert.equal(nextLevel(1, 1), 2);
  assert.equal(nextLevel(2, 1), 3);
  assert.equal(nextLevel(3, 0.9), 3);
  assert.equal(nextLevel(2, 0.65), -1);
  assert.equal(nextLevel(3, 0.6), -1);
});

test('ladderPixelRatio: 75 % of at most 1, never below 0.6', () => {
  assert.equal(ladderPixelRatio(2), 0.75);
  assert.equal(ladderPixelRatio(1), 0.75);
  assert.equal(ladderPixelRatio(0.7), 0.6);
});

test('ladderSamples: tier 0 only, ignores hitches, waits out the warm-up under the governor', () => {
  assert.equal(ladderSamples(true, 0, 16, false, 0, 0), true);
  assert.equal(ladderSamples(false, 0, 16, false, 0, 0), false);
  assert.equal(ladderSamples(true, 1, 16, false, 0, 0), false);
  assert.equal(ladderSamples(true, 0, 1000, false, 0, 0), false);
  assert.equal(ladderSamples(true, 0, 16, true, 19999, 9000), false);
  assert.equal(ladderSamples(true, 0, 16, true, 20001, 8000), false);
  assert.equal(ladderSamples(true, 0, 16, true, 20001, 8001), true);
});

test('ladderSlow looks at the 95th percentile', () => {
  const ok = Array.from({ length: 100 }, () => 16);
  assert.equal(ladderSlow(ok, 28), false);
  const mostlyOk = Array.from({ length: 100 }, (_, i) => (i < 94 ? 16 : 40)); // index 95 -> 40
  assert.equal(ladderSlow(mostlyOk, 28), true);
  const fewSlow = Array.from({ length: 100 }, (_, i) => (i < 96 ? 16 : 40)); // index 95 -> 16
  assert.equal(ladderSlow(fewSlow, 28), false);
});

test('slowThreshold: 28 ms floor, 25 % over a frame cap', () => {
  assert.equal(slowThreshold(0), 28);
  assert.equal(slowThreshold(60), 28);
  near(slowThreshold(30), 41.666666666666664);
  assert.equal(slowThreshold(20), 62.5);
});
