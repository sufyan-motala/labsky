/// <reference types="node" />
// format.ts: what the HUD prints. Each threshold is probed on both sides so flipping a comparison (>= vs >, the unit
// base, the short/long decimal cut-off) fails a test; boundary values that round up must land in the next unit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fmtBitRate,
  fmtBytes,
  fmtDur,
  fmtLatency,
  fmtRate,
  fmtWatts,
  formats,
  hm,
  hms,
  zoneAbbr,
} from '../src/format.ts';

const KB = 1024;
const MB = KB * KB;

test('fmtBytes: base 1024, unit ladder B..PB, 0 decimals in B', () => {
  assert.equal(fmtBytes(0), '0 B');
  assert.equal(fmtBytes(1), '1 B');
  assert.equal(fmtBytes(1023), '1023 B');
  assert.equal(fmtBytes(1024), '1.0 KB'); // >= not >: exactly one KB is KB
  assert.equal(fmtBytes(1000), '1000 B'); // base is 1024, not 1000
  assert.equal(fmtBytes(1.5 * MB), '1.5 MB');
  assert.equal(fmtBytes(3 * MB * KB), '3.0 GB');
  assert.equal(fmtBytes(2 * MB * MB), '2.0 TB');
  assert.equal(fmtBytes(5 * MB * MB * KB), '5.0 PB');
  // PB is the last unit: it keeps counting instead of running off the end of the list
  assert.equal(fmtBytes(2048 * MB * MB * KB), '2048 PB');
  assert.equal(fmtBytes(12.34), '12 B'); // bytes never show decimals
});

test('fmtBytes: one decimal below 100 (long) / below 10 (short), none from there', () => {
  assert.equal(fmtBytes(99.9 * KB), '99.9 KB');
  assert.equal(fmtBytes(100 * KB), '100 KB');
  assert.equal(fmtBytes(9.9 * KB, true), '9.9 KB');
  assert.equal(fmtBytes(10 * KB, true), '10 KB');
  assert.equal(fmtBytes(10 * KB), '10.0 KB'); // the long form keeps the decimal from 10 to 100
  assert.equal(fmtBytes(512, true), '512 B');
});

test('fmtBytes: a value that rounds up to the next threshold is printed as the rounded value would be', () => {
  // 1023.96 KB is not "1024 KB": it is (just under) 1.0 MB
  assert.equal(fmtBytes(1023.96 * KB), '1.0 MB');
  assert.equal(fmtBytes(1023.6), '1.0 KB');
  assert.equal(fmtBytes(1023.4), '1023 B');
  // 99.96 KB rounds to 100: no "100.0 KB" next to "100 KB"
  assert.equal(fmtBytes(99.96 * KB), '100 KB');
  assert.equal(fmtBytes(9.96 * KB, true), '10 KB');
  assert.equal(fmtBytes(9.94 * KB, true), '9.9 KB');
  // the last unit has nowhere to roll to
  assert.equal(fmtBytes(1023.96 * MB * MB * KB), '1024 PB');
});

test('fmtRate: bytes with "/s"', () => {
  assert.equal(fmtRate(0), '0 B/s');
  assert.equal(fmtRate(2.5 * MB), '2.5 MB/s');
  assert.equal(fmtRate(1023.96 * KB), '1.0 MB/s');
});

test('fmtBitRate: bytes in, bits out, decimal (1000) prefixes', () => {
  assert.equal(fmtBitRate(0), '0 b/s');
  assert.equal(fmtBitRate(1), '8 b/s');
  assert.equal(fmtBitRate(124), '992 b/s');
  assert.equal(fmtBitRate(125), '1.0 kb/s'); // 1000 bits exactly: >= not >
  assert.equal(fmtBitRate(128), '1.0 kb/s'); // 1024 bits: base is 1000, not 1024
  assert.equal(fmtBitRate(1_250_000), '10.0 Mb/s');
  assert.equal(fmtBitRate(1_250_000, true), '10 Mb/s');
  assert.equal(fmtBitRate(12_375), '99.0 kb/s');
  assert.equal(fmtBitRate(12_500), '100 kb/s');
  assert.equal(fmtBitRate(125_000_000), '1.0 Gb/s');
  assert.equal(fmtBitRate(125e9), '1.0 Tb/s');
  assert.equal(fmtBitRate(125e12), '1000 Tb/s'); // Tb is the last unit
  assert.equal(fmtBitRate(1_237_500, true), '9.9 Mb/s');
});

test('fmtBitRate: rounding into the next unit / precision', () => {
  // 999.6 kb/s prints as 1.0 Mb/s, never "1000 kb/s"
  assert.equal(fmtBitRate(124_950), '1.0 Mb/s');
  assert.equal(fmtBitRate(124.95), '1.0 kb/s');
  assert.equal(fmtBitRate(12_495), '100 kb/s'); // 99.96 kb -> "100", not "100.0"
  assert.equal(fmtBitRate(1_249_500, true), '10 Mb/s'); // 9.996 Mb short -> "10", not "10.0"
});

test('fmtWatts: W below 1 kW, one decimal to 10 kW, none above', () => {
  assert.equal(fmtWatts(0), '0 W');
  assert.equal(fmtWatts(0.4), '0 W');
  assert.equal(fmtWatts(12.5), '13 W');
  assert.equal(fmtWatts(999), '999 W');
  assert.equal(fmtWatts(1000), '1.0 kW');
  assert.equal(fmtWatts(1550), '1.6 kW');
  assert.equal(fmtWatts(9900), '9.9 kW');
  assert.equal(fmtWatts(10000), '10 kW');
  assert.equal(fmtWatts(123456), '123 kW');
  // rounding into the next unit / precision
  assert.equal(fmtWatts(999.6), '1.0 kW');
  assert.equal(fmtWatts(999.4), '999 W');
  assert.equal(fmtWatts(9960), '10 kW');
});

test('fmtDur: minutes, then hours+minutes, then days+hours (floored, never rounded up)', () => {
  assert.equal(fmtDur(0), '0m');
  assert.equal(fmtDur(59), '0m');
  assert.equal(fmtDur(60), '1m');
  assert.equal(fmtDur(3599), '59m');
  assert.equal(fmtDur(3600), '1h 0m');
  assert.equal(fmtDur(3600 + 59 * 60 + 59), '1h 59m');
  assert.equal(fmtDur(86399), '23h 59m');
  assert.equal(fmtDur(86400), '1d 0h');
  assert.equal(fmtDur(2 * 86400 + 5 * 3600 + 59 * 60), '2d 5h');
  assert.equal(fmtDur(400 * 86400), '400d 0h');
});

test('fmtLatency: seconds by contract, values above 30 taken as ms', () => {
  assert.equal(fmtLatency(0), '0 ms');
  assert.equal(fmtLatency(0.0123), '12 ms');
  assert.equal(fmtLatency(0.5), '500 ms');
  assert.equal(fmtLatency(1), '1.0 s');
  assert.equal(fmtLatency(2.345), '2.3 s');
  assert.equal(fmtLatency(30), '30.0 s'); // 30 is still seconds (> not >=)
  assert.equal(fmtLatency(31), '31 ms'); // a sloppy adapter's milliseconds
  assert.equal(fmtLatency(999), '999 ms');
  assert.equal(fmtLatency(1000), '1.0 s');
  assert.equal(fmtLatency(1500), '1.5 s');
  // rounding into the next unit
  assert.equal(fmtLatency(0.9996), '1.0 s');
  assert.equal(fmtLatency(999.6), '1.0 s');
  assert.equal(fmtLatency(0.9994), '999 ms');
});

test('formatters never throw on hostile numbers and always return text', () => {
  for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -1e9, 1e300, Number.MAX_VALUE])
    for (const f of [fmtBytes, fmtRate, fmtBitRate, fmtWatts, fmtDur, fmtLatency])
      assert.equal(typeof f(v), 'string', `${f.name}(${v})`);
  // huge but finite values stay in the last unit instead of running off the end of the unit list
  assert.match(fmtBytes(1e300), / PB$/);
  assert.match(fmtBitRate(1e300), / Tb\/s$/);
});

test('clock: 12-hour times in the server zone, abbreviation follows DST', () => {
  const t = Date.UTC(2026, 0, 15, 13, 5, 9);
  formats('UTC');
  assert.equal(hms(t), '1:05:09 PM');
  assert.equal(hm(t), '1:05 PM');
  assert.equal(zoneAbbr(t), 'UTC');
  assert.equal(hm(Date.UTC(2026, 0, 15, 0, 0)), '12:00 AM');
  formats('America/New_York');
  assert.equal(hm(t), '8:05 AM');
  assert.equal(zoneAbbr(t), 'EST');
  assert.equal(zoneAbbr(Date.UTC(2026, 6, 15, 12)), 'EDT');
  formats('America/New_York'); // same zone again: cached, still correct
  assert.equal(hms(t), '8:05:09 AM');
  formats('UTC'); // and switching back really switches
  assert.equal(hm(t), '1:05 PM');
});

test('clock: an unknown zone name falls back to the local zone instead of throwing', () => {
  const t = Date.UTC(2026, 0, 15, 13, 5, 9);
  const opts = { hour12: true, hour: 'numeric', minute: '2-digit' } as const;
  const local = new Intl.DateTimeFormat('en-US', opts).format(t);
  // start from a zone whose time differs from the local one, so a kept (stale) formatter would be caught
  const other = ['Pacific/Kiritimati', 'Etc/GMT+12'].find(
    (z) => new Intl.DateTimeFormat('en-US', { ...opts, timeZone: z }).format(t) !== local,
  )!;
  formats(other);
  assert.notEqual(hm(t), local);
  assert.doesNotThrow(() => formats('Not/AZone'));
  assert.equal(hm(t), local);
  formats('UTC'); // a valid zone after the fallback is honoured again
  assert.equal(zoneAbbr(t), 'UTC');
  formats('');
  assert.equal(hm(t), local);
});
