// A container's `mem` is its share of its own limit, so a stack's cannot be the sum of its members'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type DockerContainer, mapDocker, statsToMetrics } from '../src/adapters/docker-map.ts';

const GB = 1024 ** 3;
const box = (Id: string): DockerContainer => ({
  Id,
  Names: [`/${Id}`],
  State: 'running',
  Status: 'Up 1 hour',
  Labels: { 'com.docker.compose.project': 'app' },
});
/** The stack "app" of containers given as [used, limit] bytes, on a host with `MemTotal` memory. */
function stackOf(MemTotal: number | undefined, members: [number, number][]) {
  const metrics = new Map(
    members.map(([usage, limit], i) => [
      `c${i}`,
      statsToMetrics({ memory_stats: { usage, limit } }, undefined, 0).metrics,
    ]),
  );
  const ents = mapDocker(
    { Name: 'box', MemTotal },
    members.map((_, i) => box(`c${i}`)),
    metrics,
  );
  return ents.find((e) => e.kind === 'stack')!.metrics!;
}

test('a small stack with memory limits does not read as out of memory', () => {
  // two containers half way to their 1 GB limits: 1 GB of a 32 GB host
  const m = stackOf(32 * GB, [
    [0.5 * GB, GB],
    [0.5 * GB, GB],
  ]);
  assert.equal(m.memBytes, GB);
  assert.equal(m.mem, 0.031);
});

test('a stack without limits still reads as its share of the host', () => {
  const m = stackOf(32 * GB, [
    [8 * GB, 32 * GB],
    [8 * GB, 32 * GB],
  ]);
  assert.equal(m.mem, 0.5);
});

test('no share is made up when the size of the host is unknown', () => {
  const m = stackOf(undefined, [[0.5 * GB, GB]]);
  assert.equal(m.memBytes, 0.5 * GB);
  assert.equal(m.mem, undefined);
});
