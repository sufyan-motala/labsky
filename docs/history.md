# Timelapse replay

labsky keeps a bounded ring of recent history in memory and the page can replay it, sped up, from a URL. Nothing
here is a control: it is read-only, URL-driven, and stores exactly what `/api/snapshot` and the SSE deltas already
show on the wall (merged, quantised entities, edges, sources and the activity-log events). No extra names, no
content, no new adapters.

## Page

| URL | What |
|---|---|
| `/?replay=24h` | replay the last 24 h at 600x (a day in about 2.5 min), looping |
| `/?replay=6h&speed=1200` | last 6 h at 1200x |
| `/?replay=24h&speed=1200&q=3` | usual page parameters (`q`, `tv`, `fps`, ...) still apply |
| `/?replay=24h&loop=0` | stop at the end instead of looping |
| `/?replay=24h&step=60` | ask the server for one frame per 60 s instead of per 30 s |

Window units: `s`, `m`, `h`, `d` (`replay=90m`, `replay=2d`). `speed` is replay seconds per real second
(default 600, max 100000). The header chip next to the activity heading reads `REPLAY 14:02 (x600)` in the lab's time zone.
Remove `?replay` to go back to live. If the server has no history (`LABSKY_HISTORY_HOURS=0`, or nothing recorded yet)
the page quietly shows the live lab.

The client feeds its normal store from history frames instead of the SSE stream, and the scene draws them like live
data. Only the afterglow and the start of a pass are handled separately: a replay neither uses nor changes the embers
saved in the browser, and each pass starts without embers and without events still waiting to be drawn.

For a headless render (a "day in the lab" video), `window.__labskyReplay` is
`{ t, from, to, speed, applied, frames, loops, done }`: wait for `loops >= 1`, or use `loop=0` and wait for `done`.

## API

`GET /api/history?from=&to=&step=`

- `from`, `to`: ms epoch, or a negative age (`-6h`, `-90m`, `-30s`). Default: the whole window up to now.
- `step`: seconds (or `90s`, `5m`). Frames are coalesced to this spacing. Default: the recording interval; raised
  automatically so a response never holds more than 4000 frames.
- `429` with `Retry-After` past a small budget, because building an answer keeps the server busy: 4 requests at once
  per client address, then one every 15 s (and 8 at once, then one every 5 s, for all clients together). A page asks
  once per load; if it is refused it shows the live lab. Behind a reverse proxy all viewers share one address.
- `404` when history is off or empty. Read-only; `Cache-Control: no-store`; compressed when the client accepts it.

```jsonc
{
  "v": 1,
  "from": 1766200000000, "to": 1766286400000, "step": 30000, "now": 1766286400000,
  "base":   { /* a Snapshot (rev 0): the whole state at `from`, last <=30 events */ },
  "frames": [ { "rev": 1, "t": 1766200030000, "patch": [{ "id": "docker:web", "metrics": { "cpu": 0.12 } }], "events": [] } ]
}
```

A frame is an ordinary `Delta` (see `packages/model`) plus `t`, the time it takes effect. Only changes are in it;
a frame with no change is not stored. Event ids are renumbered 1..n per response (ids restart at every server boot).
To rebuild the state at any time: apply `base`, then every frame with `t <=` that time, in order.

While no browser is connected the sources are polled `LABSKY_IDLE_FACTOR` times less often (default 10), so that part
of the ring is coarser: short-lived changes can be missing and activity lines late or left out. A replaying page does
not count as connected. Set it to `1` for full detail around the clock.

## How much memory

The ring is a list of one-hour segments: a full keyframe (with the log lines shown at that point) plus the frames
after it, stored as JSON strings so the size is exact. Eviction drops whole oldest segments once the next one starts
inside the window (`LABSKY_HISTORY_HOURS`, so the ring holds the window plus up to one hour) or the total passes
`LABSKY_HISTORY_MAX_MB` (then the window gets shorter; the newest segment is always kept). Metric moves under 5 % and
edge-rate moves under 5 % are not recorded.

Measured with `DEMO=1`-style data (85 bodies, every service wandering on every sample, which is far noisier than a real
lab): 24 h at 30 s = 2974 frames, about 21 MB. A quiet real lab is much smaller; a busy one is bounded by the cap.
The page-side cost is one `/api/history` download (about 19 MB uncompressed for that worst case, ~10x smaller gzipped).

Persistence (`LABSKY_HISTORY_DIR`) writes the same bounded data to `history.json` with an atomic rename. It is off by default.
Nothing is recorded while labsky is down or the host is suspended: a replay window that opens then starts at the next
recording instead (the response's `from` says when).

After a restart the sources report their recent history again. A replay that shows the original of such a line (same
time, source and text) leaves the repeat out; one that opens later keeps it. Files saved by an older version do not
mark their restarts, so repeats already in them stay until they age out.

If the clock steps back, recording pauses until it has caught up, or until it has stayed back for 5 minutes (at least
3 samples). Then the new time is believed and everything stamped later than it is set aside: out of the replay, but
still held (and saved). From the samples alone, a clock that ran ahead and was corrected looks the same as one that is
slow now. What the clock does next decides, compared with the host's uptime (which setting the clock does not change):

- It is set forward past what was set aside: it was slow and has recovered. The history is put back, and replaces what
  was recorded meanwhile with overlapping (wrong) times, unless that covers more recorded time (quiet time counts like
  busy time). Either way the log lines of the part that goes are kept: they all show at the end of the part that stays.
- It gets there because that much time passed, also if nothing was recorded for a while (the host was suspended, labsky
  was down): it had run ahead. What was set aside is forgotten. The same goes if the host was restarted in between, as
  the uptime then starts over.

So a clock that is slow for less than 5 minutes erases nothing (also right after a restart); one that ran ahead and is
corrected costs the samples it stamped in the future plus the pause. Of the log lines that arrive during a pause at most
the newest 50 are kept (30 if a new segment starts after it, as it does when the new time is believed).

Limits:

- What is set aside counts towards `LABSKY_HISTORY_MAX_MB` and is the first to go, oldest first. With the ring at its
  cap, a slow clock therefore still costs some history, more the longer it lasts.
- A slow clock that is not corrected before it reaches the old times loses the history set aside for them,
  log lines included.
- What was recorded while the clock was slow and overlaps nothing keeps its wrong times, log lines included. If the clock
  was slow by more than the window, that is out of the replay.
- After a clock that ran ahead was corrected, setting it forward (by over a minute at the default interval) past the
  times set aside looks like a slow clock recovering. The samples stamped ahead then replace the good ones recorded at
  those times since, unless they cover less time than those do. So does a second step back of 5 minutes before
  those times are reached, a virtual machine that was paused (if its uptime stood still), and a restarted host that by
  the time labsky is back has been up longer than it was at the last save.
- A clock that jumps far ahead, however briefly, still pushes old segments out of the window.
- After a restart on a file that was saved with the clock ahead, recording starts after the 5 minute pause, not at once.
