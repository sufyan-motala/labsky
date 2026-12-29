// Pure Prometheus query results -> labsky shapes. Kept free of I/O so it can be tested from fixtures.
//
// One poll runs a fixed handful of instant queries (see `buildQueries`). Each query batches several expressions with
// `or`, tagging every expression's result with a `lsky_m` label naming the metric it produces, so a whole preset costs
// one round trip. A preset contributes only when its queries return data: nothing to configure.
import { createHash } from 'node:crypto';
import type { Edge, Entity, Status } from '@labsky/model';
import type { NewEvent } from '../store.ts';
import { guessCategory } from './category.ts';
import { shortHost } from './keys.ts';
import { redactUrl } from './util.ts';

export interface PromSeries {
  metric: Record<string, string>;
  value: [number, string];
}

export interface PromOptions {
  /** A label (added by your scrape config) naming the machine a target belongs to, e.g. `host`. */
  hostLabel?: string;
  /** Draw clients under their UniFi hostname. Off by default: names are personal data on a screen people walk past. */
  clientNames?: boolean;
  /** At most this many `client` bodies (busiest first); they are all still counted. Default 40. */
  maxClients?: number;
  /** Window of the rate() queries, a Prometheus duration. Goes into PromQL as is: config.ts validates it. Default 15s. */
  rateWindow?: string;
}

// Entity caps so a big lab cannot drown a small kiosk. The busiest / most interesting survive; the rest are only counted.
const MAX_CONTAINERS = 80;
const MAX_DEVICES = 40;
const MAX_PROBES = 60;
// Hosts (node_exporter machines + GPU-only extras) and DNS servers: a mislabelled scrape config can mint one series per
// pod/VM, so these are capped like everything else. Hosts that are down or hot always make the cut, then alphabetical.
const MAX_HOSTS = 100;
const MAX_DNS = 20;
const DEFAULT_MAX_CLIENTS = 40;
// A GPU is "hot" this close to its own slowdown threshold (or at this temperature when the exporter reports none).
const GPU_HOT_MARGIN = 5;
const GPU_HOT_FALLBACK = 85;

export type QueryName =
  'nodeInfo' | 'node' | 'down' | 'gpu' | 'cadvisor' | 'unifiDevices' | 'unifi' | 'unifiClients' | 'probes' | 'dns';

export type PromData = Partial<Record<QueryName, PromSeries[]>>;

const M = 'lsky_m';
// Short enough to follow a 1-5 s scrape (>= 3 samples at the slowest): a 2m window made every cpu/net/WAN number lag by a minute or more.
// A slower scrape needs a wider one (LABSKY_PROMETHEUS_RATE_WINDOW).
const DEFAULT_RATE = '15s';
const SNMP_CPU_TICKS = [
  'ssCpuRawUser',
  'ssCpuRawNice',
  'ssCpuRawSystem',
  'ssCpuRawIdle',
  'ssCpuRawWait',
  'ssCpuRawSoftIRQ',
];
// The gateway's WAN interface, discovered rather than configured: unpoller labels every WAN series with its `port`
// (UDM Pro: eth8 = WAN1, eth9 = WAN2), and snmp_exporter's if_mib names the same interface in `ifDescr`. Joining the two
// follows a failover or a moved cable by itself. No snmp_exporter (or no unpoller) = empty result = the unpoller rate is used.
const wanPorts = (m: 'receive' | 'transmit') =>
  `label_replace(unpoller_device_wan_${m}_rate_bytes, "ifDescr", "$1", "port", "(.*)")`;

// Interfaces that carry no traffic of their own (loopback, container/VM plumbing, tunnels) or carry it twice
// (bridges and bonds sit on top of a physical NIC, VLAN sub-interfaces `eth0.10` on top of their parent).
// What is left is the physical NICs, so a host's rx/tx is what actually crossed its wire.
const VIRTUAL_IF =
  'lo|veth.*|docker.*|br.*|virbr.*|vmbr.*|bond.*|team.*|tun.*|tap.*|wg.*|vnet.*|cali.*|flannel.*|cni.*|kube.*|' +
  'tailscale.*|zt.*|fw.*|dummy.*|lxc.*|lxd.*|ip6tnl.*|sit.*|gre.*|erspan.*|vxlan.*|shim.*|macvlan.*|macvtap.*|ifb.*|.*[.].*';
// Pseudo and in-memory filesystems (squashfs/iso images are always 100% full by design).
const VIRTUAL_FS =
  'tmpfs|overlay|squashfs|nsfs|devtmpfs|ramfs|rootfs|autofs|proc|sysfs|cgroup.*|fuse.lxcfs|fuse.gvfsd-fuse|iso9660|udf|efivarfs|tracefs|debugfs';
// cAdvisor reports a host-network container with the host's interfaces; seeing a bridge or veth means "host netns".
const HOST_NETNS_IF = 'docker0|br-.*|veth.*|bond.*|br[0-9]+|vmbr.*|virbr.*';
// cAdvisor leaves `name` empty for plain cgroups (systemd slices, the root); this also drops path-like and bare 64-hex
// ids some setups report, so only real named containers become bodies.
const NOT_CONTAINER = '.*/.*|[0-9a-f]{64}';
const GATEWAY_TYPES = /^(udm|ugw|usg|uxg|ucg|udr|uck)/i;

const tag = (key: string, expr: string) => `label_replace(${expr}, "${M}", "${key}", "", "")`;
const batch = (parts: [string, string][]) => parts.map(([k, e]) => tag(k, e)).join(' or ');

/** The instant queries one poll runs. Labels in `by (...)` that a series lacks are simply absent. */
export function buildQueries(opts: PromOptions = {}): Record<QueryName, string> {
  const h = hostLabelOf(opts);
  const RATE = opts.rateWindow ?? DEFAULT_RATE;
  const snmpRate = (m: string) => `sum by (name) (rate(${m}[${RATE}]))`;
  const N = 'instance, job';
  const G = `instance, job, uuid, ${h}`;
  const C = `name, image, instance, job, ${h}`;
  const D = 'name, site_name, source';
  const CL = 'mac, name, ip, oui, ap_name, sw_name, gw_name, wired';
  const P = 'job, instance, name';
  const S = `instance, job, ${h}`;
  const ifs = `device!~"${VIRTUAL_IF}"`;
  const fs = `fstype!~"${VIRTUAL_FS}"`;
  return {
    // last_over_time keeps a host that stopped answering on screen (as down) instead of letting it vanish.
    nodeInfo: 'last_over_time(node_uname_info[6h])',
    node: batch([
      ['cores', `count by (${N}) (node_cpu_seconds_total{mode="idle"})`],
      ['cpu', `1 - avg by (${N}) (rate(node_cpu_seconds_total{mode="idle"}[${RATE}]))`],
      ['mem', `1 - sum by (${N}) (node_memory_MemAvailable_bytes) / sum by (${N}) (node_memory_MemTotal_bytes)`],
      ['memTotal', `sum by (${N}) (node_memory_MemTotal_bytes)`],
      ['load', `max by (${N}) (node_load1)`],
      // Disconnected sensors read -128/127/255 and some chips report 0: keep plausible readings only.
      // The host's temperature is its CPU: a hotter NVMe or a sensor on another chip must not read as the host. CPU chips
      // first (coretemp/k10temp/cpu_thermal/acpi zone); only a host with none of them falls back to the hottest sensor.
      [
        'temp',
        `max by (${N}) (node_hwmon_temp_celsius{chip=~"platform_coretemp.*|.*k10temp.*|.*cpu_thermal.*|thermal_thermal_zone.*"} > 5 < 120) or max by (${N}) (node_hwmon_temp_celsius > 5 < 120)`,
      ],
      ['rx', `sum by (${N}) (rate(node_network_receive_bytes_total{${ifs}}[${RATE}]))`],
      ['tx', `sum by (${N}) (rate(node_network_transmit_bytes_total{${ifs}}[${RATE}]))`],
      ['disk', `max by (${N}) (1 - node_filesystem_avail_bytes{${fs}} / (node_filesystem_size_bytes{${fs}} > 0))`],
      ['uptime', `max by (${N}) (time() - node_boot_time_seconds)`],
    ]),
    down: 'up == 0',
    gpu: batch([
      ['gpu', `max by (${G}) (nvidia_smi_utilization_gpu_ratio)`],
      ['gpuMem', `max by (${G}) (nvidia_smi_memory_used_bytes) / max by (${G}) (nvidia_smi_memory_total_bytes > 0)`],
      ['power', `max by (${G}) (nvidia_smi_power_draw_watts)`],
      ['gpuTemp', `max by (${G}) (nvidia_smi_temperature_gpu)`],
      ['gpuTempMax', `max by (${G}) (nvidia_smi_temperature_threshold_slowdown_celsius > 0)`],
      // 1 while the driver is actively throttling for heat.
      [
        'gpuThrottle',
        `max by (${G}) (nvidia_smi_clocks_event_reasons_hw_thermal_slowdown or nvidia_smi_clocks_event_reasons_sw_thermal_slowdown)`,
      ],
    ]),
    cadvisor: batch([
      ['cpu', `sum by (${C}) (rate(container_cpu_usage_seconds_total{name!="",name!~"${NOT_CONTAINER}"}[${RATE}]))`],
      ['memBytes', `sum by (${C}) (container_memory_working_set_bytes{name!="",name!~"${NOT_CONTAINER}"})`],
      [
        'rx',
        `sum by (${C}) (rate(container_network_receive_bytes_total{name!="",name!~"${NOT_CONTAINER}",interface!~"lo|tunl.*|sit.*|ip6tnl.*"}[${RATE}])) unless on (name, instance) count by (name, instance) (container_network_receive_bytes_total{interface=~"${HOST_NETNS_IF}"})`,
      ],
      [
        'tx',
        `sum by (${C}) (rate(container_network_transmit_bytes_total{name!="",name!~"${NOT_CONTAINER}",interface!~"lo|tunl.*|sit.*|ip6tnl.*"}[${RATE}])) unless on (name, instance) count by (name, instance) (container_network_receive_bytes_total{interface=~"${HOST_NETNS_IF}"})`,
      ],
      ['cores', `max by (instance, job, ${h}) (machine_cpu_cores)`],
    ]),
    unifiDevices: 'unpoller_device_info',
    unifi: batch([
      ['uptime', `max by (${D}) (unpoller_device_uptime_seconds)`],
      ['cpu', `max by (${D}) (unpoller_device_cpu_utilization_ratio)`],
      // Optional straight-from-the-device values over SNMP (snmp_exporter, net-snmp UCD/host MIBs; target label `name` = the UniFi
      // device name). CPU: live tick rates (gateway, switch), else hrProcessorLoad (APs, a 1 min average). Win over unpoller's.
      [
        'snmpCpu',
        `1 - ${snmpRate('ssCpuRawIdle')} / (${SNMP_CPU_TICKS.map(snmpRate).join(' + ')}) or avg by (name) (hrProcessorLoad) / 100`,
      ],
      ['snmpTemp', 'max by (name) (lmTempSensorsValue{lmTempSensorsDevice="temp-CPU"}) / 1000'],
      ['temp', `max by (${D}) (unpoller_device_temperature_celsius)`],
      // Switches and gateways report per-port rates; access points report per-SSID (vap) byte counters.
      [
        'rx',
        `sum by (${D}) (unpoller_device_port_receive_rate_bytes) or sum by (${D}) (rate(unpoller_device_vap_receive_bytes_total[${RATE}]))`,
      ],
      [
        'tx',
        `sum by (${D}) (unpoller_device_port_transmit_rate_bytes) or sum by (${D}) (rate(unpoller_device_vap_transmit_bytes_total[${RATE}]))`,
      ],
      ['wanRx', `sum by (${D}) (unpoller_device_wan_receive_rate_bytes)`],
      ['wanTx', `sum by (${D}) (unpoller_device_wan_transmit_rate_bytes)`],
      ['wanUp', `max by (${D}) (unpoller_device_wan_status)`],
      ['latency', `avg by (${D}) (unpoller_device_wan_monitor_latency_average_seconds{monitor_type="icmp"})`],
      // Site-level WAN numbers: a fallback for older unpoller versions without per-device WAN series.
      // Optional live WAN counters from the gateway over SNMP (snmp_exporter, standard if_mib names). The UniFi controller
      // behind unpoller only refreshes its WAN rate about every 20 s, so these win when present.
      ['snmpWanRx', `sum(rate(ifHCInOctets[${RATE}]) and on (ifDescr) ${wanPorts('receive')})`],
      ['snmpWanTx', `sum(rate(ifHCOutOctets[${RATE}]) and on (ifDescr) ${wanPorts('transmit')})`],
      ['siteRx', 'sum by (site_name, source) (unpoller_site_receive_rate_bytes{subsystem="wan"})'],
      ['siteTx', 'sum by (site_name, source) (unpoller_site_transmit_rate_bytes{subsystem="wan"})'],
      ['siteLatency', 'max by (site_name, source) (unpoller_site_latency_seconds{subsystem="www"} > 0)'],
    ]),
    unifiClients: batch([
      // UniFi counts client bytes from the AP/switch side: its "transmit" is what the client downloaded.
      ['rx', `max by (${CL}) (unpoller_client_transmit_rate_bytes)`],
      ['tx', `max by (${CL}) (unpoller_client_receive_rate_bytes)`],
    ]),
    probes: batch([
      ['up', `max by (${P}) (probe_success)`],
      ['latency', `max by (${P}) (probe_duration_seconds)`],
    ]),
    dns: batch([
      ['technitium.qps', `sum by (${S}) (rate(technitium_queries_total[${RATE}]))`],
      [
        'technitium.blocked',
        `sum by (${S}) (rate(technitium_blocked_total[${RATE}])) / (sum by (${S}) (rate(technitium_queries_total[${RATE}])) > 0)`,
      ],
      // eko/pihole-exporter: daily counters that reset at midnight (rate() treats that as a counter reset).
      ['pihole.qps', `sum by (${S}) (rate(pihole_dns_queries_today[5m]))`],
      ['pihole.blocked', `max by (${S}) (pihole_ads_percentage_today) / 100`],
    ]),
  };
}

// ---------------------------------------------------------------------------------------------------------------------

// Only ever a bare label name inside `by (...)`: a config value can never inject PromQL.
const hostLabelOf = (opts: PromOptions) =>
  (opts.hostLabel ?? '').replace(/[^a-zA-Z0-9_]/g, '').replace(/^\d+/, '') || 'host';
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const num = (s: PromSeries) => Number(s.value[1]);
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** `10.0.0.2:9100`, `[fd00::2]:9100`, `http://10.0.0.2:80/x` -> the address, when it is one (not a DNS name). */
export function ipOf(instance: string | undefined): string | undefined {
  if (!instance) return undefined;
  let hostPart = instance;
  if (/^[a-z]+:\/\//i.test(instance)) {
    try {
      hostPart = new URL(instance).hostname;
    } catch {
      return undefined;
    }
  }
  const v6 = /^\[([0-9a-f:.]+)\]/i.exec(hostPart);
  if (v6) return v6[1].toLowerCase();
  const h = hostPart.replace(/:\d+$/, '');
  if (IPV4.test(h)) return h;
  if (h.includes(':') && /^[0-9a-f:]+$/i.test(h)) return h.toLowerCase();
  return undefined;
}

/** `Atlas.lan` -> `atlas`: the shared host-key convention, so node_exporter and Docker name a machine alike. */
export const shortName = shortHost;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const isMac = (s: string) => /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(s);

/** Group a batched query's series by their `lsky_m` tag. */
function byMetric(series: PromSeries[] | undefined): Map<string, PromSeries[]> {
  const out = new Map<string, PromSeries[]>();
  for (const s of series ?? []) {
    const k = s.metric[M];
    if (!k || !Number.isFinite(num(s))) continue;
    let l = out.get(k);
    if (!l) out.set(k, (l = []));
    l.push(s);
  }
  return out;
}

function dur(s: number): string {
  if (s >= 86400) return `up ${Math.floor(s / 86400)}d`;
  if (s >= 3600) return `up ${Math.floor(s / 3600)}h`;
  return `up ${Math.max(0, Math.floor(s / 60))}m`;
}
const gb = (b: number) => `${(b / 1024 ** 3).toFixed(b >= 10 * 1024 ** 3 ? 0 : 1)} GB`;

interface Host {
  name: string;
  id: string;
  ip?: string;
  instance: string;
  job: string;
  info: Record<string, string>;
  metrics: Record<string, number>;
  down: boolean;
}

/** Stable, obscured stand-in (unsalted 40-bit: hides the MAC from casual viewers, not a determined brute-force) for a client MAC (10 hex of sha256): ids/keys reach every browser on a public wall. */
export const macHash = (mac: string) => shortHash(mac.toLowerCase());

/** 10 hex of sha256: a short, stable, obscured stand-in for a raw string (MACs, secret-bearing URLs). */
const shortHash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 10);

/**
 * An `instance` fit for an id: clean targets unchanged; ones carrying `user:pass@` or `?token=` become the redacted
 * URL plus a short hash of the raw one, so two targets differing only in their token stay distinct.
 */
function safeInstance(instance: string): string {
  const safe = redactUrl(instance);
  return safe === instance ? instance : `${safe}#${shortHash(instance)}`;
}

/**
 * A probe's id from its raw `instance`. Health-check URLs may carry `user:pass@` or `?token=`, and ids reach every
 * browser: those keep only the redacted URL plus a short hash of the raw one (two probes differing only in their token
 * stay distinct). Plain targets keep their readable id unchanged, so existing ids are stable.
 */
export function probeId(job: string | undefined, instance: string): string {
  return `prom:probe:${job}/${safeInstance(instance)}`;
}

export const hostEntityId = (name: string) => `prom:host:${name}`;

/** Everything one poll produced, ready for the store. */
export function mapPrometheus(
  data: PromData,
  opts: PromOptions = {},
): { entities: Entity[]; edges: Edge[]; clientIds: string[] } {
  const hl = hostLabelOf(opts);
  const entities: Entity[] = [];
  const edges: Edge[] = [];
  const down = new Set((data.down ?? []).map((s) => `${s.metric.job}|${s.metric.instance}`));

  // --- node_exporter: hosts ---------------------------------------------------------------------------------------
  const hosts = new Map<string, Host>(); // by name
  const hostByInstance = new Map<string, Host>(); // `job|instance`
  for (const s of data.nodeInfo ?? []) {
    const m = s.metric;
    const raw = (opts.hostLabel && m[opts.hostLabel]) || m.nodename || ipOf(m.instance) || redactUrl(m.instance ?? '');
    if (!raw) continue;
    const name = shortName(raw);
    let h = hosts.get(name);
    if (!h) {
      h = {
        name,
        id: hostEntityId(name),
        ip: ipOf(m.instance),
        instance: m.instance,
        job: m.job,
        info: m,
        metrics: {},
        down: false,
      };
      hosts.set(name, h);
    }
    if (down.has(`${m.job}|${m.instance}`)) h.down = true;
    hostByInstance.set(`${m.job}|${m.instance}`, h);
  }
  for (const [key, list] of byMetric(data.node)) {
    for (const s of list) {
      const h = hostByInstance.get(`${s.metric.job}|${s.metric.instance}`);
      if (!h || h.down) continue; // a down host's last values would be stale; show it dim instead
      const v = num(s);
      if (key === 'cpu' || key === 'mem' || key === 'disk') h.metrics[key] = round3(Math.min(1, Math.max(0, v)));
      else if (key === 'load' || key === 'temp') h.metrics[key] = Math.round(v * 100) / 100;
      else h.metrics[key] = Math.round(v);
    }
  }
  const hostByIp = new Map<string, Host>();
  for (const h of hosts.values()) if (h.ip) hostByIp.set(h.ip, h);

  /** Which host a series from some other exporter belongs to: host label, then the target's address. */
  const resolveHost = (m: Record<string, string>): { name?: string; host?: Host } => {
    const label = m[hl];
    if (label) {
      const name = shortName(label);
      return { name, host: hosts.get(name) };
    }
    const byIp = hostByIp.get(ipOf(m.instance) ?? '');
    return byIp ? { name: byIp.name, host: byIp } : {};
  };

  // --- NVIDIA GPU exporter: gpu metrics on their host -------------------------------------------------------------
  const extraHosts = new Map<string, Record<string, number>>(); // GPU hosts node_exporter does not know
  const gpus = new Map<
    string,
    {
      target: Record<string, number>;
      util: number[];
      mem: number[];
      power: number;
      temp: number;
      limit: number;
      throttle: boolean;
    }
  >();
  for (const [key, list] of byMetric(data.gpu)) {
    for (const s of list) {
      let { name, host } = resolveHost(s.metric);
      if (!name && hosts.size === 1) host = [...hosts.values()][0];
      if (host) name = host.name;
      if (!name) continue; // several hosts and nothing says which one: skip rather than guess
      let target = host?.metrics;
      if (!target) {
        target = extraHosts.get(name) ?? {};
        extraHosts.set(name, target);
      }
      let g = gpus.get(name);
      if (!g)
        gpus.set(
          name,
          (g = { target, util: [], mem: [], power: 0, temp: -Infinity, limit: Infinity, throttle: false }),
        );
      const v = num(s);
      if (key === 'gpu') g.util.push(v);
      else if (key === 'gpuMem') g.mem.push(v);
      else if (key === 'power') g.power += v;
      else if (key === 'gpuTemp') g.temp = Math.max(g.temp, v);
      else if (key === 'gpuTempMax') g.limit = Math.min(g.limit, v);
      else if (key === 'gpuThrottle') g.throttle ||= v > 0;
    }
  }
  const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  const hotGpu = new Set<string>(); // host names with a GPU running hot
  for (const [gname, g] of gpus) {
    if (g.util.length) g.target.gpu = round3(avg(g.util));
    if (g.mem.length) g.target.gpuMem = round3(avg(g.mem));
    if (g.power) g.target.power = Math.round(g.power * 10) / 10;
    if (g.temp > -Infinity) g.target.gpuTemp = Math.round(g.temp);
    const limit = g.limit < Infinity ? g.limit - GPU_HOT_MARGIN : GPU_HOT_FALLBACK;
    if (g.throttle || g.temp >= limit) hotGpu.add(gname);
  }

  const hostPriority = (h: Host) => (h.down || hotGpu.has(h.name) ? 0 : 1);
  const keptHosts = [...hosts.values()]
    .sort((a, b) => hostPriority(a) - hostPriority(b) || a.name.localeCompare(b.name))
    .slice(0, MAX_HOSTS)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const h of keptHosts) {
    const keys = [`host:${h.name}`];
    if (h.ip) keys.push(`ip:${h.ip}`);
    const i = h.info;
    entities.push({
      id: h.id,
      kind: 'host',
      label: h.name,
      status: h.down ? 'down' : hotGpu.has(h.name) ? 'warn' : 'ok',
      source: 'prometheus',
      keys,
      category: 'infra',
      ...(Object.keys(h.metrics).length ? { metrics: h.metrics } : {}),
      detail: [
        i.sysname && i.release ? `${i.sysname} ${i.release}` : i.release,
        h.metrics.cores && `${h.metrics.cores} cpu`,
        h.metrics.memTotal && gb(h.metrics.memTotal),
        h.down ? 'not answering' : h.metrics.uptime !== undefined && dur(h.metrics.uptime),
        hotGpu.has(h.name) && `GPU hot ${h.metrics.gpuTemp}°C`,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }
  for (const [name, metrics] of [...extraHosts]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, Math.max(0, MAX_HOSTS - keptHosts.length))) {
    // Only GPU numbers for a machine node_exporter does not cover: weak, so it just decorates (e.g.) Docker's host.
    entities.push({
      id: hostEntityId(name),
      kind: 'host',
      label: name,
      status: hotGpu.has(name) ? 'warn' : 'ok',
      source: 'prometheus',
      keys: [`host:${name}`],
      weak: true,
      metrics,
    });
  }

  // --- cAdvisor: container metrics --------------------------------------------------------------------------------
  const machineCores = new Map<string, number>();
  const containers = new Map<
    string,
    { name: string; host?: string; image?: string; metrics: Record<string, number> }
  >();
  const cad = byMetric(data.cadvisor);
  for (const s of cad.get('cores') ?? []) machineCores.set(`${s.metric.job}|${s.metric.instance}`, num(s));
  for (const [key, list] of cad) {
    if (key === 'cores') continue;
    for (const s of list) {
      const m = s.metric;
      if (!m.name) continue;
      const { name: host, host: known } = resolveHost(m);
      const id = host ? `prom:svc:${host}/${m.name}` : `prom:svc:${m.name}`;
      let c = containers.get(id);
      if (!c) containers.set(id, (c = { name: m.name, host, image: m.image, metrics: {} }));
      const v = num(s);
      if (key === 'cpu') {
        // A fraction of the whole machine, like Docker's own stats; raw cores (clamped) when the size is unknown.
        const cores = known?.metrics.cores ?? machineCores.get(`${m.job}|${m.instance}`);
        c.metrics.cpu = round3(Math.min(1, cores ? v / cores : v));
      } else c.metrics[key] = Math.round(v);
    }
  }
  const svcByNorm = new Map<string, string>(); // normalised container name -> container name
  const keptContainers = [...containers]
    .sort(([, a], [, b]) => (b.metrics.memBytes ?? 0) - (a.metrics.memBytes ?? 0))
    .slice(0, MAX_CONTAINERS);
  for (const [id, c] of keptContainers.sort(([a], [b]) => a.localeCompare(b))) {
    svcByNorm.set(norm(c.name), c.name);
    entities.push({
      id,
      kind: 'service',
      label: c.name,
      status: 'ok',
      source: 'prometheus',
      keys: [`svc:${c.name.toLowerCase()}`],
      weak: true,
      ...(c.host ? { parent: `key:host:${c.host}` } : {}),
      category: guessCategory(c.name, c.image),
      metrics: c.metrics,
      ...(c.image ? { detail: c.image } : {}),
    });
  }

  // --- UniFi Poller: gateway (core), devices, clients -------------------------------------------------------------
  const uni = byMetric(data.unifi);
  const devMetric = (key: string, name: string): number | undefined => {
    const s = uni.get(key)?.find((x) => x.metric.name === name);
    return s ? num(s) : undefined;
  };
  const siteMetric = (key: string): number | undefined => {
    const l = uni.get(key);
    return l?.length ? l.reduce((a, s) => a + num(s), 0) : undefined;
  };
  const infos = [...(data.unifiDevices ?? [])].sort((a, b) => (a.metric.name ?? '').localeCompare(b.metric.name ?? ''));
  const hasWan = (name: string) => devMetric('wanRx', name) !== undefined || devMetric('wanTx', name) !== undefined;
  const gw =
    infos.find((s) => hasWan(s.metric.name) && GATEWAY_TYPES.test(s.metric.type ?? '')) ??
    infos.find((s) => hasWan(s.metric.name)) ??
    infos.find((s) => GATEWAY_TYPES.test(s.metric.type ?? ''));
  const devIdByName = new Map<string, string>();
  const clientRows = byMetric(data.unifiClients);
  const clients = new Map<string, { labels: Record<string, string>; rx?: number; tx?: number }>();
  for (const [key, list] of clientRows) {
    for (const s of list) {
      const mac = s.metric.mac?.toLowerCase();
      if (!mac) continue;
      let c = clients.get(mac);
      if (!c) clients.set(mac, (c = { labels: s.metric }));
      if (key === 'rx') c.rx = Math.round(num(s));
      else if (key === 'tx') c.tx = Math.round(num(s));
    }
  }
  const attachedTo = (l: Record<string, string>) => l.ap_name || l.sw_name || l.gw_name || '';
  const clientCount = new Map<string, number>();
  for (const c of clients.values()) {
    const at = attachedTo(c.labels);
    clientCount.set(at, (clientCount.get(at) ?? 0) + 1);
  }

  let devicesShown = 0;
  for (const s of infos) {
    const m = s.metric;
    if (!m.name || !m.mac) continue;
    if (s !== gw && ++devicesShown > MAX_DEVICES) continue;
    // Obscured like clients: id and keys reach every browser on a public wall.
    const mac = macHash(m.mac);
    const isCore = s === gw;
    const uptime = devMetric('uptime', m.name);
    const offline = uptime !== undefined && uptime <= 0;
    const metrics: Record<string, number> = {};
    const put = (k: string, v: number | undefined, f: (n: number) => number = Math.round) => {
      if (v !== undefined && Number.isFinite(v)) metrics[k] = f(v);
    };
    if (!offline) {
      put('cpu', devMetric('snmpCpu', m.name) ?? devMetric('cpu', m.name), round3);
      put('temp', devMetric('snmpTemp', m.name) ?? devMetric('temp', m.name), (n) => Math.round(n * 10) / 10);
      put('uptime', uptime);
    }
    let status: Status = offline ? 'down' : 'ok';
    let id: string;
    let keys: string[];
    if (isCore) {
      id = 'prom:core';
      keys = ['core', `mac:${mac}`];
      put('rx', siteMetric('snmpWanRx') ?? devMetric('wanRx', m.name) ?? siteMetric('siteRx'));
      put('tx', siteMetric('snmpWanTx') ?? devMetric('wanTx', m.name) ?? siteMetric('siteTx'));
      put('latency', devMetric('latency', m.name) ?? siteMetric('siteLatency'), (n) => Math.round(n * 10000) / 10000);
      if (data.unifiClients) metrics.clients = clients.size; // no answer is not "0 clients"
      if (!offline && devMetric('wanUp', m.name) === 0) status = 'warn'; // the box is up, the internet is not
    } else {
      id = `prom:dev:${mac}`;
      keys = [`mac:${mac}`];
      const ip = ipOf(m.ip);
      if (ip) keys.push(`ip:${ip}`);
      if (!offline) {
        put('rx', devMetric('rx', m.name));
        put('tx', devMetric('tx', m.name));
      }
      if (data.unifiClients) metrics.clients = clientCount.get(m.name) ?? 0;
    }
    devIdByName.set(m.name, id);
    entities.push({
      id,
      kind: isCore ? 'core' : 'device',
      label: m.name,
      status,
      source: 'prometheus',
      keys,
      ...(isCore ? {} : { parent: 'key:core' }),
      category: 'network',
      metrics,
      detail: [m.model, offline ? 'offline' : uptime !== undefined && dur(uptime), m.version && `v${m.version}`]
        .filter(Boolean)
        .join(' · '),
    });
  }

  // Busiest clients first, capped: each one is a body (and a swarm point) on a kiosk. Joins are tracked on ALL of them.
  const maxClients = opts.maxClients ?? DEFAULT_MAX_CLIENTS;
  let clientsShown = 0;
  const clientIds: string[] = [];
  const ranked = [...clients].sort(
    ([a, x], [b, y]) => (y.rx ?? 0) + (y.tx ?? 0) - ((x.rx ?? 0) + (x.tx ?? 0)) || a.localeCompare(b),
  );
  for (const [mac, c] of ranked) {
    const l = c.labels;
    const ck = opts.clientNames ? mac : macHash(mac); // never the raw MAC in ids/keys unless names are on
    clientIds.push(`prom:client:${ck}`);
    const at = attachedTo(l);
    const parent = devIdByName.get(at) ?? 'key:core';
    const ip = ipOf(l.ip);
    const rate = (c.rx ?? 0) + (c.tx ?? 0);
    if (ip && hostByIp.has(ip)) {
      // This client is one of our hosts: a second body for it would just duplicate the galaxy (and merging the two
      // through the ip key would turn the host into a client). Draw the link instead.
      edges.push({ id: `prom:net:${ck}`, from: parent, to: `key:ip:${ip}`, kind: 'net', rate });
      continue;
    }
    if (++clientsShown > maxClients) continue;
    const metrics: Record<string, number> = {};
    if (c.rx !== undefined) metrics.rx = c.rx;
    if (c.tx !== undefined) metrics.tx = c.tx;
    entities.push({
      id: `prom:client:${ck}`,
      kind: 'client',
      label: clientLabel(opts.clientNames ? l.name : undefined, l.oui, mac),
      status: 'ok',
      source: 'prometheus',
      parent,
      keys: ip ? [`mac:${ck}`, `ip:${ip}`] : [`mac:${ck}`],
      metrics,
      ...(l.oui ? { detail: `${l.wired === 'true' ? 'wired' : 'wifi'} · ${l.oui}` } : {}),
    });
  }

  // --- DNS servers ------------------------------------------------------------------------------------------------
  const dnsNames: Record<string, string> = { technitium: 'Technitium', pihole: 'Pi-hole' };
  const dns = new Map<string, { app: string; m: Record<string, string>; metrics: Record<string, number> }>();
  for (const [key, list] of byMetric(data.dns)) {
    const [app, metric] = key.split('.');
    for (const s of list) {
      const id = `prom:dns:${app}/${safeInstance(s.metric.instance ?? '')}`;
      let d = dns.get(id);
      if (!d) dns.set(id, (d = { app, m: s.metric, metrics: {} }));
      d.metrics[metric] = metric === 'blocked' ? round3(num(s)) : Math.round(num(s) * 100) / 100;
    }
  }
  const appCount = new Map<string, number>();
  for (const d of dns.values()) appCount.set(d.app, (appCount.get(d.app) ?? 0) + 1);
  // Over the cap, down servers survive first (they are the news), then a stable id order.
  const dnsRank = (d: { m: Record<string, string> }) => (down.has(`${d.m.job}|${d.m.instance}`) ? 0 : 1);
  const dnsShown = [...dns]
    .sort(([a, da], [b, db]) => dnsRank(da) - dnsRank(db) || a.localeCompare(b))
    .slice(0, MAX_DNS);
  for (const [id, d] of dnsShown) {
    const ip = ipOf(d.m.instance);
    const { name: hostName } = resolveHost(d.m);
    const isDown = down.has(`${d.m.job}|${d.m.instance}`);
    entities.push({
      id,
      kind: 'service',
      label: dnsNames[d.app] ?? d.app,
      status: isDown ? 'down' : 'ok',
      source: 'prometheus',
      // One app:<name> key per app, so it merges with that app's container; two servers of one kind keep apart.
      ...(appCount.get(d.app) === 1 ? { keys: [`app:${d.app}`] } : {}),
      weak: true,
      ...(ip ? { parent: `key:ip:${ip}` } : hostName ? { parent: `key:host:${hostName}` } : {}),
      category: 'network',
      metrics: d.metrics,
      detail: [
        d.metrics.qps !== undefined && `${d.metrics.qps} q/s`,
        d.metrics.blocked !== undefined && `${Math.round(d.metrics.blocked * 100)}% blocked`,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }

  // --- blackbox: probes -------------------------------------------------------------------------------------------
  const allProbes = new Map<string, { m: Record<string, string>; up?: number; latency?: number }>();
  const probes = allProbes;
  for (const [key, list] of byMetric(data.probes)) {
    for (const s of list) {
      const m = s.metric;
      const id = probeId(m.job, m.instance ?? '');
      let p = probes.get(id);
      if (!p) probes.set(id, (p = { m }));
      if (key === 'up') p.up = num(s);
      else if (key === 'latency') p.latency = num(s);
    }
  }
  // Failing probes always make the cut; then alphabetical.
  const failing = (p: { up?: number }) => (p.up === 0 ? 0 : 1);
  const keptProbes = [...probes]
    .sort(([a, x], [b, y]) => failing(x) - failing(y) || a.localeCompare(b))
    .slice(0, MAX_PROBES);
  for (const [id, p] of keptProbes.sort(([a], [b]) => a.localeCompare(b))) {
    const target = redactUrl(p.m.instance ?? ''); // label and parent logic never see userinfo or ?token=
    const name = p.m.name;
    const isHttp = /^https?:\/\//i.test(target);
    let parent = 'key:core';
    if (isHttp && name) {
      const own =
        svcByNorm.get(norm(name)) ??
        [...svcByNorm].filter(([k]) => k.includes(norm(name))).sort(([a], [b]) => a.length - b.length)[0]?.[1];
      parent = own ? `key:svc:${own.toLowerCase()}` : `~${name.toLowerCase()}`;
    }
    const metrics: Record<string, number> = {};
    if (p.up !== undefined) metrics.up = p.up > 0 ? 1 : 0;
    if (p.latency !== undefined) metrics.latency = Math.round(p.latency * 10000) / 10000;
    entities.push({
      id,
      kind: 'probe',
      label: name || target,
      status: p.up === undefined ? 'unknown' : p.up > 0 ? 'ok' : 'crit',
      source: 'prometheus',
      parent,
      category: 'monitor',
      metrics,
      detail: [p.m.job, p.latency !== undefined && `${Math.round(p.latency * 1000)} ms`].filter(Boolean).join(' · '),
    });
  }

  return { entities, edges, clientIds };
}

/** A friendly client label: its hostname, else the vendor (UniFi shows the MAC when it knows no name). */
export function clientLabel(name: string | undefined, oui: string | undefined, mac: string): string {
  if (name && !isMac(name)) return name;
  const vendor = (oui ?? '')
    .split(',')[0]
    .replace(/\b(inc|ltd|llc|co|corp|corporation|gmbh|technologies|technology)\b\.?/gi, '')
    .replace(/[ .]+$/, '')
    .trim();
  return vendor ? `${vendor} ${mac.slice(-5)}` : `client ${mac.slice(-5)}`;
}

// --- events: transitions between polls -------------------------------------------------------------------------------

export interface TransitionState {
  primed: boolean; // false until the first poll set the baseline (no events for what was already true at startup)
  status: Map<string, Status>;
  clients: Set<string>;
  overflow: boolean; // more live clients than MAX_CLIENT_MEMORY: the one-time notice was (or will be) sent
}

export const newTransitionState = (): TransitionState => ({
  primed: false,
  status: new Map(),
  clients: new Set(),
  overflow: false,
});

export const MAX_CLIENT_MEMORY = 5000;

/** Compare this poll with the last one and describe what changed. Mutates `state`. At most `max` lines. */
export function transitions(state: TransitionState, entities: Entity[], max = 5, clientIds?: string[]): NewEvent[] {
  const out: NewEvent[] = [];
  const ev = (level: NewEvent['level'], text: string, target: string) =>
    out.push({ source: 'prometheus', level, text, target });
  // Remember every listed client. A client is only "new" if we could remember it: once memory is full, forgetting it
  // would re-announce it every poll, so departed clients are evicted first and any overflow is silent (one notice).
  const fresh = new Set<string>();
  const current = new Set(clientIds ?? entities.filter((e) => e.kind === 'client').map((e) => e.id));
  let overflow = false;
  for (const id of current) {
    if (state.clients.has(id)) continue;
    if (state.clients.size >= MAX_CLIENT_MEMORY) {
      let victim: string | undefined;
      for (const old of state.clients)
        if (!current.has(old)) {
          victim = old;
          break;
        }
      if (victim === undefined) {
        overflow = true;
        continue;
      }
      state.clients.delete(victim);
    }
    state.clients.add(id);
    fresh.add(id);
  }
  if (overflow && !state.overflow)
    out.push({
      source: 'prometheus',
      level: 'warn',
      text: `more than ${MAX_CLIENT_MEMORY} clients: new joins are no longer announced`,
    });
  state.overflow = overflow;
  for (const e of entities) {
    if (e.kind === 'client') {
      // Joins are judged against every client UniFi lists (when given), so the display cap cannot fake a "join".
      if (state.primed && fresh.has(e.id)) ev('info', `${e.label} joined the network`, e.id);
      continue;
    }
    if (e.kind !== 'host' && e.kind !== 'probe' && e.kind !== 'device' && e.kind !== 'core') continue;
    if (e.weak) continue;
    const was = state.status.get(e.id);
    state.status.set(e.id, e.status);
    if (!state.primed || was === undefined || was === e.status) continue;
    if (e.kind === 'probe') {
      if (e.status === 'crit') ev('crit', `${e.label} probe failing`, e.id);
      else if (was === 'crit' && e.status === 'ok') ev('info', `${e.label} probe recovered`, e.id);
    } else if (e.kind === 'host') {
      if (e.status === 'down') ev('crit', `${e.label} is down`, e.id);
      else if (was === 'down') ev('info', `${e.label} is back up`, e.id);
    } else {
      if (e.status === 'down') ev('warn', `${e.label} went offline`, e.id);
      else if (was === 'down') ev('info', `${e.label} is back online`, e.id);
      else if (e.kind === 'core' && e.status === 'warn') ev('crit', `${e.label}: internet down`, e.id);
      else if (e.kind === 'core' && was === 'warn' && e.status === 'ok') ev('info', `${e.label}: internet back`, e.id);
    }
  }
  state.primed = true;
  if (out.length <= max) return out;
  const rank = { crit: 0, warn: 1, info: 2 } as const;
  out.sort((a, b) => rank[a.level ?? 'info'] - rank[b.level ?? 'info']);
  const kept = out.slice(0, max - 1);
  kept.push({ source: 'prometheus', level: 'info', text: `…and ${out.length - kept.length} more changes` });
  return kept;
}
