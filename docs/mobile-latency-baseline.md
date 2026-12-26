# Mobile latency baseline: cold start and return to fresh state

#239, part of the project-workspaces epic (#237). This is how the time is measured, what a
simulation shows, and the table still to be filled from a real iPhone. **No real-device number
has been taken yet.** Nothing here fixes latency.

Related: `docs/relay-troubleshooting.md` (why a relay tab goes dead), `docs/relay-benchmark.md`
(click latency, which is a different measurement: the `trace:` lines of #190).

## What is measured

One **trace** per page load, per return to a page that was away, and per link that drops while the
user is looking. The page times it on its own clock (`src/webview/common/resumeTrace.ts`), and the
daemon adds its own numbers under the same id (`src/core/web/resumeRecorder.ts`).

| Term | Definition |
|---|---|
| Start | `cold`: navigation start. `resume`: the first of `visibilitychange` (to visible), `pageshow`, `focus`, `resume` or `online` after the page was hidden, frozen, gone or offline. `drop`: the socket closing while the page is visible. A `focus` without an earlier "away" is ignored. |
| Shell paint | The first frame and task after the start (`cold`: after the panes have asked for their data). |
| Data age at start | Wall-clock time since the page last heard anything from the daemon. |
| State at first paint | `empty` (nothing to show) or `stale` (content not yet confirmed current). |
| Fresh | The first paint of state known to be current (below). |
| Stale on screen | Fresh minus shell paint, when the state was `stale`. |
| Outcome | `fresh`; `abandoned` (the page left first); `timeout` (not fresh in 60 s). Only `fresh` ones count towards the fresh percentiles. |

"Known to be current" depends on the path and on what is on screen:

| Path | Table on screen | Only a conversation on screen |
|---|---|---|
| `healthy` (the socket that was there) | The daemon has answered the trace's `freshnessProbe` and the page holds the table revision the daemon named; if a newer table was still waiting to go, that one has arrived | The daemon has answered |
| `reconnect` or `connect` | A table has arrived on the new socket | The conversation's `init` has arrived on the new socket |

Then one more paint.

Since #241 the same probe also confirms freshness (`project-workspaces.md` §8), and a visible page
that has heard nothing for 30 s (relay: 90 s) sends a `quiet` one, which is not part of a trace.

Why a probe: a daemon with nothing new sends no snapshot, so without a reply "current" and "not
arrived yet" look the same. It is the only thing tracing adds to the traffic: a probe, its reply
and the report, a few small relay messages per trace.

### Stages

Milliseconds from the start. `relay.*`, `probe.*`, `assets` and decode time come from the loader.

| Stage | Meaning |
|---|---|
| `shellPaint` | Shell painted |
| `relay.session` | Loader has read its sign-in and device key |
| `probe.sent`, `probe.ok`, `probe.dead` | The relay loader's own link check on return: sent, answered, given up |
| `socket.closed` | The old socket was given up |
| `ws.start`, `ws.open` | A new socket asked for, and open |
| `relay.joined`, `relay.connectSent`, `relay.open` | Tab's channel joined, connect posted to the daemon, daemon's `open` received |
| `assets` | Workbench files ready (cached or fetched) |
| `hello` | Handshake done |
| `sync.sent`, `sync.reply` | `freshnessProbe` and its answer |
| `data.recv` | Table or conversation received by the page |
| `fresh` | Painted |
| daemon `buildMs` | Building the last table sent to this tab |
| daemon `heldMs` | How long that table waited in the coalescer (includes time the tab was hidden) |
| daemon `relayQueueMs`, `relaySealMs`, `relaySendMs` | The relay batch carrying the reply or table |

Scenarios are grouped by form (phone or desktop), transport (`loopback`, `lan`, `relay`), kind,
path, time away (≤15 s, 15 s to 3 min, over 3 min: the relay's own thresholds) and surface.

### Caveats

- A page cannot see time before the first event iOS gives it. If Safari is slow to resume, that
  delay is not in the numbers. A screen recording is the only check on it.
- "Painted" is a frame callback followed by a task, not the compositor.
- On a `healthy` return the reply could overtake a table still being built, or (relay) live
  conversation lines still queued. Both would make `fresh` slightly early.
- A slow or failed trace's report is kept in the browser (up to 10) and sent at the next
  handshake or fresh trace. A page iOS kills without any event loses its trace, so the worst
  cases can be under-counted.
- With fewer than 20 samples a p95 is just the slowest sample.
- The relay transit time is inside the stage gaps; the phone's and the Mac's clocks are never
  subtracted from each other.

### What is recorded

Enums and numbers, and a random per-trace id. No text, titles, paths, device ids or keys: the
daemon rebuilds each report from the fields it knows and drops the rest (tested in
`test/resumeTrace.test.ts`). Records are in `resume/YYYY-MM.jsonl` under the app's data folder,
kept 90 days, at most 4 MB a month, never sent anywhere. *Record how sessions get noticed*
(`telemetry.attention`) turns them off. Each also leaves one `resume:` line in the daemon log.

## Proposed budgets

p95, to be confirmed or revised against real numbers.

| What | Budget |
|---|---|
| Warm shell (return, shell paint) | 250 ms |
| Fresh state, LAN, healthy socket | 500 ms |
| Fresh state, relay, healthy socket | 1.5 s |
| Fresh state when a reconnect is needed | 3 s |
| Cold start | none proposed until there is a real number |

## SIMULATED results (not device measurements)

`npm run bench:resume`, 30 runs per scenario, p50 / p95 in ms. The daemon code, the page's trace
and the summariser are real. **The network, page load (250 ms), sign-in read (40 ms), render
(16 ms), table build (30 ms), the loader's connect steps and the phone sleeping are models**
(`test/bench/resumeSim.ts`). "Good" relay is 40 ms one way to Supabase, "poor" 150 ms; loss is
not modelled. Read the shape, not the values.

| Scenario | LAN fresh | Relay good fresh | Relay poor fresh |
|---|---|---|---|
| Cold start | 301 / 301 | 959 / 990 | 2786 / 3012 |
| Back after 10 s, socket alive | 18 / 18 | 178 / 189 | 625 / 685 |
| Back after 60 s, table changed | 18 / 18 | 255 / 270 | 903 / 990 |
| Back after 5 min, socket dead | 447 / 558 | 6096 / 6217 | 7899 / 8105 |
| Back after 10 s, socket dead (relay) | n/a | never: 30 of 30 timed out at 60 s | never: 30 of 30 timed out |

Shell paint on every simulated return is the modelled 16 ms; it says nothing about a phone.

### After sync on foreground (#244), also SIMULATED

Same model, now driving the page's real `FreshnessTracker`. p50 / p95 ms, before → after. "Socket
dead" is a half-open link: neither end is told.

| Scenario | LAN before → after | Relay good | Relay poor |
|---|---|---|---|
| Back after 10 s, socket alive | 18 / 18 → 18 / 18 | 178 / 189 → 177 / 191 | 625 / 685 → 616 / 700 |
| Back after 60 s, table changed | 18 / 18 → 18 / 18 | 255 / 270 → 257 / 277 | 903 / 990 → 896 / 1031 |
| Back after 10 s, socket dead | never (60 s timeout) → 1552 / 1552 | never → 2663 / 2692 | never → 4472 / 4615 |
| Back after 5 min, socket dead | never (LAN) → 1552 / 1552 | 6096 / 6217 → 2663 / 2692 | 7899 / 8105 → 4472 / 4615 |

The poor relay link misses the 3 s reconnect budget: 2 s to decide the socket is dead, then about
2.5 s to open a new one (#250). The sim does not model Supabase's own socket having to reconnect
first, which would add to every relay reconnect.

Suspected delays 2 and 4 below are addressed, and delay 1 now waits 2 s rather than 5 s.

### Table payloads (#246), SIMULATED with synthetic fleets

`npm run bench:snapshot`. The daemon's real connection code on invented fleets, on one Mac. No
network, device or render is measured. *Before* is `a385558`. Sizes are KB of one connection's
table messages, JSON / deflated.

| Fleet (live, ended rows) | Connect, before | Connect, after | First message, after | One update, before | One update, after (deflated) |
|---|---|---|---|---|---|
| Small (5, 10) | 45.0 / 9.8 | 45.7 / 10.6 | deflated 2.0 | 45.0 / 9.8 | 0.16 to 0.49 |
| Typical (12, 30) | 138.7 / 27.9 | 140.2 / 29.2 | deflated 3.6 | 138.7 / 27.9 | 0.16 to 1.14 |
| Large (30, 150) | 493.2 / 96.3 | 500.2 / 101.6 | deflated 8.0 | 493.2 / 96.3 | 0.16 to 3.36 |

- An update is one row's activity, status or usage, an agent turn, or a job run.
- A whole connect costs 1 to 5 % more bytes. Only the order improves: the priority message comes first.
- Daemon time per update, typical fleet, p50 / p95 ms: 0.38 to 0.40 / 0.51 to 0.61 before,
  0.30 to 0.38 / 0.55 to 0.68 after. Connect: 0.57 / 0.82 before, 0.78 / 1.05 after.
  Table build time on real services is unchanged by this and not measured.
- The benchmarks do not model bandwidth, so they show no first-load gain from the order.
- `bench:resume` rows are unchanged within noise. Its tables are too small to be split.

## Largest suspected delays

From reading the code and the simulation above. **All unconfirmed on a device.**

| # | Suspected delay | Why |
|---|---|---|
| 1 | Relay, after a long absence: about 5 s before reconnecting even starts, then a whole new connection | The daemon has dropped a sleeping tab; the tab finds out from its own probe, which waits `RELAY_RESUME_PROBE_MS` (5 s). Then join, connect, open, and the table. Simulated 6 to 8 s. If iOS reports the Supabase channel as failed at once, the window is still 5 s. |
| 2 | Relay, link lost during a short absence (≤15 s): stale until the 3 min silence check | `shouldProbeOnResume` does not probe a tab quiet for 15 s or less. How often a short absence kills the link on an iPhone is unknown. |
| 3 | Relay cold start: nothing of the workbench shows until the Mac has answered | The loader connects, then loads the files, then the scripts, then the table. Each is one or more trips through Supabase. |
| 4 | Relay, quick app switch: a changed table can wait up to 5 s (LAN 1 s) | On becoming visible the coalescer still honours its interval since the last send (`SnapshotCoalescer.setHidden`). Code reading only; the simulation does not hit it. |
| 5 | LAN, socket killed while away: 250 to 500 ms of backoff | If the close event arrives after the page is visible, the first retry waits for the backoff timer (`reconnectNow` only shortens a timer already running). |

Not suspected from this: the 10 s hidden interval and the relay's 24 h hidden hold by
themselves. A held table goes out as soon as the tab says it is visible when the last send was
long ago. Daemon table build time is a guess here (30 ms) and may not be small on a busy Mac.

## Real-device results (to fill)

| Scenario | Records | Abandoned / timed out | Shell paint p50 / p95 | Fresh p50 / p95 | Stale on screen p50 / p95 | Largest stage gap |
|---|---|---|---|---|---|---|
| Relay, cold start | | | | | | |
| Relay, back ≤15 s | | | | | | |
| Relay, back 15 s to 3 min | | | | | | |
| Relay, back >3 min | | | | | | |
| Relay, after airplane mode | | | | | | |
| Relay, conversation open, back >3 min | | | | | | |
| LAN, cold start | | | | | | |
| LAN, back ≤15 s | | | | | | |
| LAN, back >3 min | | | | | | |

### Steps to fill it

Before the phone, on the Mac:

1. Merge, then `npm run app:install` (the daemon and the page it serves carry the tracing).
2. Redeploy the relay loader (`docs/remote-control-setup.md` §4): `npm run build`, then
   `npx netlify-cli deploy --prod --dir dist/relay-site --site <site id>`. Without this, relay
   records still have shell, socket, sync and fresh timings, but no `relay.*`, `probe.*`,
   `assets` or decode stages.
3. Check Preferences › Telemetry › *Record how sessions get noticed* is on.

On the iPhone, in the Home Screen app (relay). Keep a few sessions on the Mac active. Every time
you come back, leave the app in front for about 10 s.

1. Swipe the app away and open it once, to load the new build. Ignore this one.
2. Cold: swipe it away and reopen, 10 times.
3. Short: switch to another app for about 5 s and come back, 20 times.
4. Medium: lock the phone for 1 min, unlock, 10 times.
5. Long: leave it locked for 5 min or more, 10 times (spread over a day; include one overnight).
6. Network: airplane mode on for 15 s, off, with the app in front, 5 times.
7. Conversation: open a conversation and repeat step 5 a few times.
8. LAN, on the home Wi-Fi, in the LAN address: steps 2, 3 and 5.
9. Finish with one ordinary return, so anything queued is sent.

Then on the Mac:

```bash
aw metrics resume --since 2d          # add --json for every stage
```

Copy the `phone` rows into the table. The output has no titles or paths. Note the iPhone model,
iOS version, date, network and the daemon's build (`aw daemon status`) beside it.
