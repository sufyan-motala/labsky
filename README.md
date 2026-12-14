# labsky

Your homelab as a living galaxy, made for a wall screen.

labsky is a small self-hosted dashboard that draws your lab as a 3D universe: hosts are galaxies, containers and
VMs are planets and moons, drives are asteroid belts, and network traffic flows in from a sun at the centre. A
scrolling terminal along the edge shows what is happening right now. It is meant for a kiosk or spare monitor that
people walk past, and it also works in a normal desktop browser.

- **Read-only.** labsky only looks. It has no buttons that change anything, and never will.
- **Zero config to start.** Point it at a Docker host (or nothing at all, with `DEMO=1`) and it already looks full.
- **Gets richer the more you feed it.** Each extra source adds bodies, metrics and events to the same sky.
- **Light.** One small Node process; the page runs at 60 fps on a 2015-era Pentium kiosk with Intel graphics.

![labsky in demo mode, landscape](docs/screenshots/demo-landscape.png)

<p align="center"><img src="docs/screenshots/demo-portrait.png" alt="labsky on a half-width kiosk pane" width="420"></p>

## Quick start

Try it with a synthetic lab:

```sh
docker run --rm -e DEMO=1 -p 8080:8080 ghcr.io/sufyan-motala/labsky:latest
```

Then open `http://localhost:8080`.

## Run it against your Docker host

### Recommended: through a socket proxy

Access to the Docker socket is equivalent to root on the host. A
[docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) in front of it lets labsky read container
state and events while every other API call, and every write, is refused. This is also in
[`compose.example.yaml`](compose.example.yaml).

```yaml
services:
  socket-proxy:
    image: tecnativa/docker-socket-proxy:latest
    restart: unless-stopped
    environment:
      CONTAINERS: 1
      INFO: 1
      EVENTS: 1
      POST: 0
      # every other section (EXEC, IMAGES, NETWORKS, VOLUMES, ...) left at 0; see compose.example.yaml
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks: [labsky]

  labsky:
    image: ghcr.io/sufyan-motala/labsky:latest
    restart: unless-stopped
    depends_on: [socket-proxy]
    environment:
      DOCKER_HOST: tcp://socket-proxy:2375
    ports:
      - "8080:8080"
    networks: [labsky]

networks:
  labsky: {}
```

### Simpler: mount the socket directly

```yaml
services:
  labsky:
    image: ghcr.io/sufyan-motala/labsky:latest
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    # labsky runs as the unprivileged `node` user; give it the group that owns the socket.
    # Find it with: stat -c %g /var/run/docker.sock
    group_add:
      - "999"
```

Be aware: `:ro` only stops the container from replacing the socket file. It does **not** make the Docker API
read-only. Anything that can talk to the socket can start a privileged container and own the host. labsky only
sends read requests, but if you would rather not trust that, use the proxy.

## Configuration

All configuration is environment variables. Everything is optional.

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | HTTP port. |
| `LISTEN_HOST` | `0.0.0.0` | Address to bind. |
| `LABSKY_SITE_NAME` | `homelab` | Name shown in the HUD. |
| `LABSKY_FPS` | uncapped | Frame-rate cap for every screen this server feeds (10 or more). It snaps down to the screen's refresh rate divided by a whole number, so on a 60 Hz screen you get 60, 30, 20 or 15. The `?fps=` URL parameter overrides it. |
| `LABSKY_QUALITY_TIER` | `auto` | Pin one render tier `0`-`4` for every screen (`auto` = capability guess plus runtime governor). `?q=` overrides it. |
| `LABSKY_QUALITY_MAX` | `4` | Highest tier the auto governor may climb to. `?qmax=` overrides it. |
| `LABSKY_DEBUG` | off | Show a frame-rate overlay on every screen: `fps` is just the number, `verbose` adds frame times (avg, p95, p99, max), hitch count, quality tier, pixel ratio and buffer size, draw calls, triangles, JS cost, heap and GPU name. `?debug=` overrides it, `?debug=off` hides it. |
| `DEMO` | off | `1` replaces real sources with a synthetic lab. |
| `LABSKY_EVENT_TOKEN` | unset | Enables `POST /api/events` and is the bearer token it requires. |
| `DOCKER_HOST` | unset | `tcp://host:2375` (for example a socket proxy) or `unix:///path/to/docker.sock`. |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Socket path, used when `DOCKER_HOST` is not set. |
| `LABSKY_DOCKER` | auto | `0` disables the Docker source. Otherwise it is on when `DOCKER_HOST` is set or the socket exists. |
| `LABSKY_DOCKER_INTERVAL` | `10000` | Docker poll interval in ms. |
| `LABSKY_IDLE_FACTOR` | `10` | Polls slow down by this factor while no browser is connected. |
| `LABSKY_EVENT_MAX_AGE_HOURS` | `24` | How far back real history (recent imports, parity checks, ...) may be replayed into the activity log at startup. |
| `LABSKY_FLUSH_MS` | `1000` | Minimum time between live updates sent to browsers, in ms. |
| `LABSKY_WEB_DIST` | bundled | Path to the built web app. Only needed for development setups. |
| `PROMETHEUS_URL` | unset | Prometheus base URL (e.g. `http://prometheus:9090`). Enables the Prometheus source. |
| `LABSKY_PROMETHEUS_INTERVAL` | `15000` | Prometheus poll interval in ms. |
| `LABSKY_PROMETHEUS_HOST_LABEL` | `host` | A label (added in your scrape config) naming the machine a target belongs to. Without it, node_exporter's `nodename` is used. |
| `SCRUTINY_URL` | unset | Scrutiny base URL (e.g. `http://scrutiny:8080`). Enables drive health; no auth needed. |
| `SCRUTINY_HOST` | unset | Host name the drives belong to when the Scrutiny collector sends no `--host-id`. Set it, or those drives float free instead of joining their host's asteroid belt. |
| `LABSKY_SCRUTINY_INTERVAL` | `60000` | Scrutiny poll interval in ms. |
| `TAUTULLI_URL`, `TAUTULLI_API_KEY` | unset | Tautulli base URL and API key (Settings > Web Interface). Both enable Plex stream counts and stream start/stop lines. |
| `TAUTULLI_SHOW_TITLES` | off | `1` adds titles and the viewer's name to stream lines. Off by default because the wall may be public. |
| `LABSKY_TAUTULLI_INTERVAL` | `15000` | Tautulli poll interval in ms. |
| `SABNZBD_URL`, `SABNZBD_API_KEY` | unset | SABnzbd base URL and API key. Both enable download speed, queue and "download finished" lines. |
| `SABNZBD_SHOW_NAMES` | off | `1` adds download names to the lines. |
| `LABSKY_SABNZBD_INTERVAL` | `10000` | SABnzbd poll interval in ms. |
| `KOMODO_URL`, `KOMODO_API_KEY`, `KOMODO_API_SECRET`, `LABSKY_KOMODO_HOSTS` | unset | Komodo core URL and an API key pair; `LABSKY_KOMODO_HOSTS=Local=my-host` maps a Komodo server name to the host other sources report. Read-only: stack/server state, deploys, "update available". |
| `LABSKY_GITHUB_REPOS`, `LABSKY_GITHUB_TOKEN` | unset | `owner/repo,owner/repo` to watch (CI runs, PRs, releases). The token is optional: public repos work without one (60 requests/hour, ETag-cached), a token is needed for private repos. |
| `WIREGUARD_URL` + (`WIREGUARD_USER`, `WIREGUARD_PASSWORD`) or `WIREGUARD_API_KEY` | unset | wg-easy v15: peers connected and transfer. Basic auth user/password, or the Bearer password of its metrics endpoint (Admin > General > Metrics). `WIREGUARD_SHOW_NAMES=1` shows peer names. |
| `SCRYPTED_URL`, `SCRYPTED_USER`/`SCRYPTED_PASSWORD` or `SCRYPTED_TOKEN` | unset | Scrypted liveness and login health only (its device API is an RPC socket). Post motion lines yourself via the events API. |
| `SUBGEN_URL` | unset | subgen liveness and version only (it has no job API). |
| `HASS_URL`, `HASS_TOKEN` | unset | Home Assistant long-lived token: summary metrics (people home, lights on, open doors, power) and state-change lines. |
| `LABSKY_HA_ENTITIES`, `LABSKY_HA_SHOW_NAMES` | unset | Every entity state change becomes an activity line (numeric sensors only on a real move, 5 min apart; at most 8 lines per poll). Optional allowlist (`light.*,binary_sensor.front_door`) that draws those entities as bodies; names are generic unless show-names is on. |
| `LABSKY_AGENTS` | unset | AI agents / automations to draw, as `<name>@<parent>,...`, e.g. `jarvis@~atlas,ci@host:build`. Each becomes body `agent:<name>`; see [docs/events-api.md](docs/events-api.md#agents). |

## How the cosmos maps

Every source reports entities of a few kinds. Each kind becomes one kind of body:

| Kind | Body |
|---|---|
| core | the sun at the centre; WAN traffic drives a particle stream |
| host | a spiral galaxy around the core; CPU drives its brightness and pulse |
| stack | a planet orbiting its host; size from memory, orbit speed from activity |
| service | a moon orbiting its stack (or its host) |
| device | a satellite of the core; network clients swarm around it |
| disk | the asteroid belt of its host, coloured by health |
| agent | a bright ringed body; its events fire beams at what they touch |
| probe | a small beacon near its parent or the core |

Status colours: healthy bodies use their category colour, warnings flare amber, critical flares red and pulls the
camera over, down is dim grey. Positions are seeded by entity id, so the sky looks the same after a reload.

## Feed it more

### Adapters

Sources are adapters in `apps/server/src/adapters/`. Available now:

- **Docker**: the host, a stack per compose project, a service per container, live container events
- **Prometheus**: auto-detects node_exporter (hosts), cAdvisor (container metrics), NVIDIA GPU exporter, UniFi Poller
  (gateway, switches, APs, client swarm, WAN throughput), blackbox probes and DNS servers (Technitium, Pi-hole).
  See [docs/prometheus.md](docs/prometheus.md)
- **Scrutiny**: drive SMART health, temperature and age in each host's asteroid belt
- **Tautulli**: Plex stream count and bandwidth on the Plex body, stream start/stop lines
- **SABnzbd**: download speed and queue, "download finished" lines
- **Agents** (`LABSKY_AGENTS`): bodies for AI agents and automations that post events
- **Demo** (`DEMO=1`)

The same thing seen by several sources is drawn once: the Plex container, Tautulli's Plex and node_exporter's view of
the host merge into single bodies (see "Merging" in [docs/adapters.md](docs/adapters.md)).

Planned:

| Adapter | Adds |
|---|---|
| Prometheus custom queries | any metric, via a small query-to-entity map |
| Proxmox VE | nodes, VMs, LXCs, storage |
| Unraid | array disks, parity, VMs |
| Uptime Kuma | probes and outages |
| Home Assistant | selected entities and automations |

Writing one is a single file and a test: see [docs/adapters.md](docs/adapters.md).

### Events API

Anything that can make an HTTP request can put a line in the terminal: a cron job, a CI pipeline, a backup script,
an AI agent. With a `target`, the line also fires a beam at that body. Set `LABSKY_EVENT_TOKEN` to turn it on:

```sh
curl -fsS -X POST http://labsky.local:8080/api/events \
  -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"text": "nightly backup finished (42 GB)", "source": "cron", "level": "info"}'
```

Full contract and more examples (Python, Home Assistant, GitHub Actions): [docs/events-api.md](docs/events-api.md).

## Kiosk tips

- Run Chromium full screen with no browser UI:
  `chromium --kiosk --noerrdialogs --disable-infobars --check-for-update-interval=31536000 http://labsky.local:8080`
- URL parameters:
  - `?quality=low` or `?quality=high` overrides the automatic quality level (`low` for weak integrated GPUs).
  - `?fps=30` caps the frame rate, which halves GPU load and heat on small machines. To set it for every screen at once, use `LABSKY_FPS=30` in the compose file (the page picks it up on its next load).
  - `?debug=fps` shows the frame rate in the bottom-right corner; `?debug` or `?debug=verbose` adds frame-time percentiles, hitches, tier, draw calls and the GPU name; `?debug=off` hides an overlay set by `LABSKY_DEBUG`. It works with `?fps=` caps: the readout shows the cap and the rate actually achieved.
  - `?scene=0` turns the 3D scene off and shows only the HUD and terminal.
- Parameters combine: `http://labsky.local:8080/?quality=low&fps=30`.
- Any screen shape works (portrait half-screens included), and the layout follows live resizes.
- When nobody has the page open, labsky polls its sources less often (`LABSKY_IDLE_FACTOR`).

## Development

Requires Node 24 or newer. The server is TypeScript that Node runs directly; there is no server build step.

```sh
npm ci
npm run demo                   # server with the synthetic lab on :8080
npm run dev -w @labsky/web     # in a second terminal: Vite dev server with hot reload
```

Checks (the same ones CI runs):

```sh
npm run typecheck   # tsc, type-check only
npm test            # node:test
npm run build       # web bundle -> apps/web/dist
npm run size        # gzip budget: entry chunk < 30 KB, all JS+CSS < 250 KB
```

`AGENTS.md` has the conventions and the server/web contract.

## Security

- **Read-only by design.** labsky has no actions that change anything in your lab.
- **No authentication on the read side.** Anyone who can reach the port sees the dashboard and the full snapshot
  (`/api/snapshot`): names of your hosts, containers and their metrics. Keep it on your LAN or behind your reverse
  proxy's auth. Do not expose it to the internet.
- **Events API is off by default.** It only exists when `LABSKY_EVENT_TOKEN` is set. Use a long random token
  (`openssl rand -hex 32`); events can only add terminal lines and beams, never change anything.
- **Docker access.** Prefer the socket proxy with only `CONTAINERS`, `INFO` and `EVENTS` enabled and `POST=0`.
  A directly mounted socket is root-equivalent, read-only mount or not.
- The image runs as the unprivileged `node` user.

## License

[MIT](LICENSE)
