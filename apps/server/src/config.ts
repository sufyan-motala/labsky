import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const env = process.env;
const flag = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v);

const dockerHost = env.DOCKER_HOST ?? '';
const dockerSocket = dockerHost.startsWith('unix://') ? dockerHost.slice(7) : (env.DOCKER_SOCKET ?? '/var/run/docker.sock');

function validTz(tz: string | undefined): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz || undefined }).resolvedOptions().timeZone;
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}

export const config = {
  port: Number(env.PORT ?? 8080),
  host: env.LISTEN_HOST ?? '0.0.0.0',
  site: env.LABSKY_SITE_NAME ?? 'homelab',
  /** Display time zone: TZ if it is a valid IANA name, else the process's own. */
  tz: validTz(env.TZ),
  demo: flag(env.DEMO),
  /** POST /api/events is off unless a token is set. */
  eventToken: env.LABSKY_EVENT_TOKEN ?? '',
  /** Polls slow down by this factor while nobody is watching. */
  idleFactor: Number(env.LABSKY_IDLE_FACTOR ?? 10),
  /** Seeded history older than this never reaches the log. */
  eventMaxAgeHours: Number(env.LABSKY_EVENT_MAX_AGE_HOURS) || 24,
  flushMs: Number(env.LABSKY_FLUSH_MS ?? 1000),
  webDist: env.LABSKY_WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url)),
  docker: {
    // tcp://host:2375 (e.g. a docker-socket-proxy) or a unix socket. LABSKY_DOCKER=0 turns it off.
    url: /^(tcp|https?):\/\//.test(dockerHost) ? dockerHost.replace(/^tcp:/, 'http:') : '',
    socket: dockerSocket,
    enabled: env.LABSKY_DOCKER !== '0' && (/^(tcp|https?):\/\//.test(dockerHost) || existsSync(dockerSocket)),
    intervalMs: Number(env.LABSKY_DOCKER_INTERVAL ?? 10000),
  },
  prometheus: {
    url: env.PROMETHEUS_URL ?? '',
    intervalMs: Number(env.LABSKY_PROMETHEUS_INTERVAL ?? 15000),
    hostLabel: env.LABSKY_PROMETHEUS_HOST_LABEL,
    clientNames: flag(env.LABSKY_PROMETHEUS_CLIENT_NAMES), // off: the wall never shows client hostnames
    maxClients: Number(env.LABSKY_PROMETHEUS_MAX_CLIENTS ?? 40),
  },
  scrutiny: {
    url: env.SCRUTINY_URL ?? '',
    // Drives whose collector sent no --host-id orbit this host (matched by `host:<name>` key); empty = free-floating.
    host: env.SCRUTINY_HOST ?? '',
    intervalMs: Number(env.LABSKY_SCRUTINY_INTERVAL ?? 60000),
  },
  tautulli: {
    url: env.TAUTULLI_URL ?? '',
    apiKey: env.TAUTULLI_API_KEY ?? '',
    showTitles: flag(env.TAUTULLI_SHOW_TITLES), // off: the wall never shows what people watch
    intervalMs: Number(env.LABSKY_TAUTULLI_INTERVAL ?? 15000),
  },
  sabnzbd: {
    url: env.SABNZBD_URL ?? '',
    apiKey: env.SABNZBD_API_KEY ?? '',
    showNames: flag(env.SABNZBD_SHOW_NAMES),
    intervalMs: Number(env.LABSKY_SABNZBD_INTERVAL ?? 10000),
  },
  unraid: {
    url: env.UNRAID_URL ?? '', // e.g. http://192.168.1.201 ; GraphQL at /graphql, Viewer-role key
    apiKey: env.UNRAID_API_KEY ?? '',
    intervalMs: Number(env.LABSKY_UNRAID_INTERVAL ?? 30000),
  },
  /** *arr family + Seerr. Each app is enabled by its own URL+key pair. */
  arr: {
    radarr: { url: env.RADARR_URL ?? '', apiKey: env.RADARR_API_KEY ?? '' },
    sonarr: { url: env.SONARR_URL ?? '', apiKey: env.SONARR_API_KEY ?? '' },
    prowlarr: { url: env.PROWLARR_URL ?? '', apiKey: env.PROWLARR_API_KEY ?? '' },
    bazarr: { url: env.BAZARR_URL ?? '', apiKey: env.BAZARR_API_KEY ?? '' },
    seerr: { url: env.SEERR_URL ?? '', apiKey: env.SEERR_API_KEY ?? '' },
    showTitles: flag(env.ARR_SHOW_TITLES), // off: titles and requester names never reach the wall
    intervalMs: Number(env.LABSKY_ARR_INTERVAL ?? 20000),
  },
  /** Keyless/local service probes: Ollama (/api/ps), Honcho (health), cloudflared (/metrics). */
  services: {
    ollamaUrl: env.OLLAMA_URL ?? '',
    honchoUrl: env.HONCHO_URL ?? '',
    cloudflaredMetricsUrl: env.CLOUDFLARED_METRICS_URL ?? '',
    intervalMs: Number(env.LABSKY_SERVICES_INTERVAL ?? 20000),
  },
  /** `<name>@<parent ref>,...` -> agent bodies (see docs/events-api.md). */
  agents: env.LABSKY_AGENTS ?? '',
};

export type Config = typeof config;
