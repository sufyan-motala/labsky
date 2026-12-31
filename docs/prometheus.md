# Prometheus adapter

Point labsky at a Prometheus server and it draws whatever that server already knows: hosts, the gateway, network
devices, clients, uptime probes and container metrics. There is nothing to map by hand. Each built-in preset looks
for the metric names of one well-known exporter and contributes only when those metrics exist.

- Code: `apps/server/src/adapters/prometheus.ts` (HTTP) and `prometheus-map.ts` (pure mapping, unit-tested).
- Options: `url` (the Prometheus base URL, any path prefix kept), `intervalMs`, and optionally `hostLabel`, `clientNames`
  (default off), `maxClients` (default 40) and `rateWindow` (default `15s`). `config.ts` wires them to env vars.
- Read-only: it only calls `POST /api/v1/query` (instant queries, form-encoded).
- Basic auth (Prometheus `web.yml`): put it in the URL, `http://user:pass@prometheus:9090`, percent-encoding special
  characters. It is sent as an `Authorization` header (prefer https: basic auth over plain http is cleartext).

## Cost per poll

One poll is 10 instant queries, sent in parallel. Each query batches a whole preset: several expressions joined with
`or`, each tagged with a `lsky_m` label via `label_replace`, so the adapter can tell the results apart. Rates use
`rate(...[15s])` by default (see [Rate window](#rate-window)). If Prometheus rejects one
query (for example an old server missing a function), only that preset sits the poll out; the queries for down targets,
UniFi device state and UniFi clients, once answered, are treated as unanswered instead, so that nothing reads as
recovered and no client as gone (if the clients query stays rejected for over 5 minutes, only the clients and their
counts go; the gateway and devices stay). If Prometheus fails to answer one (overloaded, query timeout), that preset
keeps its last answer for up to 5 minutes and then sits out (the UniFi ones together). For the first failed
poll in a row, the limit grows to two idle polls (2 x the poll interval x `LABSKY_IDLE_FACTOR`) when that is longer. If Prometheus cannot be reached,
answers none of them, or cannot say which targets are down, the poll fails and the last good picture stays on screen.

## Rate window

Prometheus needs at least two samples inside a `rate()` window. The default, `15s`, keeps the numbers live and suits
exporters scraped every 5 seconds or faster. At 15 seconds or slower the rates (CPU, host, container, AP and SNMP
traffic, Technitium queries) are mostly or always missing; in between they can come and go.

If you scrape slower, set `LABSKY_PROMETHEUS_RATE_WINDOW` to about four times the scrape interval: `1m` for 15 seconds,
`4m` for 1 minute. The cost is lag: a rate is an average over the window, and a removed container can linger
on screen for about that long. The value is a Prometheus duration in `h`,
`m`, `s` and `ms` (`90s`, `1m30s`); anything else is ignored with a warning at startup. It applies to every built-in
rate except Pi-hole's query rate, which always uses `[5m]`. Custom queries carry their own windows.

## Host names

A host is one `node_uname_info` series. Its name is:

1. the value of the `hostLabel` label on that series, if you configured `hostLabel` and the label is present;
2. otherwise `nodename` (the kernel hostname).

The name is lower-cased and the domain stripped (`Atlas.home.arpa` -> `atlas`), which is the same convention the
Docker adapter uses for its `/info` Name. The host gets id `prom:host:<name>` and the merge keys `host:<name>` and
`ip:<address>` (the address part of the scrape `instance`, when it is an IP rather than a DNS name).

Other exporters (GPU, cAdvisor, DNS) are attached to a host by, in order: the host label on their series
(`hostLabel`, default `host`), then the IP address in their `instance`. Adding a `host` label to each target in your
scrape config is the most reliable way to tie a containerised exporter (instance `cadvisor:8080`) to its machine:

```yaml
- job_name: cadvisor
  static_configs:
    - targets: ['cadvisor:8080']
      labels: { host: atlas }
```

## How it merges with Docker

Entities are only ever linked through merge keys (see "Stitching" in `AGENTS.md`), so the same machine seen by both
adapters becomes one body on screen:

- A node_exporter host and the Docker host with the same name share `host:<name>`. Docker registers first and is the
  primary, but node_exporter's metrics are not weak, so the galaxy shows the machine's real cpu/mem/net rather than
  Docker's sum of containers.
- cAdvisor containers are `weak` services keyed `svc:<container name>`. Merged into Docker's container they only fill
  gaps; without Docker they still appear, as moons of their host (`parent: key:host:<name>`).
- GPU metrics are added to the node_exporter host. If node_exporter does not cover that machine, a `weak` host
  carrying only the GPU numbers is emitted so it can decorate Docker's host.
- DNS servers are `weak` services keyed `app:<name>` (only when there is one server of that kind), so they merge with
  the matching container if another source reports one.

## Presets

### node_exporter -> hosts

| metric | from |
|---|---|
| `cpu` | `1 - avg(rate(node_cpu_seconds_total{mode="idle"}))` |
| `cores` | number of CPUs (idle series) |
| `mem`, `memTotal` | `1 - MemAvailable / MemTotal`, `MemTotal` |
| `load` | `node_load1` |
| `temp` | hottest `node_hwmon_temp_celsius` between 5 and 120 °C (dead sensors read -128/127/255) |
| `rx`, `tx` | summed rates of physical NICs only: loopback, veth, docker, bridges (`br*`, `virbr*`, `vmbr*`), bonds, tunnels, `wg*`, `vnet*`, CNI interfaces and VLAN sub-interfaces (`eth0.10`) are excluded, because they either carry no traffic of their own or count the same bytes twice |
| `disk` | fullest real filesystem (tmpfs, overlay, squashfs, nsfs, devtmpfs, iso9660 and friends excluded) |
| `uptime` | `time() - node_boot_time_seconds` |

`up == 0` for the host's target marks it `down` (its stale numbers are dropped). Hosts are read with
`last_over_time(node_uname_info[6h])`, so a machine that stops answering stays on screen, dimmed, for six hours.

### NVIDIA GPU exporter (`nvidia_smi_*`, utkuozdemir/nvidia_gpu_exporter) -> host metrics

`gpu` (utilization), `gpuMem` (used / total), `power` (W, summed over GPUs), `gpuTemp` (°C, hottest GPU).

**Hot GPU -> `warn`.** The host (or the weak GPU-only host) turns `warn`, with `GPU hot NN°C` in its detail, when a GPU
is within 5 °C of its own `nvidia_smi_temperature_threshold_slowdown_celsius`, or 85 °C when the exporter reports no
threshold, or whenever the driver reports thermal throttling (`nvidia_smi_clocks_event_reasons_{hw,sw}_thermal_slowdown`).

Several
GPUs on one host: utilization and memory are averaged. If a GPU series names no host and its address matches none, it
is attached to the only host when there is exactly one, and skipped otherwise.

### cAdvisor (`container_*` with a `name` label) -> container services

Only named containers count: series with an empty `name` (systemd slices, the root cgroup), names containing `/`, and
bare 64-hex ids are filtered out in the query, so plain cgroups never become bodies. At most 80 containers are drawn
(largest working set first).

Id `prom:svc:<host>/<name>`, `weak`, keys `svc:<name>`. Metrics: `cpu` (rate of cpu seconds divided by the host's
core count, from node_exporter or `machine_cpu_cores`; raw cores, clamped to 1, when neither is known), `memBytes`
(working set), `rx`/`tx`. Containers using the host network namespace report the host's own interfaces in cAdvisor;
they are recognised (they see `docker0`/`br-*`/`veth*`) and get no network numbers rather than the whole host's.

### UniFi Poller (`unpoller_*`) -> core, devices, clients

- **Gateway** (the device with WAN series, else a UDM/USG/UXG/UCG type): kind `core`, id `prom:core`, keys `core`
  and `mac:<hash>`. `rx`/`tx` are the WAN rates (`unpoller_device_wan_{receive,transmit}_rate_bytes`, falling back to
  the site's `wan` subsystem). The UniFi controller refreshes that rate only about every 20 s; for a live number scrape the
  gateway with a stock `snmp_exporter` (`if_mib`, `ifHCInOctets`/`ifHCOutOctets` with `ifDescr`) every 1-2 s. labsky finds the
  WAN interface itself by matching unpoller's WAN `port` label to `ifDescr`, prefers that rate when present, and falls back to unpoller's otherwise.
  The same goes for device `cpu` and `temp`: scrape each UniFi device with `snmp_exporter` (net-snmp `ssCpuRaw*`, `hrProcessorLoad`,
  `lmTempSensorsValue`) and give every target a `name` label equal to its UniFi device name, and labsky uses those live values, `latency` is the average WAN monitor ICMP latency, `clients` all clients. If the
  gateway is up but its WAN status is 0 it shows `warn`.
- **Switches and access points** (at most 40; the gateway is always kept): kind `device`, id `prom:dev:<hash>`, parent the core, keys `mac:<hash>` and `ip:`.
  `down` when the controller reports uptime 0 (offline). Metrics `cpu`, `temp`, `uptime`, `clients` (clients attached
  to it), `rx`/`tx` (port rates for switches, SSID byte counters for APs).
- **Clients**: kind `client`, id `prom:client:<hash>` (first 10 hex of sha256(mac); the raw MAC only with `clientNames`). Hashes only *obscure* a MAC (unsalted, 40-bit, and the MAC space is brute-forceable): they hide it from casual viewers, they are not a privacy guarantee. Gateway and device ids/keys use the same hash, parent the AP (`ap_name`) or switch (`sw_name`) they are on,
  keys `mac:<hash>` and `ip:`. **Hostnames are never shown by default**: the label is the vendor (OUI) plus the last MAC
  bytes (`Apple f2:c1`, or `client f2:c1`). Set `clientNames: true` to use UniFi's client names. Only the `maxClients`
  (40) busiest clients are drawn (hosts are capped at 100 and DNS servers at 20, down hosts first); all are still counted in `clients` and in join events (the cap never fakes a join). Join memory holds 5,000 clients; beyond that, one notice is logged and further joins are silent (departed clients are evicted first). `rx`/`tx` are from the client's point of view (UniFi's "transmit" is what it sent to the client).
- **A client that is one of your node_exporter hosts** (same IP) is not drawn as a client: that would duplicate the
  galaxy, and sharing the `ip:` key would merge the host into a client. Instead the adapter emits a `net` edge from
  the AP/switch/gateway it is plugged into to `key:ip:<address>`, with the client's traffic as the rate.

### blackbox_exporter (`probe_success`) -> probes

One probe per `job` + `instance` (at most 60; failing probes are always kept): id `prom:probe:<job>/<target>`, label the target's `name` label if your scrape
config sets one, else the target. `crit` when `probe_success` is 0. Metrics `up` (0/1) and `latency`
(`probe_duration_seconds`). Parent:

- HTTP(S) targets with a name: the cAdvisor container whose name matches (`key:svc:<container>`), else
  `~<name>` (the stitcher's label match, so it can orbit a Docker container or any body with that name);
- everything else (ICMP, DNS, TCP): the core.

### DNS servers -> weak services

| server | metrics read |
|---|---|
| Technitium (built-in `/api/dashboard/metrics`) | `qps` = `rate(technitium_queries_total)`, `blocked` = blocked / queries |
| Pi-hole (eko/pihole-exporter) | `qps` = `rate(pihole_dns_queries_today)`, `blocked` = `pihole_ads_percentage_today / 100` |

Id `prom:dns:<app>/<instance>`, parent the host with the target's address (`key:ip:<address>`), else the host label.
`down` when the target's `up` is 0. AdGuard exporters are not built in: their metric names differ between the
community exporters.

## Custom queries

The presets above only know a handful of exporters. For anything else (a UPS, a smart meter, an app's own `/metrics`),
write a rule: one PromQL expression, and every series it returns becomes a body. Same `PROMETHEUS_URL`, same
read-only `POST /api/v1/query`; one query per rule per poll, in parallel.

Rules are a JSON array, inline in `LABSKY_PROMETHEUS_QUERIES` or in a file named by `LABSKY_PROMETHEUS_QUERIES_FILE`
(easier to edit through a bind mount). Poll interval: `LABSKY_PROMETHEUS_QUERIES_INTERVAL` (default: the Prometheus
interval). Code: `apps/server/src/adapters/prometheus-queries.ts`.

```json
[
  {
    "name": "ups-battery",
    "query": "network_ups_tools_battery_charge",
    "kind": "device",
    "label": "UPS {ups}",
    "metric": "battery",
    "unit": "%",
    "parent": "key:host:{host}",
    "category": "infra",
    "warnBelow": 50,
    "critBelow": 20
  },
  {
    "name": "gpu-power",
    "query": "nvidia_smi_power_draw_watts",
    "label": "GPU {name}",
    "metric": "power",
    "unit": "W",
    "parent": "key:host:orion"
  }
]
```

| field | default | meaning |
|---|---|---|
| `name` | required | `a-z 0-9 . _ -`, up to 40 chars. Part of every entity id (`promq:<name>/<series>`) and the fallback label. Unique. |
| `query` | required | PromQL returning an instant vector, up to 2000 chars. Series whose value is not a finite number are skipped. |
| `kind` | `probe` | What each series becomes: `probe`, `service`, `device`, `host`, `stack` or `disk`. |
| `label` | the name | Template. `{labelname}` is a label of the series, `{value}` the formatted value. A missing label falls back to the rule name. |
| `metric` | `value` | The metrics key the value is stored under. Use a well-known key (`temp`, `power`, `cpu`, `mem`, `load`, `latency`, `up`, ...) when one fits: the renderer and HUD know those. |
| `scale` | `1` | Multiplier, e.g. `0.01` to turn a percentage into a 0..1 fraction. |
| `unit` | none | Appended to the value in the default detail line (`UPS Cyber: 87%`). |
| `detail` | `<label>: <value><unit>` | Template for the line shown when the camera spotlights the body. |
| `parent` | none | Template. An entity id or a reference (`key:host:oracle`, `~plex`). If it uses a label the series lacks, it is dropped and the body floats free. |
| `keys` | none | Templates for merge keys (`["app:ups-{ups}"]`), lower-cased, up to 4. A key that needs a missing label is dropped. |
| `category` | guessed | One of the colour families in `packages/model` (`media`, `ai`, `network`, `monitor`, `storage`, `home`, `web`, `data`, `infra`). |
| `weak` | `false` | `true` = only fills gaps when merged with another source's body. |
| `bodies` | `true` | `false` = event-only: nothing is drawn, the rule only prints lines, and its beams and flares land on the `parent` body instead. Use it to make the activity log livelier without adding bodies to the sky. |
| `step` | none | Print an info line each time the scaled value has moved this far since the last line, at most one a minute per series. Counts and rates (`step: 1`, `step: 25` for a CPU percentage) turn into a running commentary. |
| `eventText` | `<label>: <prev><unit> → <value><unit>` | Template for step lines. `{prev}`, `{value}`, `{label}`, `{unit}` and the series labels. |
| `max` | `25` | Series kept per rule: `crit` first, then `warn`, then the rest, highest value first within each. The cap limits what is drawn; a series already seen still reports status changes outside it, and its `step` lines count from the poll it enters. Hard cap 100. |
| `warnAbove`, `critAbove`, `warnBelow`, `critBelow` | none | Thresholds on the scaled value (inclusive). `crit` beats `warn`. Otherwise the body is `ok`. |

Behaviour:

- **Full picture each poll.** A series that disappears from the result disappears from the sky.
- **Series identity** is the sorted values of its labels, so a body keeps its place across polls and reloads.
  Series whose ids would come out the same (cut at 60 characters) get a short hash of all their labels appended.
  If only labels after the cut change (a new version or pod), the body and its status carry over, provided the old and
  the new series swap in the same poll and the labels they still share fit no other series; otherwise it is a new body.
- **A bad rule never blanks the sky.** Invalid rules are skipped at startup with a warning (at most 20 rules). If
  Prometheus rejects one expression at run time, that rule keeps its last bodies and the others carry on. If Prometheus
  is unreachable, the poll fails and the last good picture stays, like every other source.
- **Events.** Entering `warn` or `crit` prints the detail line at that level, with a flare on the target; returning to
  `ok` prints "<label> back to normal"; `step` adds info lines for real movement. The first poll is only a baseline,
  so a restart never replays the wall. At most 6 lines per poll, most severe
  first; series outside a rule's `max` only get the lines that drawn series leave over.
- **Privacy.** Nothing is hidden for you: label templates print whatever the series labels contain. Keep sensitive
  labels out of `label` and `detail` if the wall is public.

## Events

The adapter remembers the previous poll and reports transitions (the first poll is only a baseline):

| change | level |
|---|---|
| probe failing / recovered | crit / info |
| host down / back up | crit / info |
| UniFi device offline / back online | warn / info |
| gateway internet down / back | crit / info |
| a client never seen before joins | info (label only, no address) |

At most 5 lines per poll: when more happen at once, the most severe come first and the fifth line says how many more
there were.
