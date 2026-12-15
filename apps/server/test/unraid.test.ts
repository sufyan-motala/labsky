import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mapUnraid } from '../src/adapters/unraid.ts';
import type { UnraidArrayData } from '../src/adapters/unraid.ts';

const load = (): UnraidArrayData =>
  JSON.parse(readFileSync(new URL('./fixtures/unraid-array.json', import.meta.url), 'utf8'));
const byId = (r: ReturnType<typeof mapUnraid>, id: string) => r.entities.find((e) => e.id === id)!;

test('unraid: weak host with array metrics and disks as children', () => {
  const r = mapUnraid(load());
  const host = byId(r, 'unraid:host/tower');
  assert.equal(host.kind, 'host');
  assert.equal(host.weak, true);
  assert.deepEqual(host.keys, ['host:tower']);
  assert.equal(host.status, 'ok');
  assert.ok(Math.abs(host.metrics!.arrayUsedPct - 10.46) < 0.1);
  assert.ok(host.metrics!.cacheUsedPct > 13 && host.metrics!.cacheUsedPct < 14);
  const disks = r.entities.filter((e) => e.kind === 'disk');
  assert.equal(disks.length, 3);
  for (const d of disks) {
    assert.equal(d.parent, 'unraid:host/tower');
    assert.match(d.id, /^unraid:disk\//);
    assert.equal(d.status, 'ok');
  }
  assert.deepEqual(byId(r, 'unraid:disk/disk1').keys, ['disk:serial0001']);
  assert.equal(byId(r, 'unraid:disk/disk1').metrics!.size, 3907018532 * 1024);
});

test('unraid: disabled disk is crit, host only warns', () => {
  const d = load();
  d.array!.disks![0].status = 'DISK_DSBL';
  const r = mapUnraid(d);
  assert.equal(byId(r, 'unraid:disk/disk1').status, 'crit');
  assert.equal(byId(r, 'unraid:host/tower').status, 'warn');
});

test('unraid: warm temp warns, hot NVMe threshold is higher', () => {
  const d = load();
  d.array!.disks![0].temp = 55;
  d.array!.caches![0].temp = 60;
  const r = mapUnraid(d);
  assert.equal(byId(r, 'unraid:disk/disk1').status, 'warn');
  assert.equal(byId(r, 'unraid:disk/cache').status, 'ok');
});

test('unraid: spun-down disk has no temp metric; empty slot is skipped', () => {
  const d = load();
  d.array!.disks![0].temp = null;
  d.array!.disks!.push({ name: 'disk2', status: 'DISK_NP' });
  const r = mapUnraid(d);
  assert.equal('temp' in byId(r, 'unraid:disk/disk1').metrics!, false);
  assert.equal(
    r.entities.some((e) => e.id === 'unraid:disk/disk2'),
    false,
  );
});

test('unraid: running parity check stays ok with detail and progress', () => {
  const d = load();
  d.array!.parityCheckStatus = { status: 'RUNNING', running: true, progress: 42, errors: 0 };
  const host = byId(mapUnraid(d), 'unraid:host/tower');
  assert.equal(host.status, 'ok');
  assert.match(host.detail!, /parity check running 42%/);
  assert.equal(host.metrics!.parityProgress, 0.42);
});

test('unraid: stopped array warns; VMs map to stacks', () => {
  const d = load();
  d.array!.state = 'STOPPED';
  const r = mapUnraid(d, [
    { id: 'vm-1', name: 'win', state: 'RUNNING' },
    { id: 'vm-2', name: 'old', state: 'SHUTOFF' },
  ]);
  assert.equal(byId(r, 'unraid:host/tower').status, 'warn');
  assert.equal(byId(r, 'unraid:vm/vm-1').status, 'ok');
  assert.equal(byId(r, 'unraid:vm/vm-2').status, 'down');
  assert.equal(byId(r, 'unraid:vm/vm-1').parent, 'unraid:host/tower');
});

test('unraid: missing array throws', () => {
  assert.throws(() => mapUnraid({}), /no array/);
});
