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

`actor` and `target` are entity ids. List them with:

```sh
curl -s http://labsky.local:8080/api/snapshot | jq -r '.entities[] | "\(.id)\t\(.kind)\t\(.label)"'
```

An id that does not match any entity is not an error: the line still appears, there is just no beam or flare.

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
