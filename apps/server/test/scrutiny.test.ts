import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Entity } from '@labsky/model';
import { type ScrutinySummary, diskEvents, mapScrutiny, scrutinyStatus } from '../src/adapters/scrutiny.ts';

const summary = JSON.parse(
  readFileSync(new URL('./fixtures/scrutiny/summary.json', import.meta.url), 'utf8'),
) as ScrutinySummary;

test('scrutiny: device_status bit flags', () => {
  assert.equal(scrutinyStatus(0), 'ok');
  assert.equal(scrutinyStatus(1), 'crit', 'failed SMART');
  assert.equal(scrutinyStatus(2), 'crit', 'failed Scrutiny thresholds');
  assert.equal(scrutinyStatus(3), 'crit');
  assert.equal(scrutinyStatus(8), 'ok', 'passed thanks to a user override');
});

test('scrutiny: devices become disks on the configured host', () => {
  const ents = mapScrutiny(summary, 'big-box');
  const by = new Map<string, Entity>(ents.map((e) => [e.id, e]));
  assert.equal(ents.length, 6, 'archived devices are skipped');
  const sdc = by.get('scrutiny:disk/0x5000c500aaaa0001')!;
  assert.equal(sdc.kind, 'disk');
  assert.equal(sdc.label, 'sdc');
  assert.equal(sdc.status, 'ok');
  assert.equal(sdc.source, 'scrutiny');
  assert.equal(sdc.category, 'storage');
  assert.equal(sdc.parent, 'key:host:big-box');
  assert.deepEqual(sdc.keys, ['disk:0x5000c500aaaa0001', 'disk:serial0001']);
  assert.deepEqual(sdc.metrics, { temp: 30, size: 4000787030016, uptime: 44615 * 3600 });
  assert.equal(
    sdc.detail,
    'ST4000DM004-2CV104 · 4.0 TB · 5425 rpm',
    'drive sizes in decimal units, as printed on the label',
  );
  assert.equal(by.get('scrutiny:disk/0x0000000000000001')!.detail, 'WDS100T3X0C-00SJG0 · 1.0 TB · NVMe');

  const parity = by.get('scrutiny:disk/0x5000c500aaaa0004')!;
  assert.equal(parity.label, 'parity', 'a user label in Scrutiny wins');
  assert.equal(parity.parent, 'key:host:nas', 'host_id (domain stripped) beats the default host');
  assert.equal(parity.status, 'crit');
  assert.match(parity.detail!, /failed SMART/);
  assert.match(by.get('scrutiny:disk/0x5000c500aaaa0005')!.detail!, /failed Scrutiny/);

  const noSmart = by.get('scrutiny:disk/0x5000c500aaaa0007')!;
  assert.equal(noSmart.label, 'WDC WD80EFZX', 'no device name: model');
  assert.equal(noSmart.status, 'unknown', 'never collected');
  assert.deepEqual(noSmart.metrics, { size: 4000787030016 });
});

test('scrutiny: no host_id and no SCRUTINY_HOST -> no parent (free-floating)', () => {
  const ents = mapScrutiny(summary, '');
  assert.equal(ents.find((e) => e.id.endsWith('0001'))!.parent, undefined);
  assert.equal(ents.find((e) => e.id.endsWith('0004'))!.parent, 'key:host:nas');
});

test('scrutiny: events only when a disk starts or stops failing', () => {
  const ents = mapScrutiny(summary, 'h');
  assert.deepEqual(diskEvents(undefined, ents), [], 'first poll is the baseline');
  const prev = new Map(ents.map((e) => [e.id, 'ok' as const]));
  const evs = diskEvents(prev, ents);
  assert.deepEqual(
    evs.map((e) => [e.level, e.text, e.target]),
    [
      ['crit', 'disk parity failed SMART', 'scrutiny:disk/0x5000c500aaaa0004'],
      ['crit', 'disk sde failed Scrutiny thresholds', 'scrutiny:disk/0x5000c500aaaa0005'],
    ],
  );
  const healed = new Map(ents.map((e) => [e.id, e.id.endsWith('0004') ? ('crit' as const) : e.status]));
  const fixed = ents.map((e) => (e.id.endsWith('0004') ? { ...e, status: 'ok' as const } : e));
  assert.deepEqual(
    diskEvents(healed, fixed).map((e) => e.text),
    ['disk parity passes again'],
  );
});
