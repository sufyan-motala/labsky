import type { Config } from '../config.ts';
import type { Adapter } from './types.ts';
import { type AgentRegistry, agentsAdapter } from './agents.ts';
import { demoAdapter } from './demo.ts';
import { dockerAdapter } from './docker.ts';
import { createPrometheusAdapter } from './prometheus.ts';
import { createQueriesAdapter, parseRules } from './prometheus-queries.ts';
import { komodoAdapter } from './komodo.ts';
import { githubAdapter } from './github.ts';
import { wireguardAdapter } from './wireguard.ts';
import { scryptedAdapter } from './scrypted.ts';
import { subgenAdapter } from './subgen.ts';
import { homeassistantAdapter } from './homeassistant.ts';
import { createArrAdapter, arrEnabled } from './arr.ts';
import { createServicesAdapter, servicesEnabled } from './services.ts';
import { unraidAdapter } from './unraid.ts';
import { sabnzbdAdapter } from './sabnzbd.ts';
import { scrutinyAdapter } from './scrutiny.ts';
import { tautulliAdapter } from './tautulli.ts';
import { vaultAdapter } from './vault.ts';

/**
 * Every enabled data source. To add one: write adapters/<name>.ts returning an Adapter, then add a line here.
 * The order matters: it is the stitcher's registration order (earlier non-weak sources own merged bodies).
 */
export function buildAdapters(config: Config, agents?: AgentRegistry): Adapter[] {
  const list: Adapter[] = [];
  if (config.demo) list.push(demoAdapter());
  if (config.docker.enabled) list.push(dockerAdapter(config.docker));
  if (config.prometheus.url)
    list.push(createPrometheusAdapter({ ...config.prometheus, idleFactor: config.idleFactor }));
  if (config.prometheus.url && config.prometheusQueries.json.trim()) {
    const rules = parseRules(config.prometheusQueries.json);
    if (rules.length)
      list.push(
        createQueriesAdapter({ url: config.prometheus.url, intervalMs: config.prometheusQueries.intervalMs, rules }),
      );
  }
  if (config.scrutiny.url) list.push(scrutinyAdapter(config.scrutiny));
  if (config.tautulli.url && config.tautulli.apiKey) list.push(tautulliAdapter(config.tautulli));
  if (config.sabnzbd.url && config.sabnzbd.apiKey) list.push(sabnzbdAdapter(config.sabnzbd));
  if (config.unraid.url && config.unraid.apiKey) list.push(unraidAdapter(config.unraid));
  if (arrEnabled(config.arr)) list.push(createArrAdapter(config.arr));
  if (servicesEnabled(config.services)) list.push(createServicesAdapter(config.services));
  if (config.komodo.url && config.komodo.apiKey && config.komodo.apiSecret) list.push(komodoAdapter(config.komodo));
  if (config.github.repos.trim()) list.push(githubAdapter(config.github));
  if (config.wireguard.url) list.push(wireguardAdapter(config.wireguard));
  if (config.scrypted.url) list.push(scryptedAdapter(config.scrypted));
  if (config.vault.dir && config.vault.folders.trim()) list.push(vaultAdapter(config.vault));
  if (config.subgen.url) list.push(subgenAdapter(config.subgen));
  if (config.homeassistant.url && config.homeassistant.token) list.push(homeassistantAdapter(config.homeassistant));
  // Permanent agents from LABSKY_AGENTS, plus short-lived ones when the event token turns on POST /api/agents.
  if (agents && (config.agents.trim() || config.eventToken)) list.push(agentsAdapter(agents));
  else if (config.agents.trim()) list.push(agentsAdapter(config.agents));
  return list;
}
