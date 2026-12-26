/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity, SourceStatus } from '@labsky/model';
import { agentHue, flatMarkup, logWho, metricRows, sourcesMarkup, vitalsMarkup } from '../src/markup.ts';

const ent = (label: string, metrics: Record<string, number> = {}, status = 'ok'): Entity =>
  ({ id: label, kind: 'host', label, source: 's', status, metrics }) as Entity;
const EVIL = '<img src=x onerror=alert(1)>';

test('vitals markup is unchanged for a plain host', () => {
  const v = vitalsMarkup([ent('nas', { cpu: 0.5, mem: 0.8, temp: 80 })]);
  assert.equal(
    v.html,
    '<b class="ok"><bdi>nas</bdi></b><span><i>cpu</i><s><u class="" style="width:50%"></u></s><em class="">50%</em></span>' +
      '<span><i>mem</i><s><u class="warn" style="width:80%"></u></s><em class="warn">80%</em></span>' +
      '<span><em class="warn">80°C</em></span>',
  );
  assert.deepEqual([v.gpu, v.temp, v.rows], [false, true, 1]);
});

test('vitals: no cpu/mem anywhere -> empty strip, zero rows', () => {
  assert.deepEqual(vitalsMarkup([ent('a', { gpu: 0.1 })]), { html: '', gpu: true, temp: false, rows: 0 });
});

test('hostile host label is escaped in vitals, flat tiles and (via title) sources', () => {
  const v = vitalsMarkup([ent(EVIL, { cpu: 0.1 })]).html;
  assert.ok(v.startsWith('<b class="ok"><bdi>&lt;img src=x onerror=alert(1)&gt;</bdi></b>'));
  assert.ok(!v.includes('<img'));
  assert.ok(!flatMarkup([ent(EVIL)], new Map()).includes('<img'));
  const src: SourceStatus[] = [{ id: 'x', label: EVIL, ok: false, error: 'bad "quote"' } as SourceStatus];
  const s = sourcesMarkup(src);
  assert.ok(!s.includes('<img'));
  assert.ok(s.includes('title="bad &quot;quote&quot;"'));
});

test('labels with double quotes cannot escape the title attribute', () => {
  const s = sourcesMarkup([{ id: 'a', label: 'x" onmouseover="alert(1)', ok: true } as SourceStatus]);
  assert.equal(s, '<span title="x&quot; onmouseover=&quot;alert(1)">1 source</span>');
});

test('sources: healthy chip pluralises, failing sources are named, empty is empty', () => {
  assert.equal(sourcesMarkup([]), '');
  const s = sourcesMarkup([
    { id: 'a', label: 'A', ok: true },
    { id: 'b', ok: false, error: 'timeout' },
  ] as SourceStatus[]);
  assert.equal(s, '<span title="A, b">1 source</span><span class="down" title="timeout">b</span>');
});

test('flat tiles keep their shape', () => {
  assert.equal(
    flatMarkup([ent('h1', { cpu: 0.256 }, 'warn')], new Map([['h1', 3]])),
    '<div class="warn"><b>h1</b><span>3 workloads · cpu 26%</span></div>',
  );
});

test('metric rows: bars, plain rows and severity classes', () => {
  assert.equal(
    metricRows(ent('x', { cpu: 0.5, mem: 0.9, memBytes: 2048, load: 1.234 })),
    '<i>cpu</i><s><u style="width:50%"></u></s><b>50%</b>' +
      '<i>mem</i><s><u class="crit" style="width:90%"></u></s><b class="crit">2.0 KB</b>' +
      '<i>load</i><s></s><b>1.23</b>',
  );
});

test('logWho names a subagent with a stable tint and the target label; the main agent stays plain', () => {
  const ents = new Map<string, Entity>([
    [
      'agent:jarvis',
      { id: 'agent:jarvis', kind: 'agent', label: 'jarvis', status: 'ok', source: 'agents', keys: [] } as Entity,
    ],
    [
      'agent:jarvis-sub3',
      { id: 'agent:jarvis-sub3', kind: 'agent', label: 'sub3', status: 'ok', source: 'agents', keys: [] } as Entity,
    ],
    [
      'docker:x/web',
      { id: 'docker:x/web', kind: 'service', label: 'web', status: 'ok', source: 'docker', keys: [] } as Entity,
    ],
  ]);
  const ev = (actor: string | undefined, target?: string) => ({
    id: 1,
    ts: 0,
    source: 'jarvis',
    level: 'info' as const,
    text: 't',
    actor,
    target,
  });
  assert.equal(logWho(ev('agent:jarvis'), ents), undefined);
  assert.equal(logWho(ev(undefined), ents), undefined);
  assert.equal(logWho(ev('agent:gone'), ents), undefined);
  const w = logWho(ev('agent:jarvis-sub3', 'docker:x/web'), ents)!;
  assert.equal(w.name, 'sub3');
  assert.equal(w.to, 'web');
  assert.equal(w.hue, agentHue('sub3'));
  assert.equal(logWho(ev('agent:jarvis', 'docker:x/web'), ents)!.to, 'web');
  assert.equal(logWho(ev('agent:jarvis', 'docker:x/web'), ents)!.hue, undefined);
  assert.ok(agentHue('sub3') >= 0 && agentHue('sub3') < 360);
  assert.notEqual(agentHue('sub3'), agentHue('sub4'));
});

test('logWho drops the arrow when the line already names the target', () => {
  const ents = new Map<string, Entity>([
    ['agent:s1', { id: 'agent:s1', kind: 'agent', label: 'sub1', status: 'ok', source: 'agents', keys: [] } as Entity],
    ['h', { id: 'h', kind: 'host', label: 'atlas', status: 'ok', source: 'x', keys: [] } as Entity],
  ]);
  const e = {
    id: 1,
    ts: 0,
    source: 'jarvis',
    level: 'info' as const,
    text: 'ran a shell command on atlas',
    actor: 'agent:s1',
    target: 'h',
  };
  assert.equal(logWho(e, ents)!.to, undefined);
});

test('boot lines: generic, counted from the first snapshot, zero counts left out', async () => {
  const { bootLines } = await import('../src/markup.ts');
  assert.deepEqual(bootLines({ hosts: 3, work: 41, sourcesOk: 5, sources: 6 }), [
    'core online',
    '3 hosts linked',
    '41 workloads tracked',
    '5/6 sources reporting',
    'SYSTEMS ONLINE',
  ]);
  assert.deepEqual(bootLines({ hosts: 1, work: 1, sourcesOk: 0, sources: 0 }), [
    'core online',
    '1 host linked',
    '1 workload tracked',
    'SYSTEMS ONLINE',
  ]);
  assert.deepEqual(bootLines({ hosts: 0, work: 0, sourcesOk: 0, sources: 0 }), ['core online', 'SYSTEMS ONLINE']);
});

import { crewMarkup, MAX_CREW } from '../src/markup.ts';

const ag = (id: string, label: string, state?: number, parent?: string): Entity =>
  ({
    id,
    kind: 'agent',
    label,
    status: 'ok',
    source: 'agents',
    ...(parent ? { parent } : {}),
    ...(state === undefined ? {} : { metrics: { state } }),
  }) as Entity;

test('crew: nothing for a lone agent, a row each once a subagent exists, attention first', () => {
  assert.deepEqual(crewMarkup([ag('agent:jarvis', 'jarvis', 1)]), { html: '', rows: 0 });
  const c = crewMarkup([
    ag('agent:jarvis', 'jarvis', 1),
    ag('agent:b', 'bravo', 0, 'agent:jarvis'),
    ag('agent:a', 'alpha', 2, 'agent:jarvis'),
  ]);
  assert.equal(c.rows, 3);
  assert.ok(c.html.indexOf('alpha') < c.html.indexOf('jarvis') && c.html.indexOf('jarvis') < c.html.indexOf('bravo'));
  assert.match(c.html, /class="wait"><b>alpha<\/b><i>waiting/);
  assert.match(c.html, /class="work"><b>jarvis<\/b><\/div>/);
  assert.match(c.html, /class="idle"><b>bravo<\/b><i>done/);
});

test('crew: capped with a "+N more" tail, and labels are escaped', () => {
  const subs = Array.from({ length: 9 }, (_, i) => ag(`agent:s${i}`, `s${i}`, 1, 'agent:jarvis'));
  const c = crewMarkup([ag('agent:jarvis', 'jarvis', 1), ...subs]);
  assert.equal(c.rows, MAX_CREW + 1);
  assert.match(c.html, /\+5 more/);
  assert.ok(!crewMarkup([ag('agent:j', 'j'), ag('agent:x', '<img src=x>', 1, 'agent:j')]).html.includes('<img'));
});
