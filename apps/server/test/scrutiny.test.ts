import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Entity } from '@labsky/model';
import {
  type ScrutinyDevice,
  type ScrutinySummary,
  diskEvents,
  mapScrutiny,
  scrutinyStatus,
} from '../src/adapters/scrutiny.ts';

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

/** An answer keyed by uuid, as Scrutiny sends it since 0.9. */
const answer = (...devices: Partial<ScrutinyDevice>[]): ScrutinySummary => ({
  success: true,
  data: {
    summary: Object.fromEntries(
      devices.map((d, i) => [
        d.scrutiny_uuid ?? `key-${i}`,
        { device: { wwn: '', device_status: 0, ...d }, smart: { collector_date: '2026-12-12T05:00:03Z' } },
      ]),
    ),
  },
});

test('scrutiny: a drive without a WWN is shown under its uuid, or else its serial', () => {
  const ents = mapScrutiny(
    answer(
      { scrutiny_uuid: 'UUID-1', serial_number: 'S1', device_name: 'nvme0', device_status: 1 },
      { scrutiny_uuid: 'uuid-2', model_name: 'QEMU HARDDISK' },
      { serial_number: 'S3' },
      { device_name: 'nothing to tell it by' },
    ),
    '',
  );
  assert.deepEqual(
    ents.map((e) => [e.id, e.label, e.status, e.keys]),
    [
      ['scrutiny:disk/s3', 's3', 'ok', ['disk:s3']],
      ['scrutiny:disk/uuid-1', 'nvme0', 'crit', ['disk:s1']],
      ['scrutiny:disk/uuid-2', 'QEMU HARDDISK', 'ok', []],
    ],
  );
});

test('scrutiny: drives sharing a WWN stay apart, so a failing one is not hidden', () => {
  const ents = mapScrutiny(
    answer(
      { scrutiny_uuid: 'u1', wwn: '0xAB', serial_number: 'S1', device_status: 1 },
      { scrutiny_uuid: 'u2', wwn: '0xab', serial_number: 'S2' },
      { scrutiny_uuid: 'u3', wwn: '0xcd', serial_number: 'S3' },
    ),
    '',
  );
  assert.deepEqual(
    ents.map((e) => [e.id, e.status, e.keys]),
    [
      ['scrutiny:disk/0xcd', 'ok', ['disk:0xcd', 'disk:s3']],
      ['scrutiny:disk/u1', 'crit', ['disk:s1']],
      ['scrutiny:disk/u2', 'ok', ['disk:s2']],
    ],
  );
});

test('scrutiny: a serial shared by two drives (USB docks) does not merge them', () => {
  const ents = mapScrutiny(
    answer(
      { scrutiny_uuid: 'u1', wwn: '0x01', serial_number: 'DOCK' },
      { scrutiny_uuid: 'u2', wwn: '0x02', serial_number: 'DOCK' },
      { scrutiny_uuid: 'u3', serial_number: 'DOCK' },
    ),
    '',
  );
  assert.deepEqual(
    ents.map((e) => [e.id, e.keys]),
    [
      ['scrutiny:disk/0x01', ['disk:0x01']],
      ['scrutiny:disk/0x02', ['disk:0x02']],
      ['scrutiny:disk/u3', []],
    ],
  );
});

test('scrutiny: the friendly name set in Scrutiny wins', () => {
  const [disk] = mapScrutiny(answer({ wwn: '0x01', device_name: 'sda', label: 'old', friendly_name: 'Backup' }), '');
  assert.equal(disk!.label, 'Backup');
});

test('scrutiny: one drive listed twice shows its newest reading; an archived twin does not count', () => {
  const twice = answer(
    { scrutiny_uuid: 'u1', wwn: '0x01', serial_number: 'S1', model_name: 'New name' },
    { scrutiny_uuid: 'u2', wwn: '0x01', serial_number: 'S1', model_name: 'Old name', device_status: 1 },
    { scrutiny_uuid: 'u3', wwn: '0x02', serial_number: 'S2' },
    { scrutiny_uuid: 'u4', wwn: '0x02', serial_number: 'S3', archived: true },
  );
  twice.data!.summary!.u2!.smart!.collector_date = '2026-01-01T00:00:00Z';
  assert.deepEqual(
    mapScrutiny(twice, '').map((e) => [e.id, e.label, e.status]),
    [
      ['scrutiny:disk/0x01', 'New name', 'ok'],
      ['scrutiny:disk/0x02', '0x02', 'ok'],
    ],
  );
});

test('scrutiny: drives that share ids in part all stay visible', () => {
  const shown = (...devices: Partial<ScrutinyDevice>[]) =>
    mapScrutiny(answer(...devices), '').map((e) => [e.id, e.status, e.keys]);
  assert.deepEqual(
    shown({ wwn: '0xaa', serial_number: 'S1' }, { wwn: '0xaa', device_status: 1 }),
    [
      ['scrutiny:disk/0xaa', 'crit', []],
      ['scrutiny:disk/0xaa/s1', 'ok', ['disk:s1']],
    ],
    'no uuid, one without a serial',
  );
  assert.deepEqual(
    shown(
      { scrutiny_uuid: 'u1', wwn: '0xaa', serial_number: 'S1' },
      { scrutiny_uuid: 'u2', wwn: '0xaa', serial_number: 'S1', device_status: 1 },
      { scrutiny_uuid: 'u3', wwn: '0xaa', serial_number: 'S2' },
    ),
    [
      ['scrutiny:disk/u2', 'crit', ['disk:s1']],
      ['scrutiny:disk/u3', 'ok', ['disk:s2']],
    ],
    'one listed twice next to another with its WWN',
  );
  assert.deepEqual(
    shown({ scrutiny_uuid: 'u1', wwn: '0xaa', serial_number: 'S1' }, { scrutiny_uuid: 'u2', serial_number: 'S1' }),
    [
      ['scrutiny:disk/0xaa', 'ok', ['disk:0xaa', 'disk:s1']],
      ['scrutiny:disk/u2', 'ok', []],
    ],
    'a listing without a WWN does not take the serial from the one with',
  );
});

test('scrutiny: readings of a deleted drive (all-zero uuid) are not a drive, and odd types do not throw', () => {
  const odd = { wwn: '', serial_number: 7, scrutiny_uuid: 9 } as unknown as ScrutinyDevice;
  const deleted = { scrutiny_uuid: '00000000-0000-0000-0000-000000000000' };
  assert.deepEqual(mapScrutiny(answer(deleted, odd), ''), []);
});

test('scrutiny: placeholder ids and equal reading times do not hide a failing drive', () => {
  const ids = { wwn: '0x01', serial_number: '0000' };
  const statuses = (...devices: Partial<ScrutinyDevice>[]) =>
    mapScrutiny(answer(...devices.map((d, i) => ({ ...ids, scrutiny_uuid: `u${i}`, ...d }))), '').map((e) => e.status);
  assert.deepEqual(statuses({ capacity: 1e12, device_status: 1 }, { capacity: 2e12 }), ['crit', 'ok']);
  assert.deepEqual(statuses({ device_status: 1 }, {}), ['crit']);
  assert.deepEqual(statuses({}, { device_status: 1 }), ['crit']);
});
