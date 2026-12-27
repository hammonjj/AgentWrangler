# Triage inbox: the Sessions UX overhaul

Date: 2026-12-05. Status: shipped 2026-12-05 (S0–S10); S11 measurement pending (§8.4, see
§11 for what changed during the build). Stories: §10 (also in `triage-inbox-stories.json`, in the
format of `browser-workbench-stories.json`). Builds on the attention metrics (#201,
`docs/plans/attention-metrics.md`). Reference stylesheet: `triage-inbox.css`.

## 0. For the agent implementing a story

- Read this whole file once, then only your story's section in §10 and the sections it cites.
- Each story is one worktree, one issue and one card, as CLAUDE.md says. Stories list
  `blockedBy`. Do not start a story whose blockers have not merged.
- **The metrics are part of every story** (§8). A story that adds a user action also adds its
  attention record. No story removes, renames or changes the meaning of an existing record
  kind or report section. §8.1 is a hard rule.
- **Reference images** (`reference/*.png`) show the intended look. They were drawn with sample
  data that includes real project names, so **they are never committed**: keep them outside
  the repo or in an ignored folder. The live design is the Design canvas linked in the issue.
  Match layout, hierarchy, colour roles and copy tone. Pixel-exact is not the goal.
- Every UI change must work in a pane 300px wide inside a 2000px tab, on a phone, and in light
  and dark themes (§6).
- Finish with the CLAUDE.md verification: typecheck, tests, `npm run app:install`, check
  `aw daemon status`, and tell James the route and what to click.

## 1. Why: what two days of attention records showed

From `aw metrics attention` over 2026-12-02 to 2026-12-04 (48 sessions, ~41 active hours).
Aggregates only.

| Finding | Number |
|---|---|
| Live sessions at once | median 15, max 21 |
| …of which busy | median 0, max 5 |
| Sessions closed / archived | 2 of 40 / 0. A session typically stays open ~24 h |
| Agent's first busy → first done | median 3 min |
| Needs you → first look | median 10 min, p90 1 h 42 min. Done is 50 of the 63 waits |
| Unread backlog (needs you, not looked at) | median 5, peak 10; at least 3 for 86% of the time |
| `attentionTotal` (the badge) over the same time | median 1, max 3. It leaves out Done |
| Notifications | 289 sent (~7 an hour), 0 tapped, 0 first looks via one; 87 of 159 notices got no look within 30 min; push and Discord both fire for one event |
| Permission answers | median 0 s; 48 of 77 answered outside Agent Wrangler |
| Done, then a reply within 5 min | 39 of 117 |
| Opens under 10 s | 31% of 176 |
| Resumed with no look in Agent Wrangler | 67 (the work went on in a terminal or editor) |

What follows from it:

1. The table isn't full of busy agents. It's full of finished conversations nobody put away.
2. The person, not the agent, is the bottleneck, and finished work is what waits.
3. The count people trust (badge, title) leaves out most of what is waiting.
4. Notifications are noise in their current form.
5. Permission prompts already work. Don't spend this overhaul on them.
6. "Done" usually means "your turn": the Waiting/Done split doesn't help with triage.
7. Many checks are glances, so a summary on the row would answer them.
8. Work outside Agent Wrangler has to count as "seen", or the inbox will nag.

## 2. Decisions

- **D1 · Attention = asks + unread finished work.** An ask is a permission, question or plan
  waiting on a person. Unread finished work is a session in `waiting` or `done` that the person
  hasn't dealt with yet (D2). This one number goes to the tab title, favicon badge, Inbox nav
  count, phone bottom bar, `aw status` and stale notifications.
- **D2 · Read state lives in the daemon, and opening a session does not clear it.** Each session
  has `read: unread | reviewed | snoozed` (plus `snoozeUntil`). The daemon owns it, persists it
  in `state.json`, and every client sees the same value (laptop, phone, `aw`). See §3 for what
  sets and clears it. Opening a conversation is a look (it is logged) but does not mark it
  reviewed: 31% of opens are glances, and a glance is not a review.
- **D3 · The Inbox groups by what you do, not by agent status.** The groups are *Needs a
  decision* (asks), *Your turn* (`waiting` + `done`, unread first), *Running* (`busy`, `stuck`),
  and a folded footer: *Parked · Snoozed · Ended*. Statuses, `sectionOf` and the status
  contract don't change. *All sessions* (today's table) stays as it is.
- **D4 · Parking is automatic and reversible.** A session is parked when it is `reviewed`, not
  busy and not asking, and idle for `inbox.parkAfterMinutes` (default 120). The person can also
  park by hand. Parking is a view state: no process is stopped. A parked session that turns
  busy, asks, or finishes a new turn comes back by itself. Parked is not Archived (a hide the
  person chose) and not Ended (no process).
- **D5 · Fewer notifications, one channel per event.** Asks notify right away. Finished work
  notifies only once it has been unread for `notify.staleAfterMinutes` (default 30), batched
  into one "N finished, unread for 30+ min" notice at most every 30 minutes. Each event goes to
  the first available channel in `notify.channels` order (default: open tab → Web Push →
  Discord → Mac banner), never to all of them. A *Mute 1h* action exists everywhere a notice
  shows.
- **D6 · The Inbox is the default route.** `#/inbox` is new; bare `#/` opens it. `#/sessions`
  stays as *All sessions*. The bar order becomes Agents · **Inbox** · All sessions · Jobs ·
  Missions · Analytics · Preferences.
- **D7 · Keyboard first on desktop, buttons always.** Every action has a visible control.
  Shortcuts and swipes are accelerators, never the only way.
- **D8 · Work done elsewhere counts.** A `UserPromptSubmit` hook from a terminal or editor, or
  answering an ask in Claude Code's own dialog, marks the session reviewed (`by: outside`).

## 3. State model

```
            new turn finishes (waiting|done)
 Running ───────────────────────────────────▶ Your turn · unread ──┐
   ▲  ▲                                          │  │  │            │ snooze
   │  │ ask opens                                │  │  │            ▼
   │  └──────────── Needs a decision ◀───────────┘  │  │       Snoozed ── snoozeUntil passes ──▶ Your turn · unread
   │                     │ answered                 │  │
   │                     ▼                          │  │ R / Mark reviewed / reply / outside prompt
   │                  Running                       │  ▼
   │                                                │ Your turn · reviewed ── idle ≥ parkAfter ──▶ Parked
   │                                                │                                              │
   └──────────── busy again (reply, outside prompt) ┴───────────── busy / ask / new turn ◀─────────┘
 close / × ▶ Ended (folded)       archive ▶ Archived (All sessions only, as today)
```

| Event | `read` becomes | Notes |
|---|---|---|
| A turn ends in `waiting` or `done` | `unread` | Even if it was reviewed before: a new turn is new work |
| *Mark reviewed* (button, R, swipe right) | `reviewed` | |
| The person sends a message from Agent Wrangler | `reviewed` | Replying is reviewing |
| `UserPromptSubmit` from outside Agent Wrangler | `reviewed`, `by: outside` | D8 |
| Close (× or menu), Archive | `reviewed` | |
| *Snooze* (S, button, swipe left) | `snoozed` until now + 1 h (choices: 1 h, 3 h, tomorrow 9:00 local) | |
| `snoozeUntil` passes | `unread` | It comes back with a dot |
| A snoozed session starts working (`busy`/`stuck`) | `reviewed`, `by: auto` | The snooze was for the work as it stood; the next turn end makes it `unread` |
| The session asks | unchanged | Asks show in *Needs a decision* whatever `read` is |
| Opening the conversation | unchanged | A look, logged as `pane.opened` |

Migration: at first start on the new build, every live session in `waiting` or `done` starts
`unread`, everything else `reviewed`. Sessions idle over `parkAfterMinutes` start parked, so the
first view isn't 15 rows of history.

Inbox group, as a pure function in `src/shared/inbox.ts`
(`inboxGroupOf(session, read, now, settings)`):

| Condition, first match wins | Group |
|---|---|
| archived | none (All sessions only) |
| `blocked`, or an open question or plan (except the very question or plan snoozed from its row, by requestId, #207: W8) | `decision` |
| `ended` | `ended` (folded footer) |
| `busy` or `stuck` | `running` |
| `snoozed` and `snoozeUntil > now` | `snoozed` (folded footer) |
| `paused` | `running`, with the existing paused chip |
| `waiting`/`done` and `unread` | `turn` |
| `waiting`/`done`, `reviewed`, idle < `parkAfterMinutes`, not parked by hand | `turn` (no dot) |
| otherwise | `parked` (folded footer) |

`busy`/`stuck` comes before `snoozed` (moved after the epic's review): a snoozed session that
starts working again is running, not put off. The daemon also ends the snooze when that happens
(`session.read` `reviewed`, `by: auto`), so a new ask or turn after it shows as usual, and a
snooze hides only the ask whose requestId it stored. A paused session's finished turn is not in
the attention count or the digest, matching its place in *Running*.

Sort order: *decision* by wait time, longest first. *turn* puts unread first, then by time since
the turn ended, oldest first. *running* is soonest ETA first.

## 4. Workflow examples

These are the acceptance scenarios. Each story names the ones it must pass.

**W1 · Start of day.** Overnight, 17 sessions were left open. James opens Agent Wrangler: the
Inbox shows 1 decision, 3 *Your turn* (2 unread) and 2 running. The footer says *Parked (11) ·
Ended (4)*. The tab reads `(3) Inbox · Agent Wrangler`. He presses N: the oldest decision opens.
A answers it, and the next item opens by itself.

**W2 · An agent finishes while he's reading another.** He's reading session A. Session B
finishes. B appears in *Your turn* with a dot, the count goes from 2 to 3, and the up-next bar
reads *Up next: 3 reviews*. No pop-up and no push. His place in A doesn't move.

**W3 · Review and move on.** He presses N to open B. The handoff card says what B did, that
nothing is blocking, and that 412 tests passed across 6 files. He presses R: B is reviewed (no
dot, it stays in *Your turn* until it parks), and the next unread opens. When nothing is left,
the pane says *All caught up* and offers the next running session's ETA.

**W4 · A permission prompt from the phone.** The phone gets one push (not a Discord message
too): *Permission: Bash in <repo>*. Tapping it opens the Inbox at the decision, where Allow is
44px tall. He allows, and the row moves to *Running*.

**W5 · He continued in the terminal.** A session he runs in iTerm finishes. It shows as unread.
He types a follow-up in iTerm. The `UserPromptSubmit` hook marks it reviewed (`by: outside`),
the dot goes, and the count drops, without him touching Agent Wrangler.

**W6 · Nobody looked for 30 minutes.** Three sessions finished and stayed unread for 30 min.
One push arrives: *3 finished, unread for 30+ min*. Nothing else for 30 minutes, whatever else
finishes. *Mute 1h* in the notice suppresses even that.

**W7 · End of day.** *Park everything reviewed* in the footer menu parks every reviewed,
non-busy session at once. The Inbox shows only what still needs him.

**W8 · Snooze.** A question he can't answer yet: S snoozes it for 1 h. It leaves the count. At
the hour it returns unread, at the top of *Your turn*.

**W9 · A parked session wakes.** A parked session's scheduled job fires and it starts working.
It moves to *Running* by itself, and to *Your turn · unread* when it finishes.

## 5. Information shown

### 5.1 Inbox row (`reference/01-inbox-desktop.png`, left pane)

- Line 1: project chip (one of six hues, by a stable hash of the repo name), title (nickname if
  set), and the age on the right: time waiting for asks, time since the turn ended for *Your
  turn*. Unread rows have a bold title and a blue dot.
- Line 2, the summary: for *Your turn*, the first sentence of the agent's last reply (≤140
  characters, markdown stripped). For an ask, the ask itself: `Permission · Bash: <command>`, or
  the question text. Computed on display, never logged.
- Line 3, evidence: `✓ tests` / `✗ tests` / `no checks run`, `N files +A −D`, and cost (the
  existing usage figure). Tests come from the last test-like Bash command of the turn (`npm
  test`, `vitest`, `pytest`, `go test`, `cargo test`, `dotnet test`, or a command the repo
  policy names) and its exit code. Files and lines come from the turn's Edit/Write/MultiEdit
  tool calls. Show nothing rather than a guess.
- Ask rows carry their actions inline: **Allow / Deny** (plus *Always allow* when the prompt
  suggests a rule) for permissions; **Reply** and **Snooze** for questions and plans. All go
  through `src/app/approvals.ts`.
- Running rows are one compact line: chip, title, current tool, a progress bar against the
  existing ETA, and the ETA (orange past p90, as today).

### 5.2 Handoff card (`reference/01-inbox-desktop.png`, right pane)

Pinned at the top of the conversation, above the transcript, while the session is in *Your
turn*. It reads *Finished N min ago — you haven't reviewed it* when unread, and *Reviewed* in
its quiet style after.

| Column | Source |
|---|---|
| What it did | The last reply's opening paragraph (≤300 characters), with a *Show the rest* link |
| What it needs from you | Waiting: the question (from `needsReplyReason`'s match). Done: *Nothing blocking*. When the reply names a follow-up ("worth a look before you merge"), that sentence |
| Evidence | Tests, files changed (each file name opens the file viewer), worktree/branch, the existing usage line |

Actions: **Mark reviewed → next** (R), **Open diff**, **Snooze 1h** (S), and, separated,
**Ticket done · close session** (X; it closes the session the way × does).

### 5.3 Up-next bar and the empty state

One line above the composer: *Up next: N decisions · M reviews* with **Go (N)**. Hidden when
both are zero. Empty Inbox: *All caught up*, the soonest running ETA, and *Park everything
reviewed* when anything can be parked.

### 5.4 Attention count, title, favicon (`reference/02-attention-and-notifications.png` §1)

Title: `(N) Inbox · Agent Wrangler`, using `tabTitle` with the new count. When N > 0, the title
on a wide tab may add the split: `(2 ask · 3 turn) …`. The favicon badge stays as it is (`9+`
cap), fed by the new count.

## 6. Visual and interaction spec

- **Stylesheet:** `triage-inbox.css` is a reference implementation: tokens, every component
  class, narrow and touch variants. Fold it into `dashboard.css` and the conversation CSS
  following repo rules (classes only because of the CSP; selectors scoped to `#app` and
  `#convApp`; narrow from a class, never `@media` width).
- **Colour roles:** orange `--aw-ask` means a person is needed now. Blue `--aw-unread` means
  unread finished work. Green `--aw-reviewed` means passed or reviewed. Everything else uses the
  existing `--vscode-*` tokens. Both themes are defined. Text passes 4.5:1, and orange and blue
  differ in lightness as well as hue.
- **Type:** the app's existing stack and 13px base. Group headings are 11px uppercase with
  0.06em tracking. The Inbox title is 18px.
- **Spacing:** rows have 12px horizontal inset and 10px/12px padding with 6px gaps. Running rows
  are 7px vertical.
- **Motion:** a row that changes group moves without animation in v1. If you add a transition,
  keep it under 150ms and honour `prefers-reduced-motion`.
- **Copy:** short, in the person's terms ("Your turn", "Needs a decision", "Park"), no agent
  jargon in headings. Durations use the existing helpers.

### 6.1 Responsiveness

| Width (of the pane, not the window) | Behaviour |
|---|---|
| ≥ 720px | As drawn: three-line rows, evidence line, inline ask actions in a row |
| 300–719px (`#app.narrow`) | Evidence line hidden (its facts go in the row tooltip and the handoff card). Summary wraps to two lines. Filter chips scroll sideways. The handoff card's three columns stack (`#convApp.narrow`, added from a ResizeObserver like the table's) |
| Phone (one pane at a time, `.touch`) | `reference/03-inbox-phone.png`: Inbox first, conversation second with *‹ Back*. Ask buttons split the row 50/50 at 44px. Bottom bar: Chat, Work, Inbox · N, Projects (#254; was Inbox · N, All, Agents, More). Swipe right marks reviewed, swipe left snoozes, each with an undo toast, and every swipe action also exists in the long-press menu. The keyboard strip is hidden. The composer stays above the on-screen keyboard |

At 300px nothing is clipped: title, age, dot and chip always show, and the title ellipsises
first.

### 6.2 Keyboard (desktop, when focus isn't in a text field)

| Key | Action |
|---|---|
| N | Open the next item: the oldest decision, else the oldest unread *Your turn* |
| J / K | Next / previous row in Inbox order |
| Enter | Open the focused row |
| R | Mark reviewed, then open the next item |
| S | Snooze (1 h; Shift+S picks a duration) |
| A / D | Allow / deny the focused permission ask (only when exactly one is focused) |
| X | Close the session (asks first only when a turn is in flight, like ×) |
| P | Park now |
| ? | Shortcut help |
| Esc | Back to the list (phone) / clear focus |

Scope shortcuts to the workbench document. Don't steal keys from the composer, the `@` picker
or dialogs. The repo already has `keydown` handlers in `dashboard/main.ts`, so extend those
rather than adding a global one.

### 6.3 Accessibility

Rows are focusable (`tabindex=0`) with `aria-selected` for the open one. Groups are lists with
a heading. Unread is announced (`aria-label` "unread"), never shown by colour alone (dot plus
bold). Ask actions are real buttons. Count changes go through one polite live region (*3 need
you*), throttled to one announcement every 10 s.

## 7. Settings (new)

| Key | Default | Meaning |
|---|---|---|
| `inbox.enabled` | `true` | Inbox is the default route. Off restores today's `#/` |
| `inbox.parkAfterMinutes` | `120` | Reviewed and idle this long ⇒ parked. `0` = never auto-park |
| `notify.staleAfterMinutes` | `30` | Unread finished work notifies only after this |
| `notify.digestIntervalMinutes` | `30` | At most one stale notice per interval |
| `notify.channels` | `["tab","push","discord","mac"]` | Preference order. Each event goes to the first available channel |
| `notify.finishedImmediately` | `false` | Escape hatch: the old behaviour for finished work |

Existing `notifyOnWaiting`, `notifyWhenWindowClosed`, `remote.notificationsEnabled` and
`remote.notifyOnDone` keep working as on/off switches for their channel. Document how they
combine in the README.

## 8. Metrics

### 8.1 Keep everything that exists (hard rule)

- Every record kind and field in `docs/plans/attention-metrics.md` keeps being written, with
  the same meaning, at `v: 1`. New fields are additive. A reader ignores what it doesn't know.
- Every section of `aw metrics attention` keeps its current definition, including "needs you"
  = went to `waiting`, `done` or `blocked`, and "look" = `pane.opened`. New definitions are
  **new sections next to the old ones**, never replacements. This is how before and after stay
  comparable.
- Add a golden test: a fixed synthetic record stream whose v1 report (text and `--json`) is
  checked in, and must not change unless the plan is updated on purpose.
- The per-turn telemetry (`orchestration/telemetry/`) is untouched.
- Retention stays at 90 days. Add an opt-in `aw metrics attention --snapshot` that writes the
  `--json` summary to `<data>/attention/snapshots/YYYY-MM-DD.json` (aggregates only), kept
  indefinitely, so long-term trends survive the 90-day prune.

### 8.2 New record kinds

Each kind is emitted by the story that adds the behaviour (named in brackets). Same privacy
rules: ids, enums, durations; never text, titles or paths.

| Kind | Fields | Story |
|---|---|---|
| `session.read` | `read: unread \| reviewed \| snoozed`, `by: button \| key \| swipe \| reply \| outside \| close \| archive \| snooze-expired \| migration \| auto`, `snoozeMs?` | S1 |
| `session.parked` / `session.unparked` | `by: auto \| manual \| sweep \| woke`, `idleMs` | S8 |
| `inbox.next` | `via: key \| button \| after-review \| upnext`, `target: decision \| turn \| none` | S7 |
| `inbox.action` | `action: allow \| deny \| always \| reply \| review \| snooze \| close \| park`, `where: row \| handoff \| menu \| swipe \| key \| notification` | S4, S6, S7, S10 |
| `inbox.filter` | `filter: all \| project` (no project name) | S3 |
| `row.peek` | `how: hover \| tooltip \| expand`, `ms` | S4 |
| `handoff.shown` | `read`, `evidence: tests \| files \| none` (flags) | S6 |
| `notify.sent` (new fields) | `group` (one id shared by every channel for one event), `digestOf?` (count) | S0, S9 |
| `notify.suppressed` | `reason: stale-wait \| digest-window \| muted \| channel-dedupe \| finished-off` | S9 |
| `notify.muted` | `ms` | S9 |
| `prompt.submitted` | `where: aw \| outside` (from `UserPromptSubmit`) | S0 |
| `presence` | `state: active \| idle \| asleep \| away`, from tab visibility, the Mac's HID idle time (> 5 min = idle) and the existing sleep watcher | S0 |
| `status.changed` (fix) | Record the Done reason too: `idle: none-matched \| failed \| …`. Every Done today records nothing | S0 |
| `project` (fix) | Sessions currently attributed to `unknown` get their repo name | S0 |

### 8.3 New report sections (`aw metrics attention`)

All are added after the existing sections, in text and `--json`.

| Section | Definition |
|---|---|
| Active-time first look | Time to first look counting only `presence: active` time. Shown next to the v1 figure |
| Time to review | Turn ended → `session.read: reviewed`; median, p75, p90; by `by` |
| Attention (v2) backlog | D1 count over time: peak, median, minutes ≥ 3. Shown next to the v1 backlog |
| Inbox flow | `inbox.next` per active hour; share of reviews that came from R→next; *All caught up* reached per day |
| Where actions happen | `inbox.action` by `where`; asks answered from the row vs the conversation vs outside |
| Parking | Live vs parked over time; auto vs manual vs sweep; parked sessions that woke |
| Notifications (v2) | Sent per active hour, by kind and channel; groups (events) vs deliveries; suppressed by reason; first looks within 2 min of a notice (a proxy for channels that can't report a tap); taps where they can be reported |
| Outside work | `prompt.submitted` by `where`; reviews `by: outside` |
| Glances | Opens under 10 s (v1), and `row.peek` count: does the row summary replace opens? |
| By hour of day | Backlog and first-look median for each local hour |

Add `--until <date>` and `--compare <file.json>`. The baseline is James's `attention-2026-12-04.json`. It names his projects, so it is **never committed**: read it from a path he gives (default `<data>/attention/snapshots/baseline.json`). `--compare` prints each v1 and v2 figure next to
the same figure from an earlier `--json` (for example the baseline in §1), with the change.

### 8.4 Success targets (check two weeks after S3–S9 ship, with `--compare` against the baseline)

| Measure | Baseline | Target |
|---|---|---|
| Needs you → first look, median (active time) | 10 min (wall clock) | ≤ 5 min |
| Unread backlog median (v1 definition) | 5 | ≤ 2 |
| Live sessions visible in the Inbox, median | 15 (whole table) | ≤ 6 |
| Notifications per active hour | ~7 | ≤ 2 |
| Opens under 10 s | 31% | ≤ 15% |
| Sessions left > 60 min with no look, per day | ~14 | ≤ 3 |

## 9. Out of scope

Changing status detection or the Waiting/Done heuristic (D3 makes it unimportant for triage).
Changing how permission prompts render in the conversation. A new chat layout. Accounts or
per-user read state (one user; read state is host-wide, like other preferences). Anything
public-facing: no new listener, and the relay rules are unchanged.

## 10. Stories

Shared definition of done for every story:

- Typecheck and tests green. New pure logic lives in `src/shared/` with unit tests.
- Works at a 300px pane, ≥720px, on a phone, and in light and dark themes. Phone checks are
  named for James to do on a paired device.
- Its §8.2 records are emitted and tested. §8.1 is respected (the golden test passes).
- README updated where behaviour changes.
- `npm run app:install`, `aw daemon status` checked, and James told the route and what to try.

### S0 · Metrics groundwork before the overhaul
- effort: M · labels: feature, metrics · blockedBy: —

**Purpose.** Measure what the baseline couldn't, before any UX changes, so the before/after
comparison is fair.

**Scope.**
- `prompt.submitted {where}` from `UserPromptSubmit` hook events and from Agent Wrangler sends.
- `presence` records from tab visibility, Mac HID idle and the sleep watcher.
- `notify.sent.group`: one id shared by every channel that delivers the same event. Verify that
  a tapped Web Push notification reports `notify.clicked`, and fix it if not.
- Record the Done reason on `status.changed`. Fix `unknown` project attribution.
- Report: the active-time first look, outside work and by-hour-of-day sections, plus
  `--until`, `--compare` and `--snapshot` (§8.3, §8.1).
- The golden test for the v1 report (§8.1).

**Acceptance criteria.**
- [ ] Each new record is written with the fields in §8.2, and nothing else (a test enumerates the fields).
- [ ] A push tap produces `notify.clicked` with the `nid`, or the README says why a channel can't report one.
- [ ] One event delivered to push and Discord produces two `notify.sent` records sharing one `group`.
- [ ] `aw metrics attention --compare baseline.json` prints v1 figures side by side, with the change.
- [ ] The golden v1 report test passes, and no existing report figure changes for the same input.
- [ ] `telemetry.attention` off still stops every write, the new kinds included.

**Effort.** M: additive records and report sections. Uncertainty: HID idle from a LaunchAgent
(`ioreg` `HIDIdleTime` works without extra permissions; confirm).

### S1 · Read state in the daemon
- effort: M · labels: feature · blockedBy: —

**Purpose.** Unread, reviewed and snoozed, owned by the daemon and shared by every client. This
is D2 and the base of everything else.

**Scope.**
- A read-state store (persisted in `state.json`, keyed by session key, pruned with ended sessions).
- Transitions exactly as the §3 table, including the outside-prompt and close/archive rules and
  the first-run migration.
- Actions `session.markReviewed`, `session.snooze {until}` and `session.markUnread` through
  `authorize()` and `SessionActions`, available from the browser, `aw`
  (`aw review <key>`, `aw snooze <key> [1h|3h|tomorrow]`) and Discord's existing session commands
  where they fit.
- Expose `read` and `snoozeUntil` on the session wire model.
- `session.read` records.

**Acceptance criteria.**
- [ ] A turn ending in `waiting` or `done` sets `unread`, including on a previously reviewed session.
- [ ] Opening a conversation does not change `read`.
- [ ] Mark reviewed on a laptop shows reviewed on a paired phone within one snapshot.
- [ ] A `UserPromptSubmit` from a terminal marks the session reviewed `by: outside` (W5).
- [ ] A snooze expires to `unread` at `snoozeUntil`, including after a daemon restart (W8).
- [ ] Read state survives a daemon restart, and ended sessions' entries are pruned.
- [ ] Every transition writes one `session.read` record.

**Effort.** M. Uncertainty: low. The hook stream and session store already carry what's needed.

### S2 · One attention count everywhere
- effort: S · labels: feature · blockedBy: S1

**Purpose.** D1: the badge, title and counts include unread finished work.

**Scope.** Change `attentionTotal` in `src/shared/tabAttention.ts` (asks + unread
`waiting`/`done` − snoozed − archived + mission attention). Use it for the tab title, favicon,
Inbox nav badge, phone bottom bar and `aw status`. Keep a function for the v1 count, because the
attention recorder's `load.sample.attention` must keep its v1 meaning: add `attentionV2` as a
new field instead.

**Acceptance criteria.**
- [ ] With 1 permission ask, 2 unread done and 1 reviewed done, the title reads `(3) …` and the badge 3.
- [ ] Snoozed and archived sessions don't count. A snooze expiring raises the count.
- [ ] `load.sample` keeps `attention` (v1) unchanged and adds `attentionV2`.
- [ ] `aw status` shows the same number as the tab.

**Effort.** S.

### S3 · The Inbox route and its groups
- effort: L · labels: feature, ui · blockedBy: S1

**Purpose.** D3 and D6: the default view groups by what the person has to do.

**Scope.**
- `src/shared/inbox.ts`: `inboxGroupOf` and the sort order from §3, pure and tested.
- Route `#/inbox` (bare `#/` when `inbox.enabled`). Rename the Sessions tab to *All sessions*;
  it otherwise doesn't change.
- Inbox list: header with counts, project filter chips (with counts; the filter is remembered per
  browser), the groups *Needs a decision*, *Your turn* and *Running*, and the folded footer
  *Parked (n) · Snoozed (n) · Ended (n)* that expands in place.
- Rows use the existing row data for now: chip, title, age and dot. The summary and evidence
  lines come in S4.
- Selection and opening reuse the existing row-click path (and its `pane.opened` `via: row`).
- `inbox.filter` records.
- Look: `reference/01-inbox-desktop.png` (left), `triage-inbox.css` §inbox.

**Acceptance criteria.**
- [ ] Every row of the §3 group table has a unit test, including archived and paused.
- [ ] W1's layout: decisions on top, unread first in *Your turn*, footer counts right.
- [ ] A session changing status moves group within one snapshot, with no reload.
- [ ] At a 300px pane, title, chip, age and dot are visible and nothing overflows.
- [ ] With `inbox.enabled` off, `#/` opens the old table exactly as before.
- [ ] Light and dark themes both pass contrast on headings, chips and dots.

**Effort.** L: a new view in the largest webview file. Uncertainty: moderate, since
`dashboard/main.ts` is about 2,600 lines, so put the Inbox in its own module (`dashboard/inbox.ts`).

### S4 · Inbox rows: summary, evidence and inline asks
- effort: M · labels: feature, ui · blockedBy: S3, S5

**Purpose.** Answer the glance from the row: 31% of opens are under 10 s.

**Scope.** Summary line and evidence line (§5.1) from S5's data. Inline Allow, Deny and Always
allow for permission rows, and Reply and Snooze for questions and plans, through
`approvals.ts`. Running rows in compact form with the ETA bar. Row tooltip with the full
summary and evidence. `inbox.action {where: row}` and `row.peek` records.

**Acceptance criteria.**
- [ ] Allow on a row answers through `approvals.ts`. A second client sees it answered. A late answer is told *already answered*.
- [ ] Evidence shows `✓ tests` only when a test-like command ran in that turn and exited 0, and `✗ tests` on non-zero. Otherwise *no checks run*.
- [ ] No reply text, command text or file name is written to any log.
- [ ] At a narrow pane the evidence line hides and the summary wraps to two lines.
- [ ] W4 passes on a phone (James checks it).

**Effort.** M.

### S5 · Turn digest: what the agent did, in data
- effort: M · labels: feature · blockedBy: —

**Purpose.** One source for the row summary and the handoff card.

**Scope.** In the daemon, compute a `TurnDigest` per session's last finished turn from the
transcript the session view already reads: `lead` (the first sentence and paragraph of the last
reply, markdown stripped), `ask` (the matched question, if any), `followUp` (a sentence naming
a follow-up, from a short phrase list), `files[]` (paths from Edit, Write and MultiEdit, relative
to the session folder), `added` and `removed`, `tests` (`pass | fail | none` with the matched
command kind), and `endedAt`. Send it on the session snapshot. Never log it. Claude first; Codex
where its rollout gives the same facts, else empty fields.

**Acceptance criteria.**
- [ ] Fixtures (synthetic transcripts, `/Users/test/proj` paths) cover: a plain done, a question, a failed test run, no tests, a multi-file edit, and a reply with a follow-up.
- [ ] A digest is computed once per turn, not per snapshot (test it with a counter).
- [ ] Missing facts are absent, never guessed or zero.

**Effort.** M. Uncertainty: low. The transcript tail and blocks are already parsed.

### S6 · The handoff card
- effort: M · labels: feature, ui · blockedBy: S1, S5

**Purpose.** Review a finished ticket in one place, then move on.

**Scope.** The card in §5.2 at the top of the conversation pane while the session is in *Your
turn*. Unread and reviewed styles. Actions *Mark reviewed → next* (needs S7's next; until S7
merges it only marks reviewed), *Open diff* (the existing file and diff viewer for the turn's
files), *Snooze 1h* and *Ticket done · close session*. Columns stack at a narrow pane. Add a
ResizeObserver class to `#convApp` the way the table does. `handoff.shown` and
`inbox.action {where: handoff}` records. Look: `reference/01-inbox-desktop.png` (right),
`triage-inbox.css` §handoff.

**Acceptance criteria.**
- [ ] The card shows for `waiting`/`done`, hides while busy, and comes back unread after the next turn.
- [ ] Mark reviewed changes the card to its reviewed style and clears the dot everywhere.
- [ ] *Ticket done* closes the session the same way ×/Close does (same confirm rule).
- [ ] At a 300px conversation pane the columns stack and every button stays reachable.
- [ ] Works for sessions Agent Wrangler doesn't run (read-only transcript) as well as hosted ones.

**Effort.** M.

### S7 · Next item, the up-next bar and keyboard shortcuts
- effort: M · labels: feature, ui · blockedBy: S3, S6

**Purpose.** Work the queue without hunting through it (W1, W3).

**Scope.** A pure `nextItem(inbox)` (the oldest decision, else the oldest unread turn). N, J, K,
Enter, R (review then next), S, Shift+S, A, D, X, P, ? and Esc as in §6.2. The up-next bar and
*All caught up* empty state (§5.3). A shortcut help dialog. `inbox.next` and
`inbox.action {where: key}` records.

**Acceptance criteria.**
- [ ] W1 and W3 pass end to end with the keyboard alone.
- [ ] No shortcut fires while typing in the composer, the `@` picker, a dialog or any input.
- [ ] A and D act only on a focused permission row, and never on a question or plan.
- [ ] R on the last unread item shows *All caught up*.
- [ ] Every shortcut has a visible button, and the strip is hidden on touch and narrow panes.

**Effort.** M.

### S8 · Parking
- effort: S · labels: feature · blockedBy: S1, S3

**Purpose.** D4: the visible list is the working set, not history (15 live → a handful).

**Scope.** Auto-park in `inboxGroupOf` using `inbox.parkAfterMinutes`. A manual *Park* (row
menu, P, handoff overflow). *Park everything reviewed* in the footer menu. Wake rules (busy, ask
or new turn ⇒ back). Persist manual parks with the read state. `session.parked` and
`session.unparked` records. The new settings in Preferences.

**Acceptance criteria.**
- [ ] A reviewed, idle session parks after `parkAfterMinutes`, and `0` never auto-parks.
- [ ] A parked session that starts work shows in *Running* within one snapshot (W9).
- [ ] *Park everything reviewed* parks only reviewed, non-busy, non-asking sessions (W7).
- [ ] Parking stops no process, and `aw status` still lists parked sessions as live.

**Effort.** S.

### S9 · Notifications: asks now, stale work batched, one channel
- effort: M · labels: feature · blockedBy: S0, S1

**Purpose.** D5. 289 notices with 0 taps is noise. Make the few that remain worth reading.

**Scope.** One notification policy in the daemon that every channel goes through (tab, Web Push,
Discord, Mac banner): asks right away; finished work only after `notify.staleAfterMinutes`
unread, batched, at most one per `notify.digestIntervalMinutes`; each event to the first
available channel in `notify.channels`; *Mute 1h* on every notice. Discord's ask cards (which
mirror open asks) keep working, but Discord is no longer a second copy of a push. Settings in
Preferences, plus a README section on how the old switches combine. `notify.sent` (with `group`
and `digestOf`), `notify.suppressed` and `notify.muted` records.

**Acceptance criteria.**
- [ ] W2: a finish while a tab is open produces no push, no Discord message and no pop-up.
- [ ] W6: three unread finishes produce exactly one notice after 30 min, then nothing for 30 min.
- [ ] One ask produces exactly one delivery (one `notify.sent` per `group`).
- [ ] Mute 1h suppresses every notice, asks included, for an hour. Each one is logged `notify.suppressed {reason: muted}`, and the in-app count keeps updating.
- [ ] `notify.finishedImmediately` restores the old behaviour for finished work.
- [ ] Existing switches (`notifyOnWaiting`, `remote.notificationsEnabled`, …) still turn their channel off.

**Effort.** M. Uncertainty: moderate. Notices are sent from several places today
(`daemon/clients.ts`, `createApp`'s Discord done notice), and they must all move behind the one
policy.

### S10 · The Inbox on a phone
- effort: M · labels: feature, ui, phone · blockedBy: S3, S4, S7

**Purpose.** The same triage loop on the phone, where push arrives.

**Scope.** `reference/03-inbox-phone.png`. Inbox first, *‹ Back* from the conversation. Ask
buttons at 44px, side by side. Swipe right to review and left to snooze, with an undo toast and
the long-press menu as the equivalent. A bottom bar (Inbox · N, All, Agents, More). The handoff
card stacked. A tapped push opens the right row (`pane.opened via: notification`).
`inbox.action {where: swipe}`.

**Acceptance criteria.**
- [ ] W4 on a paired phone (James checks it): tap the push → decision → Allow, in two taps.
- [ ] Every swipe action is also reachable without swiping.
- [ ] Every touch target is ≥ 44px, the composer stays above the keyboard, and nothing scrolls sideways.
- [ ] Works over LAN and over the relay.

**Effort.** M.

### S11 · Docs, cleanup and the two-week check
- effort: S · labels: docs · blockedBy: S2, S3, S4, S6, S7, S8, S9, S10

**Purpose.** Leave the repo describing what ships, and close the loop on the targets.

**Scope.** README: the Inbox, read state, parking, notification policy, shortcuts, settings, and
the new attention records and report sections. Update `docs/product-context.md` §3 and
`attention-metrics.md` (new kinds, the v1-kept rule). Remove dead code paths the Inbox made
redundant. Don't remove the *All sessions* table. Write a dated note in this plan with
`aw metrics attention --since 14d --compare baseline.json` results against §8.4, and open
issues for misses.

**Acceptance criteria.**
- [ ] The README's behaviour sections match the shipped UI (spot-check every §6.2 shortcut and §7 setting).
- [ ] The §8.4 table is filled in with measured values and dated.

**Effort.** S.

## 11. As built (2026-12-05)

S0–S10 merged on 2026-12-05, then a review-fix merge (#202–#212). S11 (#213) brought the docs
in line, added the last report sections and removed dead code. The §8.4 measurement is still to
do: about two weeks after the install, run `aw metrics attention --since 14d --compare
<baseline>`, fill in §8.4 with the date, and open issues for misses. Where the build differs
from the plan above, the build wins:

| Area | Plan | As built |
|---|---|---|
| Snooze | Ends when `snoozeUntil` passes | Also ends when the session starts working again (`session.read` `reviewed`, `by: auto`). A snooze set on a question or plan stores that ask's requestId and hides only that ask (#203, #207) |
| §3 group order | `snoozed` before `busy`/`stuck` | `busy`/`stuck` first: a snoozed session that works shows in *Running* (§3 table updated) |
| Paused | `running` with its chip | Same, and a paused session's finished turn is left out of the attention count and the digest (#204, #211) |
| Unread since | First turn end | Moves on with every turn end, so the digest clock starts from the latest turn (#203) |
| Done reason | Rename to `idle: none-matched` | `idle: none` kept as it was, for comparability, and printed under *Why done* (#202) |
| `notify.suppressed` | Five reasons | Plus `no-channel`: an ask or app notice with nowhere to go (#211) |
| `notify.channels` | A JSON list | A comma-separated string, default `tab,push,discord,mac` (#211) |
| Notice taps | Open the conversation | Land on the Inbox at the row: on a phone a decision stays on the list (Allow is the second tap), a finished turn opens from there; side by side the conversation opens with the row revealed; a digest opens the Inbox (#212) |
| `?awMute=1` | Mutes | Asks *Mute notifications for 1 hour?* first, since any link could carry it (#211) |
| Title split | Optional `(2 ask · 3 turn)` | Not added (#204) |
| Accessibility | `aria-selected` on the open row | `aria-current="true"` (valid on a list item) (#205) |
| A / D keys | A focused permission ask | Need a row with keyboard focus, never the open conversation alone (#209) |
| Park | — | *Park* on an unread session marks it reviewed too; *Unpark* brings it back unread; refused while working, asking or paused (#210) |
| `row.peek {how: expand}` | Phone expand | No expand shipped, so never sent (#212) |
| Discord | Session commands where they fit | None added: Discord has no session commands, only ask mirrors (#203) |
| Codex | Same rules | Same, except work typed into Codex outside AW is not seen (no prompt hook), and turn digests have no `tests` (#203, #206) |
| Report | §8.3 sections | All shipped; *Time to review*, *Parking* and *Glances* came with S11. `--compare` covers every section except the hour table and per-project maps |
| Dead code | — | `ClientRegistry.notifier()` (the pre-#211 tab-then-banner router) removed in S11 |
