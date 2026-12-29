# labsky-feed: Hermes Agent → labsky

A [Hermes Agent](https://hermes-agent.nousresearch.com) plugin that shows what your agent is *doing* on the labsky
wall (a line in the terminal, a beam from the agent body to the service it touched) without showing what it is
*working on*. Standard library only, no pip installs.

```
jarvis  ran a shell command on atlas        ──beam──▶ sonarr
jarvis  read a web page (wiki.servarr.com)
jarvis  spawned 2 subagents
jarvis  cron job heartbeat finished
```

## What the wall shows when the agent is busy

- **Subagents get bodies.** Each `delegate_task` child appears as a short-lived agent body (`jarvis-sub1`, `sub2`, ...)
  orbiting the main agent. A beam runs from the main agent to it ("delegated a task to sub1"), the child's own tool
  calls beam from *its* body, and when it finishes a beam runs back ("sub1 reported back (12s)", or a warn line if it
  failed). A finished body lingers a few seconds and fades. Nested subagents hang off their parent. Only a short plain
  role word (`leaf`, `orchestrator`) is ever shown; goals and summaries never leave the process.
  Names, first match wins: an explicit `[name: prom-audit]` tag at the very start of the goal (2-11 chars of
  `a-z0-9_-`, secret-checked), the lab entity the goal mentions, a work word in its first sentence, a non-generic
  role, `<parent>-w` for a child of a named subagent, else `task`. Live duplicates get a number. Nothing else from the
  goal is ever read out.
- **Profiles talk.** A terminal call like `hermes -p homelab chat ...` draws `homelab` as an agent, beams "asked
  homelab" to it, and beams "homelab answered" back. Only the profile name is used. `LABSKY_PROFILE_FEED=0` turns this off.
- Needs a labsky with `POST /api/agents` (the event token enabled). An older labsky answers 404 once and the plugin
  stops asking; the lines still go out.

## Install

1. On the labsky server, set `LABSKY_EVENT_TOKEN` (enables `POST /api/events`) and declare the agent body, e.g.
   `LABSKY_AGENTS=jarvis@<parent ref>` (creates entity `agent:jarvis`). See `docs/events-api.md`.
2. Copy the plugin into Hermes' user plugin directory:

   ```sh
   mkdir -p "${HERMES_HOME:-$HOME/.hermes}/plugins"
   cp -r integrations/hermes/labsky-feed "${HERMES_HOME:-$HOME/.hermes}/plugins/"
   ```

   Run the same commands from an updated checkout to upgrade, then restart Hermes.

3. Configure it in `$HERMES_HOME/.env` (or the process environment):

   | Variable | Required | Meaning |
   |---|---|---|
   | `LABSKY_URL` | yes | labsky base URL, e.g. `http://labsky:8080` |
   | `LABSKY_EVENT_TOKEN` | yes | the server's `LABSKY_EVENT_TOKEN` |
   | `LABSKY_AGENT` | no | agent name, default `jarvis`: actor `agent:jarvis`, also the line's `source` |
   | `LABSKY_ACTOR` | no | full actor entity id override (e.g. `demo:agent` against a `DEMO=1` server) |
   | `LABSKY_FEED` | no | `0` turns the feed off |
   | `LABSKY_PROFILE_FEED` | no | `0` turns off the `hermes -p <profile>` lines |

   Without `LABSKY_URL` and `LABSKY_EVENT_TOKEN` the plugin does nothing at all (no thread, no network).
   Values are re-read every 30 s, including from `$HERMES_HOME/.env`, so no restart is needed to change them.
   In `.env`, an unquoted value ends at ` #` (`LABSKY_URL=http://labsky:8080  # wall` works); quote a value to keep
   a `#` in it.

4. Enable it: `hermes plugins enable labsky-feed` (adds it to `plugins.enabled` in `config.yaml`). The command asks a
   running gateway to reload plugins; if it reports that a restart is required, restart the gateway. A new CLI
   session picks it up on start. Check with `hermes plugins list`.

## What is sent

Every event is `{text, source, level, actor, target?}`. `text` is built only from the `PHRASES` table at the top of
`labsky-feed/feed.py` (edit it freely) plus a few fields, each checked against a strict pattern and a
"looks like a secret" filter:

| Activity | Line |
|---|---|
| `terminal` | `ran a shell command`, plus ` on <host>` only when the command is `ssh <host>` and `<host>` is a host labsky already knows (its label is printed, not your text) |
| `read_file` / `write_file` / `patch` / `search_files` | `read a file` / `wrote a file` / `edited a file` / `searched files` |
| `web_search` / `web_extract` | `searched the web` / `read a web page (<domain>)` (bare public hostname only: IP addresses and `.lan`/`.local`/`.home.arpa`-style names are left out) |
| browser tools | `browsed <domain>` or `used the browser` |
| `delegate_task` | `spawned N subagents`; subagent results: `a subagent finished` / `a subagent failed` |
| `memory`, `honcho_*` | `updated memory` / `recalled memory` |
| `skill_view` | `loaded skill <name>` |
| `ha_*` | `checked the house` / `controlled a device` |
| `garmin_*` | `checked health data` (no numbers) |
| cron runs | `cron job <job name> started` / `finished` / `failed` (the job's name, never its prompt) |
| sessions | `session started (<platform>)`, then `replied (<platform>)` at the end of each turn |
| tool errors | `tool <name> failed` (level `warn`; the error message is not sent) |
| app connectors | `used <app>` (e.g. `used gmail`) |
| anything else | `used <tool name>` |

**Never sent:** message text, prompts, tool arguments, tool results or error messages, file paths or contents,
URLs with paths, queries or credentials, model output, subagent goals or summaries, cron prompts, health numbers.
Set `SHOW_DOMAINS = False` in `feed.py` if even a site name is too much for your wall.

**Targets.** Every 5 minutes (while active) the plugin reads `GET /api/snapshot` and indexes the labels and
`host:`/`svc:`/`app:`/`stack:` keys of service, stack and host entities. When the arguments of a tool on the
`TARGET_TOOLS` allowlist (shell, files, code, web pages, browser, Home Assistant, delegation) mention one of them as a
whole word, the event's `target` is that entity's **id**; the arguments themselves stay on the machine. The most
specific match wins (service over stack over host, then the longer name). Labels shorter than 3 characters and
generic words (`media`, `web`, `backup`, ...) never match. Personal tools (memory, messages, health, past
conversations) are never scanned.

## Behaviour

- Hooks: `on_tool_start` (one line per tool call, after approval), `post_tool_call` (errors only),
  `on_session_start`, `on_session_end`, `subagent_start` (silences the child's own session lines), `subagent_stop`, plus `pre_llm_call`, `post_llm_call`, `pre_approval_request` and `post_approval_response`, which only set the agent's state (working, idle, waiting for approval) on the wall. The approval hooks send no command text; the wall just shows the body turn amber and a plain "waiting for approval" line.
- A hook only formats a line and appends it to a bounded queue (200, oldest dropped). It never touches the network.
- One daemon thread wakes every second, POSTs up to 20 events (2 s timeout), drops events older than 30 s, and
  swallows every error. While the server is down it backs off 2 s → 60 s (60 s straight away on a 401). A failed
  agent registration backs off the same way instead of trying every queued one.
- Redirects are never followed (the bearer token must not go to another host or over plain http): a 3xx answer
  counts as a failed post. Point `LABSKY_URL` at the final URL.
- Identical consecutive lines within 3 s collapse into one; lines are capped at ~2/s (warnings bypass the cap).

## Tests

```sh
python3 -m unittest discover integrations/hermes
```

Stdlib only: phrase sanitization against hostile inputs, target matching, batching/backoff against a local
`http.server`, and plugin registration.
