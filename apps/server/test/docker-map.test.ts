import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Entity } from '@labsky/model';
import {
  type DockerContainer,
  type DockerEvent,
  type DockerInfo,
  type DockerStats,
  containerStatus,
  dockerEventToLab,
  hostKey,
  imageApp,
  mapDocker,
  statsToMetrics,
} from '../src/adapters/docker-map.ts';

const fx = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T;
const info = fx<DockerInfo>('docker-info.json');
const containers = fx<DockerContainer[]>('docker-containers.json');

test('container status from state + status text', () => {
  assert.equal(containerStatus('running', 'Up 3 hours'), 'ok');
  assert.equal(containerStatus('running', 'Up 3 hours (healthy)'), 'ok');
  assert.equal(containerStatus('running', 'Up 1 second (health: starting)'), 'warn');
  assert.equal(containerStatus('running', 'Up 2 days (unhealthy)'), 'crit');
  assert.equal(containerStatus('restarting', 'Restarting (1) 3 seconds ago'), 'warn');
  assert.equal(containerStatus('exited', 'Exited (0) 2 days ago'), 'down');
  assert.equal(containerStatus('dead', ''), 'down');
  assert.equal(containerStatus('created', 'Created'), 'down');
  assert.equal(containerStatus(undefined, undefined), 'unknown');
});

test('maps host, compose stacks and services', () => {
  const metrics = new Map<string, Record<string, number>>([
    ['a1', { cpu: 0.02, mem: 0.01, memBytes: 300, rx: 10, tx: 5 }],
    ['a2', { cpu: 0.1, mem: 0.05, memBytes: 700, rx: 1000, tx: 9000 }],
    ['a5', { cpu: 0.001, memBytes: 50 }],
  ]);
  const ents = mapDocker(info, containers, metrics);
  const by = new Map<string, Entity>(ents.map((e) => [e.id, e]));

  const host = by.get('docker:box')!;
  assert.equal(host.kind, 'host');
  assert.equal(host.label, 'box');
  assert.equal(host.metrics?.ncpu, 8);
  assert.equal(host.metrics?.memTotal, 34359738368);
  assert.equal(host.metrics?.memBytes, 1050);
  assert.equal(host.metrics?.cpu, 0.121);
  assert.match(host.detail!, /4\/6 running/);

  const media = by.get('docker:box/stack/media')!;
  assert.equal(media.kind, 'stack');
  assert.equal(media.parent, 'docker:box');
  assert.equal(media.category, 'media');
  assert.equal(media.status, 'crit', 'worst running member');
  assert.deepEqual(media.metrics, { cpu: 0.12, mem: 0.06, memBytes: 1000, rx: 1010, tx: 9005 });

  const mon = by.get('docker:box/stack/monitoring')!;
  assert.equal(mon.category, 'monitor');
  assert.equal(mon.status, 'warn', 'grafana starting; exited prometheus does not make it crit');

  const sonarr = by.get('docker:box/media-sonarr-1')!;
  assert.equal(sonarr.kind, 'service');
  assert.equal(sonarr.label, 'sonarr', 'compose service name is the label');
  assert.equal(sonarr.parent, 'docker:box/stack/media');
  assert.equal(sonarr.status, 'ok');
  assert.equal(sonarr.category, 'media');
  assert.equal(by.get('docker:box/media-plex-1')!.status, 'crit');
  assert.equal(by.get('docker:box/prometheus')!.status, 'down');
  assert.equal(by.get('docker:box/prometheus')!.metrics, undefined);

  const redis = by.get('docker:box/redis')!;
  assert.equal(redis.parent, 'docker:box', 'no compose project -> orbits the host');
  assert.equal(redis.category, 'data');
  assert.equal(by.get('docker:box/watchtower-xyz')!.status, 'warn');

  assert.equal(ents.length, 1 + 2 + 6);
  assert.equal(new Set(ents.map((e) => e.id)).size, ents.length, 'ids unique');
  for (const e of ents) if (e.parent) assert.ok(by.has(e.parent), `${e.id} parent exists`);
});

test('merge keys: weak host, stack, service by container name / compose service / image', () => {
  const by = new Map<string, Entity>(mapDocker(info, containers, new Map()).map((e) => [e.id, e]));
  const host = by.get('docker:box')!;
  assert.deepEqual(host.keys, ['host:box']);
  assert.equal(host.weak, true, "docker's host numbers are sums of containers: real host metrics win");
  assert.deepEqual(by.get('docker:box/stack/media')!.keys, ['stack:media']);
  assert.deepEqual(by.get('docker:box/media-sonarr-1')!.keys, ['svc:media-sonarr-1', 'svc:sonarr', 'app:sonarr']);
  assert.deepEqual(
    by.get('docker:box/media-plex-1')!.keys,
    ['svc:media-plex-1', 'svc:plex', 'app:plex'],
    'official plex image',
  );
  assert.deepEqual(by.get('docker:box/redis')!.keys, ['svc:redis', 'app:redis']);
  assert.equal(by.get('docker:box/redis')!.weak, undefined, 'containers are primary for their own numbers');
});

test('ambiguous keys are left out so two containers never merge', () => {
  const twins = [
    {
      Id: 'p1',
      Names: ['/app1-db-1'],
      Image: 'postgres:17',
      State: 'running',
      Labels: { 'com.docker.compose.project': 'app1', 'com.docker.compose.service': 'db' },
    },
    {
      Id: 'p2',
      Names: ['/app2-db-1'],
      Image: 'postgres:16',
      State: 'running',
      Labels: { 'com.docker.compose.project': 'app2', 'com.docker.compose.service': 'db' },
    },
  ];
  for (const e of mapDocker(info, twins, new Map()).filter((x) => x.kind === 'service')) {
    assert.deepEqual(e.keys, [`svc:${e.id.split('/')[1]}`]);
  }
});

test('host key: lower-cased, domain stripped; image app: no registry, path or tag', () => {
  assert.equal(hostKey('Big-Box.local'), 'host:big-box');
  assert.equal(hostKey('BOX'), 'host:box');
  assert.equal(imageApp('lscr.io/linuxserver/sonarr:latest'), 'sonarr');
  assert.equal(imageApp('ghcr.io/hotio/arch-qbittorrent:release@sha256:abc'), 'arch-qbittorrent');
  assert.equal(imageApp('localhost:5000/team/My-App:1.2'), 'my-app');
  assert.equal(imageApp('redis'), 'redis');
  assert.equal(imageApp('sha256:0123456789abcdef'), undefined, 'an image id is not a name');
  assert.equal(imageApp(undefined), undefined);
});

test('a stack whose members are all stopped is down', () => {
  const ents = mapDocker(info, [containers[3]], new Map());
  assert.equal(ents.find((e) => e.kind === 'stack')!.status, 'down');
});

test('stats: first sample has memory only, second adds cpu and rates', () => {
  const s1 = fx<DockerStats>('docker-stats-1.json');
  const s2 = fx<DockerStats>('docker-stats-2.json');
  const a = statsToMetrics(s1, undefined, 10_000);
  assert.deepEqual(a.metrics, { memBytes: 200 * 1024 * 1024, mem: 0.006 });
  const b = statsToMetrics(s2, a.sample, 12_000);
  assert.equal(b.metrics.cpu, 0.2, '0.4e9 / 2e9');
  assert.equal(b.metrics.memBytes, 210 * 1024 * 1024);
  assert.equal(b.metrics.rx, 10_000, '20000 bytes over 2 s');
  assert.equal(b.metrics.tx, 5_000);
});

test('stats: counter reset never produces negative rates', () => {
  const s1 = fx<DockerStats>('docker-stats-2.json');
  const s2 = fx<DockerStats>('docker-stats-1.json');
  const a = statsToMetrics(s1, undefined, 0);
  const b = statsToMetrics(s2, a.sample, 1000);
  assert.equal(b.metrics.rx, 0);
  assert.equal(b.metrics.cpu, undefined);
});

test('events become terminal lines aimed at the container', () => {
  const evs = fx<DockerEvent[]>('docker-events.json').map((e) => dockerEventToLab(e, 'box'));
  assert.deepEqual(evs[0], {
    source: 'docker',
    level: 'info',
    text: 'sonarr started',
    target: 'docker:box/media-sonarr-1',
    ts: 1765580000123,
  });
  assert.equal(evs[1]?.text, 'redis died (exit 137)');
  assert.equal(evs[1]?.level, 'crit');
  assert.equal(evs[2], null, 'SIGTERM kill is noise');
  assert.equal(evs[3]?.text, 'grafana unhealthy');
  assert.equal(evs[3]?.level, 'crit');
  assert.equal(
    dockerEventToLab({ Type: 'container', Action: 'die', Actor: { Attributes: { name: 'x', exitCode: '0' } } }, 'h')
      ?.text,
    'x stopped',
  );
  assert.equal(
    dockerEventToLab(
      { Type: 'container', Action: 'health_status: starting', Actor: { Attributes: { name: 'x' } } },
      'h',
    ),
    null,
  );
  assert.equal(dockerEventToLab({ Type: 'image', Action: 'pull' }, 'h'), null);
});
