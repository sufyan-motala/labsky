# Events API

`POST /api/events` lets anything outside labsky put a line in the terminal and, optionally, fire a beam at a body in
the sky: a cron job, a CI pipeline, a backup script, a home automation, an AI agent. It can only add events; it
cannot change anything else.

## Enabling it

The endpoint only exists when `LABSKY_EVENT_TOKEN` is set. Use a long random value:

```sh
openssl rand -hex 32
```

## Request

```
POST /api/events
Authorization: Bearer <LABSKY_EVENT_TOKEN>
Content-Type: application/json
```

The body is one event object, or an array of up to 50 of them:

| Field | Type | Required | Meaning |
|---|---|---|---|
| `text` | string | yes | The terminal line. Keep it short and human. |
| `source` | string | no | Who is reporting, shown with the line: `cron`, `ci`, `backup`, `home-assistant`. |
| `level` | `"info"` \| `"warn"` \| `"crit"` | no | Defaults to `info`. `crit` flares red and pulls the camera to `target`. |
| `actor` | string | no | Entity id that did it. The beam starts here (usually an `agent` entity). |
| `target` | string | no | Entity id it happened to. The beam ends / the flare shows here. |
| `fx` | `"deploy"` \| `"nova"` | no | A flourish when the event lands on `target`. `deploy`: a big golden comet crosses the sky from `actor` and lands with a double gold ring. `nova`: a supernova on the target (white-hot flash, three expanding shock rings). A `crit` event with a `target` is a nova by default. |
| `tool` | `"read"` \| `"write"` \| `"shell"` \| `"net"` \| `"agent"` \| `"other"` | no | For an agent's tool-call events: the CLASS of call, never what it did. The wall pulses the beam in that class's colour and, when a run ends, freezes the sequence of classes into a small constellation. |

`actor` and `target` are entity ids or references:

| Form | Example | Means |
|---|---|---|
| entity id | `docker:nas/plex` | that body (ids of sources merged into a body work too) |
| `key:<key>` | `key:host:nas`, `key:agent:jarvis` | the body carrying that merge key |
| `~<text>` | `~plex` | the first body whose label contains the text (case-insensitive; an exact label wins) |

List ids, labels and keys with:

```sh
curl -s http://labsky.local:8080/api/snapshot | jq -r '.entities[] | "\(.id)\t\(.kind)\t\(.label)\t\(.keys // [] | join(","))"'
```

A reference that does not match any body is not an error: the line still appears, without that end of the beam.
References are resolved when the event arrives, and the stored event carries the resolved id.

## Short-lived agents

`POST /api/agents` (same bearer token, same rate limit) gives an agent a body that fades out by itself. It is for
things that exist for seconds or minutes: a subagent, a CI job, a one-off script.

```sh
curl -fsS -X POST http://labsky.local:8080/api/agents \
  -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name": "ci-build", "parent": "host:build", "label": "build", "ttl": 90}'
```

| Field | Meaning |
|---|---|
| `name` | required, `A-Za-z0-9._-`, up to 40 characters. The body is `agent:<name>` (lower-cased) and carries that key. |
| `parent` | optional: an entity id or reference (`key:host:build`, `~atlas`); a bare `host:build` works too. |
| `label` | optional text shown on the body, up to 40 characters. |
| `ttl` | seconds until it fades unless refreshed by posting again: 3 to 3600, default 300. |
| `state` | optional: `idle`, `working` or `waiting`. See [Agent state](#agent-state). Works on permanent agents too (post just `name` and `state`). |

Posting again for a live agent keeps the `parent` and `label` you leave out, so `{"name", "state"}` is enough to change
its state. `"state": "idle"` without a `ttl` also leaves the fade-out time as it was.

The response is returned after the body exists, so an event posted right afterwards can already point at it.
`DELETE /api/agents/<name>` removes one now. At most 32 short-lived agents exist at once. Agents declared with
`LABSKY_AGENTS` are permanent and cannot be replaced or removed this way. Events with an `actor` and a `target` that
are both agents draw a beam between them, which is how a swarm "talks".

## Agent state

An agent can say what it is doing. `working` holds a steady glow between its beams. `waiting` (for a human, such as an
approval) turns the body amber with a slow breathing pulse and the card reads "waiting for approval". It is display only:
nothing on the wall can answer the approval. A state that is not refreshed falls back to `idle` (`working` after 90 s,
`waiting` after 15 min), so an agent that crashes never stays stuck on the wall.

```sh
curl -fsS -X POST "$LABSKY_URL/api/agents" -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" \
  -H 'Content-Type: application/json' -d '{"name": "jarvis", "state": "waiting"}'
```

The state is published as the agent's `state` metric (0 idle, 1 working, 2 waiting).

Once a subagent exists, the terminal column shows a **crew strip** above the vitals: one small row per agent (a pulsing dot for working, amber with "waiting" for an approval, dim "done" for a finished subagent), waiting first, at most 5 rows and then "+N more". With no subagents it is hidden.

## Agents

To give an AI agent or automation its own body (a bright ringed planet that fires beams), declare it with
`LABSKY_AGENTS`, a comma-separated list of `<name>@<parent>`:

```sh
LABSKY_AGENTS='jarvis@~atlas,ci@host:build,backup'
```

- `name`: letters, digits, `.`, `_`, `-`. The body's id is `agent:<name>` (lower-cased) and it carries the key
  `agent:<name>`.
- `parent` (optional): what it orbits. An entity id, `key:<key>`, `~<label text>`, or a bare key such as
  `host:build` (treated as `key:host:build`). Leave it out (`backup`) and the agent floats free.

Then post events with `"actor": "agent:jarvis"` (or `"key:agent:jarvis"`) and a `target`; the wall draws a beam from
the agent to the target:

```sh
curl -fsS -X POST "$LABSKY_URL/api/events" \
  -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"text": "restarted the media stack", "source": "jarvis", "actor": "agent:jarvis", "target": "~media"}'
```

## Response

A 2xx status means the events were accepted and will reach connected screens within about a second
(`LABSKY_FLUSH_MS`). A missing or wrong token is rejected with 401, a malformed body with 400. If
`LABSKY_EVENT_TOKEN` is not set the endpoint is disabled.

## Examples

All examples assume `LABSKY_URL` (for example `http://labsky.local:8080`) and `LABSKY_EVENT_TOKEN` are set.

### bash / curl

```sh
curl -fsS -X POST "$LABSKY_URL/api/events" \
  -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"text": "nightly backup finished (42 GB, 6m12s)", "source": "backup"}'
```

From cron, reporting success or failure of a job:

```sh
#!/bin/sh
# /usr/local/bin/labsky-run: run a command and report it. Usage: labsky-run <name> <command...>
name=$1; shift
"$@"; rc=$?
if [ "$rc" -eq 0 ]; then level=info; text="$name ok"; else level=warn; text="$name failed (exit $rc)"; fi
curl -fsS -m 5 -X POST "$LABSKY_URL/api/events" \
  -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"text\": \"$text\", \"source\": \"cron\", \"level\": \"$level\"}" >/dev/null || true
exit "$rc"
```

The `|| true` keeps a stopped dashboard from failing the job. `$name` ends up inside JSON, so keep it to plain
words; use the Python example when the text can contain quotes.

### Python (standard library only)

```python
import json, os, urllib.request

def labsky_event(text, source="script", level="info", actor=None, target=None):
    body = {"text": text, "source": source, "level": level}
    if actor:
        body["actor"] = actor
    if target:
        body["target"] = target
    req = urllib.request.Request(
        os.environ["LABSKY_URL"] + "/api/events",
        data=json.dumps(body).encode(),
        headers={
            "Authorization": "Bearer " + os.environ["LABSKY_EVENT_TOKEN"],
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=5) as res:
        return res.status

labsky_event("re-indexed media library", source="agent", level="info")
```

For an AI agent: report one line per meaningful action, with `actor` set to the agent's entity id and `target`
set to what it touched, so the wall shows a beam from the agent to that body.

### Home Assistant

In `configuration.yaml`:

```yaml
rest_command:
  labsky_event:
    url: "http://labsky.local:8080/api/events"
    method: post
    headers:
      authorization: !secret labsky_authorization   # in secrets.yaml: labsky_authorization: "Bearer <token>"
    content_type: "application/json"
    payload: >-
      {"text": {{ text | tojson }}, "source": "home-assistant", "level": {{ (level | default('info')) | tojson }}}
```

Then from an automation:

```yaml
actions:
  - action: rest_command.labsky_event
    data:
      text: "front door opened"
      level: info
```

### GitHub Actions

The runner must be able to reach labsky, which usually means a self-hosted runner on your LAN (labsky should not be
exposed to the internet). Store `LABSKY_URL` and `LABSKY_EVENT_TOKEN` as repository secrets.

```yaml
      - name: Tell the wall
        if: always()
        continue-on-error: true
        env:
          LABSKY_URL: ${{ secrets.LABSKY_URL }}
          LABSKY_EVENT_TOKEN: ${{ secrets.LABSKY_EVENT_TOKEN }}
          TEXT: "${{ github.repository }} deploy ${{ job.status }} (${{ github.sha }})"
          LEVEL: ${{ job.status == 'success' && 'info' || 'warn' }}
        run: |
          jq -n --arg text "$TEXT" --arg level "$LEVEL" '{text: $text, source: "ci", level: $level}' |
            curl -fsS -m 10 -X POST "$LABSKY_URL/api/events" \
              -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" \
              -H 'Content-Type: application/json' \
              --data-binary @-
```

### Several events at once

```sh
curl -fsS -X POST "$LABSKY_URL/api/events" \
  -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '[{"text": "pulled 3 new images", "source": "updater"},
       {"text": "restarted media stack", "source": "updater", "level": "warn"}]'
```
