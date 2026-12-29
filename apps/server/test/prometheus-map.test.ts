import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Entity } from '@labsky/model';
import {
  type PromData,
  type PromSeries,
  buildQueries,
  clientLabel,
  MAX_CLIENT_MEMORY,
  ipOf,
  macHash,
  mapPrometheus,
  newTransitionState,
  shortName,
  transitions,
} from '../src/adapters/prometheus-map.ts';

// One real poll against a lab Prometheus (node_exporter x3, cAdvisor, nvidia_gpu_exporter, unpoller, blackbox,
// Technitium), anonymised: 10.20.0.0/24, locally administered MACs, generic names.
const load = (): PromData =>
  JSON.parse(readFileSync(new URL('./fixtures/prom-poll.json', import.meta.url), 'utf8')) as PromData;
const index = (ents: Entity[]) => new Map(ents.map((e) => [e.id, e]));
const val = (list: PromSeries[] | undefined, pred: (m: Record<string, string>) => boolean) =>
  Number(list!.find((s) => pred(s.metric))!.value[1]);

test('helpers: ipOf, shortName, clientLabel', () => {
  assert.equal(ipOf('10.0.0.2:9100'), '10.0.0.2');
  assert.equal(ipOf('[fd00::2]:9100'), 'fd00::2');
  assert.equal(ipOf('http://10.0.0.9:8080/ping'), '10.0.0.9');
  assert.equal(ipOf('nas.lan:9100'), undefined);
  assert.equal(ipOf('cadvisor:8080'), undefined);
  assert.equal(shortName('Atlas.home.arpa'), 'atlas');
  assert.equal(shortName('10.0.0.2'), '10.0.0.2');
  assert.equal(clientLabel('Printer', 'HP Inc.', '02:00:00:00:00:01'), 'Printer');
  assert.equal(clientLabel('02:00:00:00:00:01', 'Tp-Link Technologies Co.,Ltd.', '02:00:00:00:00:01'), 'Tp-Link 00:01');
  assert.equal(clientLabel('', undefined, '02:00:00:00:00:01'), 'client 00:01');
});

test('queries: a fixed handful, host label threaded through, label name sanitised', () => {
  const q = buildQueries({ hostLabel: 'machine"} or vector(1) #' });
  assert.equal(Object.keys(q).length, 10);
  assert.match(q.cadvisor, /by \(name, image, instance, job, machineorvector1\)/);
  assert.match(buildQueries().gpu, /by \(instance, job, uuid, host\)/);
  for (const expr of Object.values(buildQueries())) assert.doesNotMatch(expr, /undefined/);
});

test('queries: the rate window reaches every rate() but the Pi-hole one, and changes nothing else', () => {
  const def = buildQueries();
  const wide = buildQueries({ rateWindow: '2m' });
  assert.deepEqual(buildQueries({ rateWindow: '15s' }), def, '15s is the default');
  for (const [name, q] of Object.entries(def))
    assert.equal(wide[name as keyof typeof wide], q.replaceAll('[15s]', '[2m]'), name);
  assert.doesNotMatch(Object.values(wide).join(' '), /\[15s\]/);
  assert.match(wide.dns, /rate\(pihole_dns_queries_today\[5m\]\)/);
});

test('node_exporter: one host per nodename with merge keys and metrics', () => {
  const { entities } = mapPrometheus(load());
  const hosts = entities.filter((e) => e.kind === 'host');
  assert.deepEqual(
    hosts.map((h) => h.id),
    ['prom:host:atlas', 'prom:host:kiosk', 'prom:host:nimbus'],
  );
  const atlas = index(entities).get('prom:host:atlas')!;
  assert.deepEqual(atlas.keys, ['host:atlas', 'ip:10.20.0.201']);
  assert.equal(atlas.status, 'ok');
  assert.ok(!atlas.weak);
  const m = atlas.metrics!;
  for (const k of ['cpu', 'mem', 'disk']) assert.ok(m[k] >= 0 && m[k] <= 1, `${k} is a fraction`);
  for (const k of ['memTotal', 'load', 'temp', 'rx', 'tx', 'uptime', 'cores']) assert.ok(k in m, k);
  assert.ok(m.temp > 5 && m.temp < 120);
  assert.match(atlas.detail!, /Linux .* cpu .* GB · up \d+d/);
});

test('node_exporter: hostLabel picks the name; up == 0 marks the host down without stale metrics', () => {
  const data = load();
  for (const s of data.nodeInfo!) s.metric.host = `${s.metric.nodename.toUpperCase()}.example.lan`;
  data.down = [{ metric: { __name__: 'up', job: 'node', instance: '10.20.0.2:9100' }, value: [0, '0'] }];
  const by = index(mapPrometheus(data, { hostLabel: 'host' }).entities);
  const nimbus = by.get('prom:host:nimbus')!;
  assert.equal(nimbus.status, 'down');
  assert.equal(nimbus.metrics, undefined);
  assert.match(nimbus.detail!, /not answering/);
});

test('nvidia: GPU metrics land on the host named by the host label', () => {
  const data = load();
  const atlas = index(mapPrometheus(data).entities).get('prom:host:atlas')!;
  const g = (k: string) => val(data.gpu, (m) => m.lsky_m === k);
  assert.equal(atlas.metrics!.gpuTemp, Math.round(g('gpuTemp')));
  assert.equal(atlas.metrics!.gpuMem, Math.round(g('gpuMem') * 1000) / 1000);
  assert.equal(atlas.metrics!.power, Math.round(g('power') * 10) / 10);
  assert.ok('gpu' in atlas.metrics!);
});

test('nvidia: unlabelled GPU goes to the only host, or is skipped when there are several', () => {
  const data = load();
  for (const s of data.gpu!) delete s.metric.host;
  const several = index(mapPrometheus(data).entities);
  for (const id of ['prom:host:atlas', 'prom:host:kiosk', 'prom:host:nimbus'])
    assert.ok(!('gpuTemp' in several.get(id)!.metrics!));
  data.nodeInfo = data.nodeInfo!.filter((s) => s.metric.nodename === 'kiosk');
  assert.ok('gpuTemp' in index(mapPrometheus(data).entities).get('prom:host:kiosk')!.metrics!);
});

test('nvidia: a GPU host node_exporter does not cover becomes a weak host (decorates e.g. Docker)', () => {
  const data = load();
  data.nodeInfo = [];
  const by = index(mapPrometheus(data).entities);
  const h = by.get('prom:host:atlas')!;
  assert.equal(h.weak, true);
  assert.deepEqual(h.keys, ['host:atlas']);
  assert.ok('gpuTemp' in h.metrics!);
});

test('cAdvisor: weak services keyed by container name, cpu as a fraction of the host', () => {
  const data = load();
  const { entities } = mapPrometheus(data);
  const svcs = entities.filter((e) => e.id.startsWith('prom:svc:'));
  assert.equal(svcs.length, new Set(data.cadvisor!.filter((s) => s.metric.name).map((s) => s.metric.name)).size);
  const agent = index(entities).get('prom:svc:atlas/agent')!;
  assert.equal(agent.kind, 'service');
  assert.equal(agent.weak, true);
  assert.deepEqual(agent.keys, ['svc:agent']);
  assert.equal(agent.parent, 'key:host:atlas');
  const cores = val(data.node, (m) => m.lsky_m === 'cores' && m.instance === '10.20.0.201:9100');
  const raw = val(data.cadvisor, (m) => m.lsky_m === 'cpu' && m.name === 'agent');
  assert.equal(agent.metrics!.cpu, Math.round((raw / cores) * 1000) / 1000);
  assert.ok(agent.metrics!.memBytes > 0);
  assert.ok('rx' in agent.metrics! && 'tx' in agent.metrics!);
  // homeassistant runs with network_mode: host; cAdvisor reports the host's NICs for it, which must not count.
  assert.ok(!('rx' in index(entities).get('prom:svc:atlas/homeassistant')!.metrics!));
});

test('UniFi: gateway is the core with WAN rates; devices and clients hang off it', () => {
  const data = load();
  const { entities, edges } = mapPrometheus(data, { clientNames: true });
  const by = index(entities);
  const core = by.get('prom:core')!;
  assert.equal(core.kind, 'core');
  assert.equal(core.label, 'UDM-Pro');
  assert.equal(core.keys![0], 'core');
  assert.match(core.keys![1], /^mac:[0-9a-f]{10}$/);
  assert.equal(core.metrics!.rx, Math.round(val(data.unifi, (m) => m.lsky_m === 'wanRx')));
  assert.equal(core.metrics!.tx, Math.round(val(data.unifi, (m) => m.lsky_m === 'wanTx')));
  assert.ok(core.metrics!.latency > 0 && core.metrics!.latency < 1);
  assert.equal(core.metrics!.clients, new Set(data.unifiClients!.map((s) => s.metric.mac)).size);

  const devs = entities.filter((e) => e.kind === 'device');
  assert.deepEqual(devs.map((d) => d.label).sort(), ['AC LR', 'UAP-nanoHD', 'USW-24-G2']);
  for (const d of devs) {
    assert.equal(d.parent, 'key:core');
    assert.ok(d.keys!.some((k) => /^mac:[0-9a-f]{10}$/.test(k)) && d.keys!.some((k) => k.startsWith('ip:')));
    assert.match(d.id, /^prom:dev:[0-9a-f]{10}$/);
  }
  assert.equal(devs.find((d) => d.label === 'AC LR')!.status, 'down', 'uptime 0 = offline');
  const ap = devs.find((d) => d.label === 'UAP-nanoHD')!;
  assert.equal(ap.status, 'ok');
  assert.ok(ap.metrics!.clients > 0 && ap.metrics!.rx > 0);

  const clients = entities.filter((e) => e.kind === 'client');
  const hue = clients.find((c) => c.label === 'Philips-Hue')!;
  assert.equal(hue.parent, 'prom:core', 'wired to the gateway');
  assert.ok(hue.keys!.includes('ip:10.20.0.101'));
  const phone = clients.find((c) => c.label === 'MacBookPro')!;
  assert.equal(phone.parent, ap.id);
  // UniFi's "transmit" is toward the client, i.e. the client's download.
  assert.equal(
    phone.metrics!.rx,
    Math.round(val(data.unifiClients, (m) => m.lsky_m === 'rx' && m.name === 'MacBookPro')),
  );
  assert.ok(
    clients.every((c) => !/^([0-9a-f]{2}:){5}/.test(c.label)),
    'MAC-named clients get a vendor label',
  );

  // Two of the clients are our node_exporter hosts: links to them, not duplicate client bodies.
  assert.ok(!clients.some((c) => c.keys!.includes('ip:10.20.0.201') || c.keys!.includes('ip:10.20.0.2')));
  assert.deepEqual(edges.map((e) => [e.from, e.to, e.kind]).sort(), [
    ['prom:core', 'key:ip:10.20.0.2', 'net'],
    ['prom:core', 'key:ip:10.20.0.201', 'net'],
  ]);
  assert.ok(edges.every((e) => typeof e.rate === 'number'));
});

test('UniFi: WAN status 0 on an up gateway is a warning', () => {
  const data = load();
  data.unifi!.find((s) => s.metric.lsky_m === 'wanUp')!.value[1] = '0';
  assert.equal(index(mapPrometheus(data).entities).get('prom:core')!.status, 'warn');
});

test('blackbox: probes with parents, latency and up', () => {
  const data = load();
  const probes = mapPrometheus(data).entities.filter((e) => e.kind === 'probe');
  assert.equal(probes.length, new Set(data.probes!.map((s) => `${s.metric.job}/${s.metric.instance}`)).size);
  const plex = probes.find((p) => p.label === 'Plex')!;
  assert.equal(plex.id, 'prom:probe:http/http://10.20.0.201:32400/identity');
  assert.equal(plex.parent, 'key:svc:binhex-plex', 'matched a cAdvisor container by name');
  assert.equal(probes.find((p) => p.label === 'Home Assistant')!.parent, 'key:svc:homeassistant');
  assert.equal(probes.find((p) => p.label === 'Technitium')!.parent, '~technitium', 'no container: label ref');
  const ping = probes.find((p) => p.id === 'prom:probe:ping/1.1.1.1')!;
  assert.equal(ping.parent, 'key:core');
  assert.equal(ping.status, 'ok');
  assert.equal(ping.metrics!.up, 1);
  assert.ok(ping.metrics!.latency > 0);

  for (const s of data.probes!) if (s.metric.instance === '1.1.1.1' && s.metric.lsky_m === 'up') s.value[1] = '0';
  const failing = mapPrometheus(data).entities.find((e) => e.id === 'prom:probe:ping/1.1.1.1')!;
  assert.equal(failing.status, 'crit');
  assert.equal(failing.metrics!.up, 0);
});

test('DNS: Technitium becomes a weak service on the host with its address', () => {
  const dns = index(mapPrometheus(load()).entities).get('prom:dns:technitium/10.20.0.2:5380')!;
  assert.equal(dns.kind, 'service');
  assert.equal(dns.weak, true);
  assert.deepEqual(dns.keys, ['app:technitium']);
  assert.equal(dns.parent, 'key:ip:10.20.0.2');
  assert.ok('qps' in dns.metrics! && 'blocked' in dns.metrics!);
});

test('presets with no data contribute nothing; empty Prometheus = empty sky', () => {
  assert.deepEqual(mapPrometheus({}), { entities: [], edges: [], clientIds: [] });
  const only = mapPrometheus({ probes: load().probes });
  assert.ok(only.entities.every((e) => e.kind === 'probe'));
});

test('ids are unique and prefixed', () => {
  const { entities } = mapPrometheus(load());
  assert.equal(new Set(entities.map((e) => e.id)).size, entities.length);
  for (const e of entities) {
    assert.match(e.id, /^prom:/);
    assert.equal(e.source, 'prometheus');
  }
});

test('transitions: silent baseline, then state changes and new clients, capped per poll', () => {
  const st = newTransitionState();
  const data = load();
  assert.deepEqual(transitions(st, mapPrometheus(data).entities), [], 'first poll is the baseline');
  assert.deepEqual(transitions(st, mapPrometheus(data).entities), [], 'nothing changed');

  for (const s of data.probes!) if (s.metric.instance === '1.1.1.1' && s.metric.lsky_m === 'up') s.value[1] = '0';
  data.down = [{ metric: { job: 'node', instance: '10.20.0.2:9100' }, value: [0, '0'] }];
  data.unifiClients!.push({
    metric: { lsky_m: 'rx', mac: '02:00:00:00:99:99', name: 'New-Laptop', ap_name: 'UAP-nanoHD' },
    value: [0, '10'],
  });
  const evs = transitions(st, mapPrometheus(data).entities);
  assert.deepEqual(
    evs.map((e) => [e.level, e.text, e.target]),
    [
      ['crit', 'nimbus is down', 'prom:host:nimbus'],
      ['info', 'client 99:99 joined the network', `prom:client:${macHash('02:00:00:00:99:99')}`],
      ['crit', 'Cloudflare probe failing', 'prom:probe:ping/1.1.1.1'],
    ],
  );

  const recovered = load();
  for (const s of recovered.unifi!) if (s.metric.lsky_m === 'uptime') s.value[1] = '100'; // AC LR comes online
  const back = transitions(st, mapPrometheus(recovered).entities);
  assert.ok(back.some((e) => e.text === 'nimbus is back up' && e.level === 'info'));
  assert.ok(back.some((e) => e.text === 'Cloudflare probe recovered'));
  assert.ok(back.some((e) => e.text === 'AC LR is back online'));

  // Everything failing at once: crit lines first, then one summary line, never more than 5.
  for (const s of recovered.probes!) if (s.metric.lsky_m === 'up') s.value[1] = '0';
  const storm = transitions(st, mapPrometheus(recovered).entities);
  assert.equal(storm.length, 5);
  assert.ok(storm.slice(0, 4).every((e) => e.level === 'crit'));
  assert.match(storm[4].text, /^…and \d+ more changes$/);
});

const ser = (m: Record<string, string>, v: string | number = 1): PromSeries => ({ metric: m, value: [0, String(v)] });

test('nvidia: a GPU near its slowdown threshold (or throttling) warns on the host; a cool one does not', () => {
  const g = (k: string, v: number): PromSeries => ser({ lsky_m: k, host: 'atlas', uuid: 'u1' }, v);
  const run = (extra: PromSeries[]) => {
    const data = load();
    data.gpu = [g('gpuTemp', 91), ...extra];
    return index(mapPrometheus(data).entities).get('prom:host:atlas')!;
  };
  assert.equal(run([g('gpuTempMax', 95)]).status, 'warn', '91 is within 5 of a 95 slowdown');
  assert.match(run([g('gpuTempMax', 95)]).detail!, /GPU hot 91/);
  assert.equal(run([g('gpuTempMax', 105)]).status, 'ok', 'a card with a higher limit is not hot yet');
  assert.equal(run([]).status, 'warn', 'no threshold reported: absolute fallback');
  const cool = load();
  cool.gpu = [g('gpuTemp', 60), g('gpuTempMax', 95)];
  assert.equal(index(mapPrometheus(cool).entities).get('prom:host:atlas')!.status, 'ok');
  const throttling = load();
  throttling.gpu = [g('gpuTemp', 60), g('gpuThrottle', 1)];
  assert.equal(index(mapPrometheus(throttling).entities).get('prom:host:atlas')!.status, 'warn');
  // A GPU host node_exporter does not know: the weak decorating host carries the warning too.
  const weak = load();
  weak.nodeInfo = [];
  weak.gpu = [g('gpuTemp', 91), g('gpuTempMax', 95)];
  assert.equal(index(mapPrometheus(weak).entities).get('prom:host:atlas')!.status, 'warn');
});

test('cAdvisor: queries exclude nameless and path-like cgroups; containers are capped, biggest memory kept', () => {
  const q = buildQueries().cadvisor;
  assert.match(q, /name!=""/);
  assert.match(q, /name!~"\.\*\/\.\*\|\[0-9a-f\]\{64\}"/);
  const data = load();
  data.cadvisor = data.cadvisor!.filter((s) => s.metric.lsky_m === 'cores');
  for (let i = 0; i < 120; i++)
    data.cadvisor.push(
      ser(
        { lsky_m: 'memBytes', name: `c${String(i).padStart(3, '0')}`, instance: 'x:1', job: 'cadvisor', host: 'atlas' },
        1000 + i,
      ),
    );
  const svcs = mapPrometheus(data).entities.filter((e) => e.id.startsWith('prom:svc:'));
  assert.equal(svcs.length, 80);
  assert.ok(svcs.some((e) => e.label === 'c119') && !svcs.some((e) => e.label === 'c000'));
});

test('UniFi: clients are anonymous by default, capped busiest-first, still all counted', () => {
  const data = load();
  const named = data.unifiClients!.find((s) => s.metric.name && !/^([0-9a-f]{2}:){5}/i.test(s.metric.name))!.metric
    .name;
  const plain = mapPrometheus(data);
  const labels = plain.entities.filter((e) => e.kind === 'client').map((e) => e.label);
  assert.ok(!labels.includes(named), 'hostname hidden by default');
  assert.ok(mapPrometheus(data, { clientNames: true }).entities.some((e) => e.kind === 'client' && e.label === named));

  const capped = mapPrometheus(data, { maxClients: 2 });
  const shown = capped.entities.filter((e) => e.kind === 'client');
  assert.equal(shown.length, 2);
  assert.equal(capped.clientIds.length, plain.clientIds.length, 'all clients tracked');
  assert.equal(
    capped.entities.find((e) => e.kind === 'core')!.metrics!.clients,
    plain.entities.find((e) => e.kind === 'core')!.metrics!.clients,
  );
  const rate = (e: Entity) => (e.metrics!.rx ?? 0) + (e.metrics!.tx ?? 0);
  const all = plain.entities
    .filter((e) => e.kind === 'client')
    .map(rate)
    .sort((a, b) => b - a);
  assert.deepEqual(
    shown.map(rate).sort((a, b) => b - a),
    all.slice(0, 2),
  );
});

test('transitions: the client display cap cannot fake a join', () => {
  const st = newTransitionState();
  const data = load();
  const first = mapPrometheus(data, { maxClients: 1 });
  transitions(st, first.entities, 5, first.clientIds);
  const second = mapPrometheus(data, { maxClients: 2 }); // one more client now fits on screen
  assert.deepEqual(
    transitions(st, second.entities, 5, second.clientIds).filter((e) => /joined/.test(e.text)),
    [],
  );
});

test('blackbox: probes are capped, failing ones always kept', () => {
  const data = load();
  data.probes = [];
  for (let i = 0; i < 100; i++)
    data.probes.push(ser({ lsky_m: 'up', job: 'ping', instance: `10.9.0.${i}` }, i === 99 ? 0 : 1));
  const probes = mapPrometheus(data).entities.filter((e) => e.kind === 'probe');
  assert.equal(probes.length, 60);
  assert.ok(probes.some((e) => e.id === 'prom:probe:ping/10.9.0.99' && e.status === 'crit'));
});

test('UniFi: devices are capped but the gateway always survives', () => {
  const data = load();
  const base = data.unifiDevices![0].metric;
  for (let i = 0; i < 60; i++)
    data.unifiDevices!.push(
      ser({ ...base, name: `zz-sw-${i}`, mac: `02:aa:00:00:00:${String(i).padStart(2, '0')}`, type: 'usw' }),
    );
  const { entities } = mapPrometheus(data);
  assert.equal(entities.filter((e) => e.kind === 'device').length, 40);
  assert.equal(entities.filter((e) => e.kind === 'core').length, 1);
});

test('host temperature prefers CPU chips and only then falls back to the hottest sensor', () => {
  const t = (buildQueries().node as string).split('\n').join(' ');
  assert.match(
    t,
    /node_hwmon_temp_celsius\{chip=~"platform_coretemp\.\*\|\.\*k10temp\.\*\|\.\*cpu_thermal\.\*\|thermal_thermal_zone\.\*"\} > 5 < 120\) or max by/,
  );
});

test("UniFi: live SNMP WAN counters (snmp-exporter) win over unpoller's 20 s controller rate", () => {
  assert.match(
    buildQueries().unifi,
    /rate\(ifHCInOctets\[15s\]\) and on \(ifDescr\) label_replace\(unpoller_device_wan_receive_rate_bytes/,
  );
  const data = load();
  data.unifi!.push(
    { metric: { lsky_m: 'snmpWanRx' }, value: [1797126508.9, '123456.4'] },
    { metric: { lsky_m: 'snmpWanTx' }, value: [1797126508.9, '789.6'] },
  );
  const core = index(mapPrometheus(data, { clientNames: true }).entities).get('prom:core')!;
  assert.equal(core.metrics!.rx, 123456);
  assert.equal(core.metrics!.tx, 790);
});

test('UniFi: SNMP cpu and temperature (matched by device name) win over unpoller; absent = unpoller as before', () => {
  assert.match(buildQueries().unifi, /1 - sum by \(name\) \(rate\(ssCpuRawIdle\[15s\]\)\)/);
  const base = mapPrometheus(load(), { clientNames: true }).entities;
  const data = load();
  const gw = data.unifiDevices!.find((s) => /^(udm|ugw|usg|uxg|ucg|udr|uck)/i.test(s.metric.type ?? ''))!.metric.name;
  data.unifi!.push(
    { metric: { lsky_m: 'snmpCpu', name: gw }, value: [1797126508.9, '0.4321'] },
    { metric: { lsky_m: 'snmpTemp', name: gw }, value: [1797126508.9, '61.25'] },
  );
  const core = index(mapPrometheus(data, { clientNames: true }).entities).get('prom:core')!;
  assert.equal(core.metrics!.cpu, 0.432);
  assert.equal(core.metrics!.temp, 61.3);
  assert.notEqual(index(base).get('prom:core')!.metrics!.cpu, 0.432);
});

test('clients: ids and keys carry a short stable hash, never the MAC, unless clientNames is on', () => {
  const data = load();
  const a = mapPrometheus(data);
  const b = mapPrometheus(data);
  const clients = a.entities.filter((e) => e.kind === 'client');
  assert.ok(clients.length > 0);
  for (const c of clients) {
    assert.match(c.id, /^prom:client:[0-9a-f]{10}$/);
    assert.ok(c.keys!.some((k) => /^mac:[0-9a-f]{10}$/.test(k)));
    assert.ok(!JSON.stringify({ ...c, parent: undefined }).includes('02:00:00'), 'no raw MAC in the entity');
  }
  assert.ok(a.edges.every((e) => !/prom:net:.*:.*:/.test(e.id)));
  assert.deepEqual(a.clientIds, b.clientIds, 'stable across polls');
  assert.ok(a.clientIds.every((id) => /^prom:client:[0-9a-f]{10}$/.test(id)));
  const named = mapPrometheus(data, { clientNames: true });
  assert.ok(named.clientIds.every((id) => /^prom:client:(02:00:[0-9a-f:]+)$/.test(id)));
});

test('hosts and DNS servers are capped; down hosts always survive', () => {
  const data = load();
  data.nodeInfo = [];
  for (let i = 0; i < 130; i++)
    data.nodeInfo.push(
      ser(
        {
          lsky_m: 'info',
          job: 'node',
          instance: `10.8.${Math.floor(i / 200)}.${i}:9100`,
          nodename: `h${String(i).padStart(3, '0')}`,
        },
        1,
      ),
    );
  data.down = [{ metric: { job: 'node', instance: '10.8.0.129:9100' }, value: [0, '0'] }];
  const hosts = mapPrometheus(data).entities.filter((e) => e.kind === 'host' && !e.weak);
  assert.equal(hosts.length, 100);
  assert.ok(hosts.some((e) => e.id === 'prom:host:h129' && e.status === 'down'));

  data.dns = [];
  for (let i = 0; i < 30; i++)
    data.dns.push(ser({ lsky_m: 'technitium.qps', job: 'dns', instance: `10.7.0.${i}:5380` }, 1));
  assert.equal(mapPrometheus(data).entities.filter((e) => e.id.startsWith('prom:dns:')).length, 20);
});

test('DNS cap keeps down servers first, then a stable order', () => {
  const data = load();
  data.dns = [];
  for (let i = 0; i < 30; i++)
    data.dns.push(ser({ lsky_m: 'technitium.qps', job: 'dns', instance: `10.7.0.${i}:5380` }, 1));
  data.down = ['10.7.0.28:5380', '10.7.0.29:5380'].map((instance) => ({
    metric: { job: 'dns', instance },
    value: [0, '0'],
  }));
  const ids = () =>
    mapPrometheus(data)
      .entities.filter((e) => e.id.startsWith('prom:dns:'))
      .map((e) => e.id);
  const first = ids();
  assert.equal(first.length, 20);
  assert.ok(
    first.includes('prom:dns:technitium/10.7.0.28:5380') && first.includes('prom:dns:technitium/10.7.0.29:5380'),
  );
  assert.deepEqual(ids(), first, 'stable across polls');
});

test('device and gateway ids/keys never carry the raw MAC', () => {
  const data = load();
  const raw = new Set(
    data
      .unifi!.concat(data.unifiDevices ?? [])
      .map((s) => s.metric.mac)
      .filter(Boolean),
  );
  const { entities } = mapPrometheus(data);
  for (const e of entities.filter((x) => x.kind === 'device' || x.kind === 'core'))
    for (const text of [e.id, ...(e.keys ?? [])])
      for (const mac of raw) assert.ok(!text.includes(mac!.toLowerCase()), text);
  const again = mapPrometheus(data)
    .entities.filter((x) => x.kind === 'device')
    .map((x) => x.id);
  assert.deepEqual(
    again,
    entities.filter((x) => x.kind === 'device').map((x) => x.id),
  );
});

test('transitions: past the client memory cap joins are not re-announced every poll', () => {
  const st = newTransitionState();
  const mk = (n: number, from = 0) => {
    const ids = Array.from({ length: n }, (_, i) => `prom:client:${String(from + i).padStart(10, '0')}`);
    const entities: Entity[] = ids.slice(0, 3).map((id) => ({
      id,
      kind: 'client',
      label: id.slice(-3),
      status: 'ok',
      source: 'prometheus',
      metrics: {},
    }));
    return { entities, ids };
  };
  const base = mk(MAX_CLIENT_MEMORY);
  transitions(st, base.entities, 5, base.ids); // baseline, memory now full
  const extra = mk(3, MAX_CLIENT_MEMORY); // three newcomers, on screen, with memory full
  const ids = [...base.ids, ...extra.ids];
  const first = transitions(st, extra.entities, 5, ids);
  assert.deepEqual(
    first.map((e) => e.level),
    ['warn'],
    'one cap notice, no joins',
  );
  for (let i = 0; i < 3; i++) assert.deepEqual(transitions(st, extra.entities, 5, ids), [], 'silent afterwards');
  assert.equal(st.clients.size, MAX_CLIENT_MEMORY);

  // Clients that left make room: the newcomers are then announced exactly once.
  const lean = mk(3, MAX_CLIENT_MEMORY);
  const joined = transitions(st, lean.entities, 5, lean.ids).filter((e) => /joined/.test(e.text));
  assert.equal(joined.length, 3);
  assert.deepEqual(transitions(st, lean.entities, 5, lean.ids), []);
});
