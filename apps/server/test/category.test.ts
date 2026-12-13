import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guessCategory } from '../src/adapters/category.ts';

test('guesses categories from names and images', () => {
  const cases: [string[], string][] = [
    [['sonarr', 'lscr.io/linuxserver/sonarr:latest'], 'media'],
    [['media-plex-1', 'plexinc/pms-docker'], 'media'],
    [['jellyseerr'], 'media'],
    [['ollama', 'ollama/ollama'], 'ai'],
    [['open-webui', 'ghcr.io/open-webui/open-webui:main'], 'ai'],
    [['cloudflared', 'cloudflare/cloudflared'], 'network'],
    [['npm', 'jc21/nginx-proxy-manager'], 'network'],
    [['adguardhome', 'adguard/adguardhome'], 'network'],
    [['uptime-kuma', 'louislam/uptime-kuma:1'], 'monitor'],
    [['node-exporter', 'prom/node-exporter'], 'monitor'],
    [['immich_server', 'ghcr.io/immich-app/immich-server'], 'storage'],
    [['homeassistant', 'ghcr.io/home-assistant/home-assistant:stable'], 'home'],
    [['mosquitto', 'eclipse-mosquitto:2'], 'home'],
    [['immich_postgres', 'tensorchord/pgvecto-rs'], 'data'], // the database, even inside the immich stack
    [['db', 'postgres:17'], 'data'],
    [['cache', 'valkey/valkey:8'], 'data'],
    [['site', 'nginx:alpine'], 'web'],
    [['something', 'acme/thing:1'], 'infra'],
    [[], 'infra'],
  ];
  for (const [hints, want] of cases) assert.equal(guessCategory(...hints), want, hints.join(' '));
});

test('keywords match at word starts only', () => {
  assert.equal(guessCategory('pnpm-cache'), 'infra', 'npm inside pnpm is not network');
  assert.equal(guessCategory('openwebui'), 'ai', 'web inside openwebui is not web');
});
