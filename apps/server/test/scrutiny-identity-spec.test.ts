// Spec tests: which Scrutiny listings are one drive and which are two, through the adapter and the store.
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@labsky/model';
import { type ScrutinySummary, mapScrutiny, scrutinyAdapter } from '../src/adapters/scrutiny.ts';
import { type NewEvent, Store } from '../src/store.ts';

const NEW = '2026-12-12T05:00:00Z';
const OLD = '2026-12-01T05:00:00Z';

/** One listing. `date` is when it was last read; null = no smart data at all. */
type Listing = Record<string, unknown> & { date?: string | null };

const answer = (...listings: Listing[]): ScrutinySummary =>
  ({
    success: true,
    data: {
      summary: Object.fromEntries(
        listings.map(({ date = NEW, ...device }, i) => [
          device.scrutiny_uuid ?? `key-${i}`,
          { device: { wwn: '', device_status: 0, ...device }, ...(date ? { smart: { collector_date: date } } : {}) },
        ]),
      ),
    },
  }) as unknown as ScrutinySummary;

const map = (...l: Listing[]) => mapScrutiny(answer(...l), 'box');

/** What the screen shows once the store has merged entities that share a key. */
function shown(entities: Entity[], other: Entity[] = []): Entity[] {
  const store = new Store('test', ['unraid', 'scrutiny']);
  if (other.length) store.applyResult('unraid', other);
  store.applyResult('scrutiny', entities);
  return store.snapshot().entities;
}
const statuses = (e: Entity[]) => e.map((x) => x.status).sort();

const APART: [string, Listing, Listing][] = [
  [
    'a WWN, with uuids',
    { wwn: '0xAA', serial_number: 'S1', scrutiny_uuid: 'u1' },
    { wwn: '0xaa', serial_number: 'S2', scrutiny_uuid: 'u2' },
  ],
  ['a WWN, no uuids (older Scrutiny)', { wwn: '0xaa', serial_number: 'S1' }, { wwn: '0xaa', serial_number: 'S2' }],
  [
    'a WWN, one without a serial',
    { wwn: '0xaa', serial_number: 'S1', scrutiny_uuid: 'u1' },
    { wwn: '0xaa', serial_number: null, scrutiny_uuid: 'u2' },
  ],
  ['a serial, not a WWN', { wwn: '0xaa', serial_number: 'DOCK' }, { wwn: '0xbb', serial_number: 'dock' }],
  [
    'a serial, one without a WWN',
    { wwn: '0xaa', serial_number: 'DOCK' },
    { serial_number: 'DOCK', scrutiny_uuid: 'u2' },
  ],
];

for (const [name, a, b] of APART) {
  test(`scrutiny spec: two drives sharing ${name} are two bodies, in any order`, () => {
    const failing = { ...a, device_status: 1 };
    const first = map(failing, b);
    const second = map(b, failing);
    for (const ents of [first, second]) {
      assert.equal(new Set(ents.map((e) => e.id)).size, 2);
      const seen = shown(ents);
      assert.deepEqual(statuses(seen), ['crit', 'ok']);
      assert.equal(new Set(seen.map((e) => e.id)).size, 2);
    }
    const crit = (e: Entity[]) => e.find((x) => x.status === 'crit')!.id;
    assert.equal(crit(first), crit(second), 'the order of the answer does not swap ids');
  });
}

test('scrutiny spec: another source reporting the shared WWN or serial does not pull the two together', () => {
  const array = (key: string): Entity[] => [
    { id: 'unraid:disk/1', kind: 'disk', label: 'disk1', status: 'ok', source: 'unraid', keys: [key] },
  ];
  const wwn = map({ wwn: '0xaa', serial_number: 'S1', device_status: 1 }, { wwn: '0xaa', serial_number: 'S2' });
  const serial = map({ wwn: '0xaa', serial_number: 'DOCK', device_status: 1 }, { wwn: '0xbb', serial_number: 'DOCK' });
  assert.equal(shown(wwn, array('disk:0xaa')).length, 3);
  assert.equal(shown(serial, array('disk:dock')).length, 3);
  // The serial still tells the drives with a shared WWN apart, so the right one merges.
  const merged = shown(wwn, array('disk:s1'));
  assert.deepEqual(statuses(merged), ['crit', 'ok']);
  assert.equal(merged.find((e) => e.status === 'crit')!.id, 'unraid:disk/1');
});

test('scrutiny spec: a drive with an unshared WWN keeps its id whatever else is known of it', () => {
  for (const extra of [
    {},
    { serial_number: 'S1' },
    { scrutiny_uuid: 'U1' },
    { serial_number: 'S1', scrutiny_uuid: 'U1' },
  ]) {
    const ents = map({ wwn: '0x5000C500ABCDEF01', ...extra }, { wwn: '0xbb', serial_number: 'S9' });
    assert.ok(
      ents.some((e) => e.id === 'scrutiny:disk/0x5000c500abcdef01'),
      JSON.stringify(extra),
    );
  }
});

test('scrutiny spec: the same drive listed twice is one body with the newest reading, in any order', () => {
  const drive = { wwn: '0xaa', serial_number: 'S1' };
  const stale: Listing = { ...drive, scrutiny_uuid: 'u1', device_status: 1, date: OLD };
  const fresh: Listing = { ...drive, wwn: '0xAA', scrutiny_uuid: 'u2' };
  const never: Listing = { ...drive, scrutiny_uuid: 'u3', date: null };
  for (const order of [
    [stale, fresh, never],
    [never, fresh, stale],
    [fresh, never, stale],
  ]) {
    assert.deepEqual(
      map(...order).map((e) => [e.id, e.status]),
      [['scrutiny:disk/0xaa', 'ok']],
    );
  }
  const failsNow = map({ ...stale, date: NEW }, { ...fresh, date: OLD });
  assert.deepEqual(statuses(failsNow), ['crit'], 'a failure in the newest reading shows');
});

test('scrutiny spec: a drive listed twice next to another one sharing its WWN gives two bodies', () => {
  const twice = { wwn: '0xaa', serial_number: 'S1' };
  const listings: Listing[] = [
    { ...twice, scrutiny_uuid: 'u1', date: OLD },
    { ...twice, scrutiny_uuid: 'u2', device_status: 1 },
    { wwn: '0xaa', serial_number: 'S2', scrutiny_uuid: 'u3' },
  ];
  assert.deepEqual(statuses(shown(map(...listings))), ['crit', 'ok']);
  assert.deepEqual(statuses(shown(map(...listings.toReversed()))), ['crit', 'ok']);
});

test('scrutiny spec: an archived drive neither shows nor changes the id, label or keys of a live one', () => {
  const live: Listing = { wwn: '0xaa', serial_number: 'S1', scrutiny_uuid: 'u1' };
  const alone = map(live);
  for (const twin of [
    { ...live, scrutiny_uuid: 'u2', device_status: 1, date: '2026-12-20T00:00:00Z' },
    { wwn: '0xaa', serial_number: 'S2', device_status: 1 },
    { wwn: '0xbb', serial_number: 'S1', device_status: 1 },
    { serial_number: 'S1' },
  ]) {
    assert.deepEqual(map({ ...twin, archived: true }, live), alone, JSON.stringify(twin));
  }
  assert.deepEqual(map({ ...live, archived: true }), []);
});

test('scrutiny spec: the friendly name is the label unless it is empty', () => {
  const label = (friendly_name: unknown) => map({ wwn: '0xaa', device_name: 'sda', friendly_name })[0]!.label;
  assert.equal(label('Backup'), 'Backup');
  for (const none of ['', null, undefined]) assert.equal(label(none), 'sda');
});

test('scrutiny spec: missing and null fields never throw, and the drive still shows', () => {
  for (const odd of [
    { wwn: '0xaa' },
    { wwn: '0xaa', serial_number: null, scrutiny_uuid: null },
    { serial_number: 'S1', scrutiny_uuid: null },
    { scrutiny_uuid: 'u1', serial_number: null, model_name: null, device_name: null, label: null },
  ]) {
    for (const date of [NEW, null]) {
      const ents = map({ ...odd, date }, { wwn: '0xbb', serial_number: 'S9' });
      assert.equal(ents.length, 2, JSON.stringify(odd));
      for (const e of ents) assert.ok(e.label, JSON.stringify(e));
    }
  }
  assert.deepEqual(map({ serial_number: null }), [], 'nothing to tell it by');
});

/** Polls the adapter once per answer and returns the events of each poll. */
async function polls(t: TestContext, answers: ScrutinySummary[]): Promise<string[][]> {
  let body: ScrutinySummary = answers[0]!;
  const m = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body)));
  const adapter = scrutinyAdapter({ url: 'http://scrutiny.example.test:8080', host: 'box', intervalMs: 60000 });
  let events: NewEvent[] = [];
  adapter.start?.((e) => events.push(e));
  const all: string[][] = [];
  for (body of answers) {
    events = [];
    await adapter.poll(new AbortController().signal);
    all.push(events.map((e) => e.level ?? ''));
  }
  adapter.stop?.();
  m.mock.restore();
  return all;
}

test('scrutiny spec: a drive listed twice with different results prints its failure once, not on every poll', async (t) => {
  const drive = { wwn: '0xaa', serial_number: 'S1' };
  const healthy: Listing = { ...drive, scrutiny_uuid: 'u1', date: OLD };
  const latest = (device_status: number): Listing => ({ ...drive, scrutiny_uuid: 'u2', device_status });
  const events = await polls(t, [
    answer(healthy, latest(0)),
    answer(healthy, latest(1)),
    answer(latest(1), healthy),
    answer(healthy, latest(1)),
  ]);
  assert.deepEqual(events, [[], ['crit'], [], []]);
});

test('scrutiny spec: of two drives sharing a WWN, one starting to fail prints one event', async (t) => {
  const pair = (device_status: number) =>
    answer({ wwn: '0xaa', serial_number: 'S1', device_status }, { wwn: '0xaa', serial_number: 'S2' });
  assert.deepEqual(await polls(t, [pair(0), pair(1), pair(1)]), [[], ['crit'], []]);
});

test('scrutiny spec: a drive that starts or stops failing is announced when a drive sharing its WWN comes or goes', async (t) => {
  const drive = (serial_number: string, device_status = 0, more = {}): Listing => ({
    wwn: '0xaa',
    serial_number,
    scrutiny_uuid: `uuid-${serial_number}`,
    device_status,
    ...more,
  });
  const noUuid = { scrutiny_uuid: undefined };
  const cases: [string, Listing[], Listing[], string[]][] = [
    ['appears', [drive('S1')], [drive('S1', 1), drive('S2')], ['crit']],
    ['vanishes', [drive('S1'), drive('S2')], [drive('S1', 1)], ['crit']],
    ['is archived', [drive('S1'), drive('S2')], [drive('S1', 1), drive('S2', 0, { archived: true })], ['crit']],
    ['appears, recovering', [drive('S1', 1)], [drive('S1'), drive('S2')], ['info']],
    ['appears, renamed', [drive('S1')], [drive('S1', 1, { scrutiny_uuid: 'other' }), drive('S2')], ['crit']],
    ['vanishes, no uuids', [drive('S1', 0, noUuid), drive('S2', 0, noUuid)], [drive('S1', 1, noUuid)], ['crit']],
    ['vanishes, no serial', [drive('', 0), drive('S2')], [drive('', 1)], ['crit']],
    ['appears, still failing', [drive('S1', 1)], [drive('S1', 1), drive('S2')], []],
    ['was failing and vanishes', [drive('S1'), drive('S2', 1)], [drive('S1')], []],
    ['appears already failing', [drive('S1')], [drive('S1'), drive('S2', 1)], []],
  ];
  for (const [name, before, after, expected] of cases) {
    const events = await polls(t, [answer(...before), answer(...after), answer(...after)]);
    assert.deepEqual(events, [[], expected, []], name);
  }
});

test('scrutiny spec: the same ids on two hosts are two drives, so the newer one does not hide a failure', () => {
  const ids = { wwn: '0x01', serial_number: '0000', capacity: 1e12 };
  const old: Listing = { ...ids, scrutiny_uuid: 'u1', host_id: 'a', device_status: 1, date: OLD };
  const fresh: Listing = { ...ids, scrutiny_uuid: 'u2', host_id: 'b' };
  assert.deepEqual(statuses(shown(map(old, fresh))), ['crit', 'ok']);
  assert.deepEqual(statuses(shown(map(fresh, old))), ['crit', 'ok']);
});

test('scrutiny spec: a failing drive swapped for one with its WWN does not print that it passes again', async (t) => {
  const drive = (serial_number: string, device_status: number): Listing => ({
    wwn: '0xaa',
    serial_number,
    scrutiny_uuid: `uuid-${serial_number}`,
    device_status,
  });
  assert.deepEqual(await polls(t, [answer(drive('OLD', 1)), answer(drive('NEW', 0))]), [[], []]);
});

test('scrutiny spec: a healthy drive swapped for a failing one with its WWN prints the failure', async (t) => {
  const drive = (serial_number: string, device_status: number): Listing => ({
    wwn: '0xaa',
    serial_number,
    scrutiny_uuid: `uuid-${serial_number}`,
    device_status,
  });
  const [ok, crit] = [answer(drive('NEW', 0)), answer(drive('OLD', 1))];
  assert.deepEqual(await polls(t, [ok, crit, ok, crit]), [[], ['crit'], [], ['crit']]);
});
