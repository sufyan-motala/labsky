import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const env = process.env;
const flag = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v);

const dockerHost = env.DOCKER_HOST ?? '';
const dockerSocket = dockerHost.startsWith('unix://') ? dockerHost.slice(7) : (env.DOCKER_SOCKET ?? '/var/run/docker.sock');

export const config = {
  port: Number(env.PORT ?? 8080),
  host: env.LISTEN_HOST ?? '0.0.0.0',
  site: env.LABSKY_SITE_NAME ?? 'homelab',
  demo: flag(env.DEMO),
  /** POST /api/events is off unless a token is set. */
  eventToken: env.LABSKY_EVENT_TOKEN ?? '',
  /** Polls slow down by this factor while nobody is watching. */
  idleFactor: Number(env.LABSKY_IDLE_FACTOR ?? 10),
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
  /** `<name>@<parent ref>,...` -> agent bodies (see docs/events-api.md). */
  agents: env.LABSKY_AGENTS ?? '',
};

export type Config = typeof config;
