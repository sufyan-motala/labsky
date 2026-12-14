/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtBitRate, fmtBytes, fmtRate } from '../src/hud.ts';

test('byte formatting: card keeps one decimal below 100, header (short) drops it from 10', () => {
  assert.equal(fmtBytes(512), '512 B');
  assert.equal(fmtBytes(11 * 1024), '11.0 KB');
  assert.equal(fmtBytes(11 * 1024, true), '11 KB');
  assert.equal(fmtBytes(7.8 * 1024, true), '7.8 KB');
  assert.equal(fmtRate(2.5 * 1024 * 1024), '2.5 MB/s');
  assert.equal(fmtBitRate(1_250_000), '10.0 Mb/s');
  assert.equal(fmtBitRate(1_250_000, true), '10 Mb/s');
  assert.equal(fmtBitRate(5_000), '40.0 Kb/s');
  assert.equal(fmtBitRate(0), '0 b/s');
  assert.equal(fmtBitRate(125_000_000), '1.0 Gb/s');
});
