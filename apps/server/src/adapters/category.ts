import type { Category } from '@labsky/model';

// Keyword -> colour family. Order matters: the first family with a matching keyword wins, so more specific families
// come first (e.g. "pgvector" is data, "immich" is storage, "nginx-proxy-manager" is network not web).
const RULES: [Category, string[]][] = [
  [
    'media',
    [
      'plex', 'jellyfin', 'emby', 'sonarr', 'radarr', 'lidarr', 'readarr', 'prowlarr', 'bazarr', 'jackett', 'sabnzbd',
      'nzbget', 'qbittorrent', 'transmission', 'deluge', 'tautulli', 'overseerr', 'jellyseerr', 'seerr', 'ombi',
      'audiobookshelf', 'navidrome', 'kavita', 'komga', 'calibre', 'tdarr', 'unpackerr', 'recyclarr', 'flaresolverr',
      'whisparr', 'mylar', 'gluetun',
    ],
  ],
  [
    'ai',
    [
      'ollama', 'openwebui', 'open-webui', 'comfy', 'whisper', 'llama', 'vllm', 'kokoro', 'speaches', 'litellm',
      'localai', 'local-ai', 'stable-diffusion', 'automatic1111', 'invokeai', 'text-generation', 'tabby', 'piper',
      'qdrant', 'chroma', 'weaviate', 'searxng', 'n8n', 'flowise', 'langflow', 'anythingllm',
    ],
  ],
  [
    'data',
    [
      'pgvector', 'postgres', 'mysql', 'mariadb', 'redis', 'valkey', 'mongo', 'influx', 'clickhouse', 'timescale',
      'couchdb', 'elasticsearch', 'opensearch', 'memcached', 'rabbitmq', 'nats', 'kafka', 'etcd', 'sqlite',
    ],
  ],
  [
    'home',
    [
      'homeassistant', 'home-assistant', 'hass', 'zigbee2mqtt', 'zwave', 'z-wave', 'mosquitto', 'mqtt', 'esphome',
      'frigate', 'scrypted', 'node-red', 'nodered', 'homebridge', 'openhab', 'domoticz', 'matter',
    ],
  ],
  [
    'monitor',
    [
      'prometheus', 'grafana', 'loki', 'promtail', 'alloy', 'uptime-kuma', 'uptimekuma', 'netdata', 'cadvisor',
      'node-exporter', 'node_exporter', 'exporter', 'scrutiny', 'beszel', 'glances', 'alertmanager', 'gatus',
      'healthchecks', 'dozzle', 'telegraf', 'victoriametrics', 'zabbix', 'ntfy', 'gotify', 'diun', 'watchtower',
    ],
  ],
  [
    'storage',
    [
      'minio', 'nextcloud', 'syncthing', 'immich', 'paperless', 'krusader', 'samba', 'filebrowser', 'seafile',
      'photoprism', 'duplicati', 'restic', 'borg', 'kopia', 'rclone', 'backrest', 'garage', 'owncloud', 'nfs',
    ],
  ],
  [
    'network',
    [
      'cloudflared', 'traefik', 'caddy', 'nginx-proxy', 'proxy-manager', 'npm', 'wireguard', 'wg-easy', 'pihole',
      'pi-hole', 'adguard', 'technitium', 'unbound', 'tailscale', 'headscale', 'netbird', 'zerotier', 'haproxy',
      'coredns', 'bind9', 'dnsmasq', 'unifi', 'omada', 'ddclient', 'ddns', 'vpn', 'authelia', 'authentik',
    ],
  ],
  ['web', ['nginx', 'httpd', 'apache', 'wordpress', 'ghost', 'hugo', 'jekyll', 'static', 'www', 'blog', 'web', 'homepage', 'homarr', 'dashy', 'heimdall']],
];

/** Guess a colour family from a container/service name and image. Anything unrecognised is plain infrastructure. */
export function guessCategory(...hints: (string | undefined)[]): Category {
  const hay = hints
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (!hay) return 'infra';
  for (const [cat, words] of RULES) {
    for (const w of words) if (matchWord(hay, w)) return cat;
  }
  return 'infra';
}

// Keywords match at word-ish boundaries so "npm" does not hit "pnpm-cache" and "web" does not hit "openwebui".
// Inside a word we still allow a match when the keyword starts it (e.g. "plexinc/pms" via "plex").
function matchWord(hay: string, w: string): boolean {
  let i = hay.indexOf(w);
  while (i !== -1) {
    const before = i === 0 ? '' : hay[i - 1];
    if (!before || !/[a-z0-9]/.test(before)) return true;
    i = hay.indexOf(w, i + 1);
  }
  return false;
}
