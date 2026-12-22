import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtBitRate, fmtBytes } from '../src/adapters/util.ts';

test('fmtBytes: plain values', () => {
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(1023), '1023 B');
  assert.equal(fmtBytes(1024), '1.0 KB');
  assert.equal(fmtBytes(4509715660), '4.2 GB');
  assert.equal(fmtBytes(2e12, 1000), '2.0 TB');
});

test('fmtBytes: rolls over when the printed digits reach the next unit', () => {
  assert.equal(fmtBytes(1048575), '1.0 MB'); // was "1024 KB"
  assert.equal(fmtBytes(1024 ** 3 - 1), '1.0 GB');
  assert.equal(fmtBytes(999_999_999_999, 1000), '1.0 TB'); // was "1000 GB"
  assert.equal(fmtBytes(1024 ** 5 * 2000), '2000 PB'); // top unit: no further rollover
});

test('fmtBytes: never prints "10.0" (one decimal below 10 only)', () => {
  assert.equal(fmtBytes(9.97 * 1024), '10 KB'); // was "10.0 KB"
  assert.equal(fmtBytes(9.9 * 1024), '9.9 KB');
});

test('fmtBitRate: plain values and rollover', () => {
  assert.equal(fmtBitRate(1_250_000), '10 Mb/s');
  assert.equal(fmtBitRate(100), '800 b/s');
  assert.equal(fmtBitRate(124_999), '1.0 Mb/s'); // 999.992 kb: was "1000 kb/s"
  assert.equal(fmtBitRate(124.9999), '1.0 kb/s'); // 999.9992 b: was "1000 b/s"
});
