# Showtime

A busy sky on demand, laid over your real lab, for screenshots and screen recordings. Your own lab is usually idle
when you want to show it off; showtime makes it look the way it does on its worst day, without touching anything.

**It is synthetic.** While it runs, many of the numbers and activity lines on screen are made up. It is off by default,
it needs the event token, it lists itself as "Showtime (synthetic data)" in the sources, and it ends by itself.
If you publish a recording, say so.

## Start and stop

Showtime exists only when `LABSKY_EVENT_TOKEN` is set. Same bearer token as the events API.

```sh
# three minutes at normal intensity
curl -fsS -X POST http://labsky.local:8080/api/showtime \
  -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"seconds": 180, "intensity": 1}'

curl -fsS http://labsky.local:8080/api/showtime -H "Authorization: Bearer $LABSKY_EVENT_TOKEN"    # {"active":true,"secondsLeft":143,...}
curl -fsS -X DELETE http://labsky.local:8080/api/showtime -H "Authorization: Bearer $LABSKY_EVENT_TOKEN"
```

| Field | Default | Meaning |
|---|---|---|
| `seconds` | 180 | How long it runs: 10 to 1800. Posting again while it runs restarts the timer. |
| `intensity` | 1 | 0.3 (a quiet evening) to 3 (everything at once). Scales how often scenes start. |

## What it does

- **Numbers.** Bodies that already exist get moving numbers: CPU waves on hosts, WAN surges at the gateway, GPU load
  and power where a GPU is reported, bursty containers, Plex streams and transcodes, downloader speed, *arr queues. It
  only replaces metrics a body already has (plus streams and downloads on bodies named plex, sabnzbd, radarr, sonarr).
  Memory, disks and **temperatures are never faked**, so a real "running hot" warning stays true.
- **Scenes in the activity log**, aimed at real bodies found by name (Plex, Radarr, Sonarr, SABnzbd, Seerr, Komodo,
  Prometheus, Grafana, Home Assistant, Scrypted, the gateway, your GPU host...). Anything it cannot find is skipped,
  and so is anything that is down, unknown or fed by a failing source: a dead radarr gets no scene, and no beam or line
  claims activity on a dimmed body.
  A request that flows through Seerr, Radarr, SABnzbd and ends as "new movie added to Plex"; streams that start,
  buffer and end, with a hardware transcode beam to the GPU; WAN, GPU and DNS surges; a deploy; a slow probe that
  recovers; a camera motion event; a backup.
- **An agent swarm.** If an agent body exists (`LABSKY_AGENTS`), it delegates to three to five subagents that appear
  around it, work on services, hand findings to each other, send feedback, and report back before fading. Specialist
  profiles are asked questions and answer.
- **Nothing else.** It reads your snapshot and writes only to labsky's own memory. It never contacts your services.

When it ends (or on `DELETE`), the real numbers return, the synthetic agents are gone, and the source disappears.

## Recording tips

- Pin one quality and frame rate so the capture is steady: `?q=3&fps=60`.
- Start it a few seconds before you press record: the swarm takes about two seconds to appear.
- Intensity 1.5 to 2 reads as lively without being unreadable.
