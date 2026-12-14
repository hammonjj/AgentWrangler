# Attention metrics (#201)

Before the Sessions view is redesigned (a triage inbox, a handoff card for finished work, a
"next item" flow), measure how the workbench is used today: how long a session that needs you
waits before you look, how many pile up, how fast asks are answered and from where, and whether
notifications get looked at. This is **instrumentation and a report only**. No table section,
status, notification or other UX changes.

## Shape

One more local log beside the per-turn telemetry, written the same way (`TelemetryLog`'s
pattern: append-only monthly JSONL, idempotent by `id`), and one report command.

| Piece | Where | What |
|---|---|---|
| Record types and the browser report parser | `src/shared/attention.ts` | Pure: no Node, no DOM. `parseAttentionReport` is strict, in the style of `parseTraceReport` |
| The log | `src/core/telemetry/attentionLog.ts` | `<data>/attention/YYYY-MM.jsonl`; writes nothing while `telemetry.attention` is off; prunes files older than 90 days at daemon start |
| The daemon's recorder | `src/core/telemetry/attentionRecorder.ts` | Turns session snapshots into status, ask and lifecycle records; takes ask answers, notices and browser reports; writes load samples |
| The report | `src/core/telemetry/attentionReport.ts` | Pure aggregation over a record stream, plus the text form |
| The browser half | `src/webview/common/attentionTrace.ts` | Like `ClickTrace`: clock and DOM injected, reports go to the daemon on the shell channel |
| `aw metrics attention` | `src/cli` | Reads the files directly, so it works with the daemon stopped and no browser open |

## Record

Every record: `{ v: 1, id, at, kind, session?, project?, provider?, client? }`, plus the
fields of its kind below. `session` is the session key (`claude:<id>`), `project` the repo name
the Project column shows (`projectName`), never a path. `client` is
`loopback | lan | relay | discord | cli | daemon`: for a browser, the listener its device signed
in on.

Kinds are namespaced and stable. A reader ignores kinds it does not know, so later events
(`session.reviewed`, `session.snoozed`, `inbox.next`) slot in without a schema change.

### Daemon side (authoritative)

| Kind | Fields | Emitted from |
|---|---|---|
| `status.changed` | `from`, `to`, `source: hooks \| inference`, and for `waiting`/`done`: `idle: question \| phrase \| request \| empty \| failed \| unknown` | The recorder, diffing the decorated session list (`remoteSessions` in `createApp`: archive, pause and runner state applied) on every change |
| `ask.opened` | `ask: permission \| question \| plan`, `askId` | Same diff: a session entering `blocked`, or its pending request id changing |
| `ask.answered` | `ask`, `askId`, `answer: allow \| always \| deny \| answered \| approved \| changes`, `latencyMs`; or `outside: true` with no client when it was settled where we cannot see (Claude Code's own dialog) | `src/app/approvals.ts` reports every applied answer, from every client, with the client read from the request scope. An ask that closes with no answer through there is written by the diff as `outside` |
| `session.lifecycle` | `action: started \| ended \| closed \| archived \| unarchived \| paused \| resumed \| taken-over \| released \| assigned \| unassigned`; `where: aw \| terminal \| editor \| other` on `started`; `how: x \| menu` on `closed` | `started`, `ended`, `archived`, `unarchived`, `paused`, `resumed`, `taken-over`, `released`: the diff (new session; status `ended` or gone; the `archived`, `paused` and `runnerOwned` decorations). `closed`: `SessionActions.closeSession` when it really closed. `assigned`/`unassigned`: the durable agents' `assign` |
| `notify.sent` | `notify: waiting \| done \| ask`, `channel: tab \| mac \| discord \| push`; `group` (#202: every copy of one event shares the first copy's id); `digestOf` (#211: a digest, with how many sessions it counted, and no `session`) | Since #211, `src/app/notifyCenter.ts` (the one notification policy) for every channel, only when a notice was actually delivered. Before #211: `daemon/clients.ts` for tabs, banner and push, and `createApp`'s done notice for Discord |
| `notify.suppressed` | `reason: stale-wait \| digest-window \| muted \| channel-dedupe \| finished-off \| no-channel`; `session` when it was about one | `notifyCenter` (#211): a notice the policy held back. `no-channel` (an ask or app notice with nowhere to go) was added during the build |
| `notify.muted` | `ms` | `notifyCenter` (#211): *Mute 1h* turned on, from any client |
| `prompt.submitted` | `where: aw \| outside` | #202: the `UserPromptSubmit` hook (`outside`), or a send through Agent Wrangler (`aw`) |
| `presence` | `state: active \| idle \| away \| asleep` | #202: `PresenceTracker`, on change only |
| `load.sample` | `live`, `busy`, `permission`, `question`, `plan`, `waiting`, `done`, `stuck`, `paused`, `attention` (`attentionV1`: blocked + waiting, its meaning since #201), `attentionV2` (`attentionTotal`, #204: asks + unread waiting/done, the badge's count; absent on older samples) | The recorder, every 60 s while any session is live; skipped when nothing changed since the last one, but written at least every 10 min |
| `session.read` | `read: unread \| reviewed \| snoozed`, `by: button \| key \| swipe \| reply \| outside \| close \| archive \| snooze-expired \| migration \| auto`, `snoozeMs` on a snooze; `client` when a person's request caused it | `src/core/readStateService.ts` (#203, triage inbox S1): exactly one per transition, none for a no-op |
| `session.parked` / `session.unparked` | `by: auto \| manual \| sweep \| woke`, `idleMs` (time since the last turn ended, measured before whatever woke it); `client` when a person's request caused it | `src/core/readStateService.ts` (#210, triage inbox S8). Manual and sweep parks when the action applies. The idle rule (`inbox.parkAfterMinutes`) is a view state, so the service checks `inboxGroupOf` at every list and from a timer armed for the soonest session to cross the line, and persists `parkedAt` so each park is logged once, across restarts. Unpark: `woke` (busy, ask, new turn), `manual` (*Unpark*, *Mark unread*, *Snooze*), `auto` (the setting changed); none when a parked session is archived or ends |

"Added to a section" from the brief has no source today: sections follow status, and there is
no user action that files a session into one. The kind is reserved for when there is.
Discord's ask cards are not logged as notices: they mirror an open ask (`ask.opened` covers
it) rather than announce a change.

### Browser side (reported, then validated and stamped)

The webshim watches the envelopes it already carries (a row click going out, a conversation's
`init` coming in, a composer `send`, a tapped notification) and the Page Visibility API, and
sends `{ type: 'attention', ... }` on the shell channel. The daemon parses it with
`parseAttentionReport` (unknown kinds, fields of the wrong type, ids of the wrong shape and
anything oversized are dropped), admits it through `authorize()` as `attention.report`, stamps
`at` (daemon clock) and `client`, and appends it. A report can only add a line to this log.

| Kind | Fields |
|---|---|
| `pane.opened` | `via: row \| notification \| keyboard \| deeplink \| auto-ask \| new-tab \| back \| other` |
| `pane.left` | `visibleMs` (counted only while the tab is visible and focused), `scrolledToEnd`, `replied` |
| `compose.sent` | `queued` (the session was busy, so the message waits), `hadAttachment`. No text |
| `tab.visibility` | `state: visible \| hidden \| focus \| blur`, `route: sessions \| agents \| jobs \| missions \| analytics \| preferences \| conversation` (`analytics` is no longer sent since #220; old records keep it); repeats dropped, at most one a second |
| `notify.clicked` | `nid`: the `notify.sent` record it answers, when the daemon still has it |
| `feature.used` | `route` (same values as `tab.visibility`), recorded as `feature: route.<route>`, `via: route`. Once per entry into a different route, and once when the tab connects (#214) |
| `inbox.filter` | `filter: all \| project` (#205). Never the project name |
| `inbox.action` | `action: allow \| deny \| always \| reply \| review \| snooze \| close \| park`, `where: row \| handoff \| menu \| swipe \| key \| notification`, on a session (#207 sends `where: row`; the handoff card, #208, sends `where: handoff` for `review`, `snooze` and `close`; #209 `where: key`, a strip button counting as its key; #210 `park` from `menu` or `handoff`; #212 `where: swipe`, and `where: menu` for *Mark reviewed* / *Snooze* from an Inbox row's menu). The answer itself is still `ask.answered` |
| `inbox.next` | `via: key \| button \| after-review \| upnext`, `target: decision \| turn \| none` (#209); `session` only when one opened |
| `handoff.shown` | `read: unread \| reviewed \| snoozed`, `evidence`: flags `tests`, `files`, or `['none']` (#208). Once per finished turn per tab, when the card is first drawn for it. Never its text |
| `row.peek` | `how: hover \| tooltip \| expand`, `ms` (#207). A mouse resting on an Inbox row ≥ 600 ms (`tooltip` from 1.5 s) that leaves without opening it; `ms` capped at 60 s. `expand` is reserved: the phone layout (#212) shipped without an expand, so it is never sent |

`via` is known from what caused the conversation to change: the table's row click or a
keyboard Enter on a row (a DOM event from the table to the shim), the shell's route
(`deeplink` on load, `back` on history back), a tapped notification, *Open in tab*. A
conversation that arrives with no cause is `auto-ask` when the session is asking, else
`other`. A re-`init` of the conversation already shown (a reconnect) is not a new look.

### Feature usage (#214)

`feature.used` is `{ feature, via: route \| cli }`. `feature` is a fixed name: `route.<route>` from
a tab, `cli.<command>` (`cli.sessions`, `cli.jobAdd`…) or `cli.<command>.<action>` (`cli.web.open`,
`cli.daemon.status`, `cli.mission.finish`) from `aw`. Never an argument, id, path or text. `aw`
appends its record straight to the local log (so it works with the daemon stopped) and skips
`help`, `version` and `metrics`. Same gate (`telemetry.attention`) and retention as the rest.
`aw metrics attention` ends with a *Feature usage* table (count and time since last use, most used
first); `--json` has it as `features`.

## Privacy

Metadata only: ids, enums, timestamps and durations. **Never** prompts, replies, titles,
nicknames, paths, tool inputs or hook payloads. The project is the repo name the table already
shows. The idle classification records *which rule* matched, not the text.

Local only: nothing is sent anywhere, no relay, no Discord. `telemetry.attention` (on by
default) stops every write when off. The `--json` report has no session keys: aggregates and
per-project counts only, so it is safe to paste into a conversation.

## Retention

At daemon start, month files older than 90 days are deleted (a month's file goes once its
last day is 90 days past). Deleting the `attention` folder removes everything.

## Report: `aw metrics attention [--since 7d] [--json]`

"Needs you" means a session went to `waiting`, `done` or `blocked`. A *look* is the next
`pane.opened` for that session. A session already on screen in a visible tab when it changed
counts as seen live, not as a look.

| Section | How |
|---|---|
| Time to first look | Median, p75, p90 from becoming needs-you to the next look; by status and by `via` |
| Unread backlog | Needs-you sessions with no look since, sampled each minute (gaps over 15 min without records are skipped as downtime): peak, median, minutes at ≥3 |
| Decision latency | Per ask kind from `ask.answered.latencyMs`, and which client answered |
| Ticket lifecycle | First busy → first done → last status change → closed or archived; done → busy → done round trips before close |
| Parallel load | Time-weighted distribution of `live`, `busy` and needs-you from `load.sample` |
| Switching | Looks per active hour (hours with any browser record); quick looks (< 10 s visible) vs reads |
| Notification effectiveness | Share of first looks via a notification; notices with no look at their session within 30 min |
| Waiting/Done heuristic check | Done sessions picked up again (busy) within 5 min: probably misfiled; Waiting sessions closed, archived or ended with no reply |
| Sessions left sitting | Needs-you for over 60 min with no look, by project |

## Added for the triage inbox (#202)

`docs/plans/triage-inbox.md` §8 is the source; this is what S0 shipped.

- **v1 is frozen.** The sections above read only the kinds they were defined over
  (`V1_KINDS` in `attentionReport.ts`, which includes #214's `feature.used`), so records of
  later kinds never move a v1 figure. `test/fixtures/attention-golden/` pins the v1 text and
  JSON for a fixed stream; change it only with the plan.
- **New kinds.** `prompt.submitted {where: aw | outside}` (the `UserPromptSubmit` hook via
  `HookLog.onPromptSubmitted`; `aw` when `SessionExecutors` runs the process; for a Codex thread
  run here, a turn starting from waiting/done). `presence {state: active | idle | away | asleep}`
  from `PresenceTracker` (`core/telemetry/presence.ts`; decision in `shared/presence.ts`).
  `notify.sent.group`: deliveries for one session within 60 s share the first one's id.
- **Taps.** Web Push taps reach `notify.clicked` (service worker → `aw:notice-tapped` event, or
  `?awNotice=` on a new window). Discord has no click event to report.
- **Report.** After the v1 sections: active-time first look, outside work, why done, by hour
  of day. `--until`, `--compare [file]` (default `attention/snapshots/baseline.json`, never
  committed) and `--snapshot` (`attention/snapshots/YYYY-MM-DD.json`, outside the prune).
- **Done reasons.** Done already recorded `idle: none` (nothing matched). It was kept as it is
  for comparability rather than renamed to the plan's `none-matched`.

## The rest of the triage inbox (#203–#213)

Every kind these stories added is in the tables above, at `v: 1`, and additive.

- **The v1-kept rule** (`triage-inbox.md` §8.1). No v1 kind or field changes meaning, and no
  v1 report figure reads a later kind. Two things look like v1 kinds but are not: a digest
  (`notify.sent` with `digestOf`) and a `notify.clicked` joined to a digest's group. Both are
  skipped by every v1 figure (sent, by channel, tapped, record count) and counted only in
  *Notifications (v2)*. `load.sample.attention` keeps its v1 meaning (blocked + waiting);
  D1's count is the new `attentionV2`. The golden test pins this: its later-records stream
  carries every new kind, digests and digest taps included, and the v1 output must not move.
- **Report sections added after v1**, in the order printed (text and `--json`): *Active-time
  first look* (`activeFirstLook`), *Outside work* (`outsideWork`), *Why done*, *Notifications
  (v2)* (`notificationsV2`), *By hour of day* (`byHour`), *Attention (v2) backlog*
  (`attentionV2`, #204), *Inbox flow* (`inboxFlow`, #209), *Where actions happen*
  (`actionsWhere`, #209), *Time to review* (`timeToReview`, #213: a turn ending, by the read
  state's rule, → the next `session.read: reviewed`, by `by`; turns never reviewed),
  *Parking* (`parking`, #213: parks and unparks by `by`, the parked count at each load sample
  and live − parked, time-weighted) and *Glances* (`glances`, #213: v1's opens under 10 s next
  to the `row.peek` count and duration).
- **`--compare`** reads every numeric leaf of both summaries, v1 sections first, then the rest
  as v2. Left out on purpose: the window's own times, per-project maps and the hour table.
