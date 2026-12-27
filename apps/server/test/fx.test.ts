import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateEvents } from '../src/events.ts';
import { LifecycleTracker, dockerEventToLab } from '../src/adapters/docker-map.ts';
import { type KomodoUpdateItem, procedureEvents, updateEvents } from '../src/adapters/komodo-map.ts';
import { Store } from '../src/store.ts';

test('events: fx is optional and only deploy or nova', () => {
  const ok = validateEvents({ text: 'x', fx: 'deploy' });
  assert.ok(ok.ok && ok.events[0].fx === 'deploy');
  assert.equal(validateEvents({ text: 'x', fx: 'nova' }).ok, true);
  assert.equal(validateEvents({ text: 'x', fx: 'explode' }).ok, false);
  assert.equal(validateEvents({ text: 'x', fx: 3 }).ok, false);
  const s = new Store('lab', ['a']);
  s.applyResult('a', [{ id: 'a:b', kind: 'service', label: 'b', status: 'ok', source: 'a' }]);
  assert.equal(s.addEvent({ source: 'x', text: 't', target: 'a:b', fx: 'nova' }).fx, 'nova');
  assert.equal('fx' in s.addEvent({ source: 'x', text: 't' }), false);
});

const upd = (o: Partial<KomodoUpdateItem> & { id: string }): KomodoUpdateItem => ({
  operation: 'DeployStack',
  start_ts: 1000,
  status: 'Complete',
  success: true,
  target: { type: 'Stack', id: 's1' },
  ...o,
});

test('komodo: a landed deploy is a comet from komodo; a failed one is critical', () => {
  const names = new Map([['s1', 'ops']]);
  const done = updateEvents(new Map(), [upd({ id: 'u1' })], names).events[0];
  assert.equal(done.text, 'ops: deployed');
  assert.equal(done.fx, 'deploy');
  assert.equal(done.actor, '~komodo');
  const failed = updateEvents(new Map(), [upd({ id: 'u2', success: false })], names).events[0];
  assert.equal(failed.level, 'crit');
  assert.equal(failed.fx, undefined, 'crit already means a nova');
  const restart = updateEvents(new Map(), [upd({ id: 'u3', operation: 'RestartStack' })], names).events[0];
  assert.equal(restart.fx, undefined, 'only deploys fly');
});

test('komodo: procedures print, the poll-* plumbing does not, first poll seeds the newest', () => {
  const procs = new Map([
    ['p1', 'docker-cleanup'],
    ['p2', 'poll-ops-stack'],
    ['p3', 'Backup Core Database'],
  ]);
  const mk = (id: string, pid: string, o: Partial<KomodoUpdateItem> = {}): KomodoUpdateItem => ({
    id,
    operation: 'RunProcedure',
    start_ts: Number(id.slice(1)) * 1000,
    status: 'Complete',
    success: true,
    target: { type: 'Procedure', id: pid },
    ...o,
  });
  const list = [mk('u1', 'p1'), mk('u2', 'p2'), mk('u3', 'p3'), mk('u4', 'p3'), mk('u5', 'p3'), mk('u6', 'p3')];
  const first = procedureEvents(undefined, list, procs);
  assert.equal(first.events.length, 3, 'seed cap');
  assert.ok(first.events.every((e) => !/poll-/.test(e.text) && e.text.endsWith('finished')));
  assert.deepEqual(procedureEvents(first.seen, list, procs).events, [], 'nothing repeats');
  const failed = procedureEvents(first.seen, [mk('u7', 'p1', { success: false })], procs).events;
  assert.deepEqual(
    failed.map((e) => [e.text, e.level]),
    [['docker-cleanup: failed', 'warn']],
  );
  const live = procedureEvents(new Map(), [mk('u8', 'p1', { status: 'InProgress', success: undefined })], procs).events;
  assert.equal(live[0].text, 'docker-cleanup: started');
});

test('komodo: a live line says when it was news, and keeps the start as its time so a seeded copy matches', () => {
  const T = 1_800_000_000_000;
  const MIN = 60_000;
  const names = new Map([['s1', 'ops']]);
  const procs = new Map([['p1', 'backup']]);
  const kinds = [
    (seen: Parameters<typeof updateEvents>[0], u: KomodoUpdateItem, now: number) =>
      updateEvents(seen, [u], names, 3, now),
    (seen: Parameters<typeof updateEvents>[0], u: KomodoUpdateItem, now: number) =>
      procedureEvents(
        seen,
        [{ ...u, operation: 'RunProcedure', target: { type: 'Procedure', id: 'p1' } }],
        procs,
        3,
        now,
      ),
  ];
  for (const poll of kinds) {
    const running = upd({ id: 'u1', start_ts: T, status: 'InProgress', success: undefined });
    const failed = upd({ id: 'u1', start_ts: T, success: false });
    const a = poll(new Map(), running, T + 1000);
    assert.equal(a.events[0].seenTs, T + 1000, 'a start is news when it is seen');
    const live = poll(a.seen, failed, T + 5 * MIN).events[0];
    assert.match(live.text, /failed$/);
    assert.deepEqual([live.ts, live.seenTs], [T, T + 5 * MIN]);
    const seeded = poll(undefined, failed, T + 6 * MIN).events[0];
    assert.deepEqual([seeded.text, seeded.ts, seeded.seenTs], [live.text, live.ts, undefined]);
    assert.equal(poll(new Map(), failed, T + 10_000).events[0].seenTs, T + 10_000, 'ran between two polls');
    const gap = T + 1.5 * MIN;
    assert.equal(poll(new Map(), failed, gap).events[0].seenTs, gap, 'ran while a few polls failed');
    // First met long after its start: dated by the start, so it cannot hide what happened since.
    assert.equal(poll(new Map(), failed, T + 13 * MIN).events[0].seenTs, T + 2 * MIN);
    assert.equal(poll(new Map(), running, T + 13 * MIN).events[0].seenTs, T + 2 * MIN);
  }
});

test('store: seenTs reaches the clients, never from the future', () => {
  const s = new Store('lab', []);
  const now = Date.now();
  assert.equal(s.addEvent({ source: 'x', text: 't', ts: now - 5000, seenTs: now - 1000 }).seenTs, now - 1000);
  assert.ok(s.addEvent({ source: 'x', text: 't', seenTs: now + 3600_000 }).seenTs! <= Date.now());
  assert.equal('seenTs' in s.addEvent({ source: 'x', text: 't' }), false);
});

const dev = (action: string, name: string, attrs: Record<string, string> = {}, type = 'container') => ({
  Type: type,
  Action: action,
  Actor: { Attributes: { name, ...attrs } },
});

test('docker: create then start is a recreate (a deploy comet); a plain start is not', () => {
  const t = new LifecycleTracker();
  assert.equal(t.event(dev('create', 'sonarr'), 'orion', 0), null);
  const re = t.event(dev('start', 'sonarr'), 'orion', 5000)!;
  assert.equal(re.text, 'sonarr recreated');
  assert.equal(re.fx, 'deploy');
  assert.equal(re.actor, '~komodo');
  assert.equal(t.event(dev('start', 'sonarr'), 'orion', 9000)!.text, 'sonarr started', 'created is consumed');
  t.event(dev('create', 'radarr'), 'orion', 0);
  assert.equal(t.event(dev('start', 'radarr'), 'orion', 500_000)!.text, 'radarr started', 'too long after the create');
});

test('docker: a compose recreate is a recreate, though the new container is created under a temporary name', () => {
  // compose creates `<old id>_<name>`, stops and removes the old container, renames the new one, then starts it
  const of = (id: string, e: ReturnType<typeof dev>) => ({ ...e, Actor: { ...e.Actor, ID: id } });
  const t = new LifecycleTracker();
  const attrs = { 'com.docker.compose.service': 'sonarr' };
  assert.equal(t.event(of('new', dev('create', '0123456789ab_media-sonarr-1', attrs)), 'orion', 0), null);
  assert.equal(t.event(of('old', dev('die', 'media-sonarr-1', attrs)), 'orion', 3000)!.text, 'sonarr stopped');
  const re = t.event(of('new', dev('start', 'media-sonarr-1', attrs)), 'orion', 5000)!;
  assert.equal(re.text, 'sonarr recreated');
  assert.equal(re.fx, 'deploy');
  assert.equal(re.target, 'docker:orion/media-sonarr-1');
  assert.equal(t.event(of('new', dev('start', 'media-sonarr-1', attrs)), 'orion', 9000)!.text, 'sonarr started');
  // another container's start is not taken for it
  t.event(of('new2', dev('create', 'web')), 'orion', 10_000);
  assert.equal(t.event(of('other', dev('start', 'web')), 'orion', 11_000)!.text, 'web started');
});

test('docker: three failures in ten minutes is a restart loop; slow trickles are not', () => {
  const t = new LifecycleTracker();
  const die = (at: number) => t.event(dev('die', 'flaky', { exitCode: '1' }), 'orion', at)!;
  assert.equal(die(0).level, 'warn');
  assert.equal(die(60_000).level, 'warn');
  const loop = die(120_000);
  assert.equal(loop.level, 'crit');
  assert.match(loop.text, /restart loop \(3 in 10 min\)/);
  const slow = new LifecycleTracker();
  for (let i = 0; i < 5; i++)
    assert.equal(slow.event(dev('die', 'ok', { exitCode: '1' }), 'orion', i * 700_000)!.level, 'warn');
});

test('docker: one restart counts once towards a loop, even when the old process dies with a non-zero code', () => {
  // `docker restart` of an app that exits 143 on SIGTERM: kill, die, start, restart
  // -> whether any of them printed the loop line
  const restart = (t: LifecycleTracker, at: number, exitCode: string) =>
    [
      dev('kill', 'java', { signal: '15' }),
      dev('die', 'java', { exitCode }),
      dev('start', 'java'),
      dev('restart', 'java'),
    ]
      .map((e) => t.event(e, 'orion', at)?.text)
      .some((x) => x?.includes('restart loop'));
  for (const code of ['143', '137', '0']) {
    const t = new LifecycleTracker();
    assert.ok(!restart(t, 0, code));
    assert.ok(!restart(t, 60_000, code), `two restarts (exit ${code}) are not a loop`);
    assert.ok(restart(t, 120_000, code), 'three are');
  }
  // a crash long before a clean restart is a failure of its own: both count
  const t = new LifecycleTracker();
  t.event(dev('die', 'java', { exitCode: '1' }), 'orion', 0);
  t.event(dev('start', 'java'), 'orion', 1000);
  restart(t, 60_000, '0');
  assert.ok(restart(t, 120_000, '0'));
  // stopped (exit 143) a day before a restart that has no die of its own: that restart still counts
  const day = 24 * 3600_000;
  const s = new LifecycleTracker();
  s.event(dev('die', 'java', { exitCode: '143' }), 'orion', 0);
  s.event(dev('start', 'java'), 'orion', day);
  s.event(dev('restart', 'java'), 'orion', day);
  restart(s, day + 60_000, '0');
  assert.ok(restart(s, day + 120_000, '0'));
});

test('docker: an image pull is a deploy comet that lands on the host; other image events are noise', () => {
  assert.equal(dockerEventToLab({ Type: 'image', Action: 'pull', Actor: {} }, 'orion'), null, 'no image name, no line');
  const e = dockerEventToLab(
    {
      Type: 'image',
      Action: 'pull',
      Actor: { ID: 'sha256:abc', Attributes: { name: 'ghcr.io/sufyan-motala/labsky:latest' } },
    },
    'orion',
  )!;
  assert.equal(e.text, 'pulled sufyan-motala/labsky:latest');
  assert.equal(e.target, 'key:host:orion');
  assert.equal(e.fx, 'deploy');
  assert.equal(
    dockerEventToLab({ Type: 'image', Action: 'delete', Actor: { Attributes: { name: 'x:y' } } }, 'orion'),
    null,
  );
});
