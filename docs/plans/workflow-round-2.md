# Workflow round 2: metrics fixes, removals, Done vs Waiting

Date: 2026-12-14. Status: proposed. Follows `triage-inbox.md` (#204–#214) and
`attention-metrics.md` (#201). Stories: §6 (also in `workflow-round-2-stories.json`, in the format
of `browser-workbench-stories.json`).

## 0. For the agent implementing a story

- One story is one worktree, one issue and one card, as CLAUDE.md says. Respect `blockedBy`.
- **Keep every existing metric** (`triage-inbox.md` §8.1 still holds). A removal story that
  stops a record from being written keeps the kind readable and its report section in place,
  showing `0` and the line *(feature removed YYYY-MM-DD, #n)* so a 30-day window that spans the
  removal still adds up. The golden v1 report test must keep passing. Change its fixture only
  where a story says so, and say why in the commit.
- New records follow the same privacy rules: ids, enums and durations only.
- Finish with the CLAUDE.md verification: typecheck, tests, `npm run app:install`, check
  `aw daemon status`, and tell James what to open and click.

## 1. What ~10 days of attention records showed (2026-12-04 → 12-14)

Aggregates only, from `aw metrics attention --since 7d` and `--since 30d`.

- The overhaul met 4 of its 6 targets. In the last 7 days:
  - first look median was 5 min;
  - unread backlog median was 1;
  - 3 sessions were visible in the Inbox (12 live);
  - ~1.5 notifications went out per active hour.
- Work hours (09:00–17:00 America/Denver) carry 80% of first looks, with a median of 2 min at
  9–10 that drifts to 15–20 min by 14–15. Long waits are almost all evenings and nights. James
  wants to be notified at all hours anyway: **work hours split the report, never the
  notifications.**
- 143 of 145 notifications went to push, 0 were tapped, and 1 first look in 30 days came from
  one. He is at the Mac when he works.
- **Done vs Waiting is wrong often enough to bother him.** 74 of 235 Done turns got a reply
  within 5 min, and 15 of 102 Waiting turns were closed with no reply. Neither figure is ground
  truth: today nothing records what he thought the turn was.
- 170 asks were "answered outside", yet 0 prompts were typed outside Agent Wrangler. Those asks
  are allow rules resolving themselves, not a person.
- Opens under 10 s rose to 42%. With the handoff card, open → read → *Mark reviewed* is a
  10-second review, not a glance.
- Unused in 30 days: the Missions page (0 visits; `aw mission*` used once, in one hour of
  cleanup), Analytics (2 visits), Archive (0), *Mute 1h* (0), *Park everything reviewed* (2, then
  0 in the last 7 days). Discord was already retired (commit 2f68503) and the up-next bar removed
  (commit 629b347): no story needed for either.
- Feature tracking covers only routes and `aw` subcommands, and can't tell James from an agent
  (`aw rename` at 82 is suspicious).

## 2. Decisions

- **E1 · Work hours are a report lens only.** `metrics.workHours` (default Mon–Fri 09:00–17:00
  America/Denver) splits report sections. It never changes what notifies, when, or where.
- **E2 · Done vs Waiting gets ground truth before it gets cleverer.** One tap says "this was
  really Waiting/Done". Those corrections are the labels every later change is measured
  against.
- **E3 · Three outcomes, not two.** A finished turn is one of:
  - *Needs you*: blocked on a decision or input it cannot proceed without. This is Waiting.
  - *Offer*: the work is done and it suggests a next step ("Want me to also…?"). This is Done,
    with the offer shown.
  - *Done*: reported and stopped.

  Offers are the main source of today's confusion: they read as questions but don't block
  anything.
- **E4 · Ask structurally where we can, guess only where we must.** Sessions Agent Wrangler runs
  (all of James's prompts in 30 days) are told to use the `AskUserQuestion` tool when blocked.
  A tool call is exact. The text heuristic stays as the fallback for everything else.
- **E5 · Removed means removed.** No hidden flags left behind, except where a story says
  "behind a flag first".
- **E6 · Notifications follow presence.** At the Mac, use the desktop (Dock badge, clickable
  notification). Away or idle, use push. Turning notifications off is still the only way to
  silence them.

## 3. Done vs Waiting: approach

1. **Measure.** The correction control (D1) records `status.corrected` with the classifier's
   features, never the text. The report gains an accuracy section: corrections per 100 finished
   turns, by direction and by rule.
2. **Separate offers.** The classifier returns `needs-input | offer | done`, plus the rule that
   decided. Offers count as Done for status and sorting, but the handoff card and row show the
   offer ("Suggests: …"). Waiting is reserved for real blocks: questions not phrased as offers,
   "which option", "I need your", failed turns, and so on.
3. **Ask with the tool.** Through the existing `conversationInstructions` append
   (`claudeSdkSession.ts`), Agent Wrangler-run Claude sessions get one short instruction: when
   blocked on the user's decision, ask with `AskUserQuestion`; when finished, report without
   ending on a question unless offering an optional next step. A pending `AskUserQuestion` is
   already an exact ask (a question card). Codex gets the equivalent through its own
   instructions where possible.
4. **Evaluate locally.** `aw classify eval` replays the classifier over James's own transcripts
   that have corrections, and prints precision and recall per class. It runs only on his Mac and
   prints only numbers. The repo carries a synthetic corpus for tests.
5. **Target.** Corrections ≤ 5 per 100 finished turns over 2 weeks, and "Done then reply within
   5 min" no longer read as misfiling (it is reported as *continued*).

## 4. Settings (new)

| Key | Default | Meaning |
|---|---|---|
| `metrics.workHours` | `{ "days": [1,2,3,4,5], "start": "09:00", "end": "17:00", "tz": "America/Denver" }` | Report lens only (E1) |
| `runner.askWithTool` | `true` | Add the `AskUserQuestion` instruction to sessions Agent Wrangler runs (E4) |
| `notify.presenceRouting` | `true` | E6. Off restores the fixed `notify.channels` order |
| `notify.presentNudgeMinutes` | `15` | While present at the Mac, unread finished work gets one desktop notice after this. `0` = off |
| `inbox.closeParkedAfterHours` | `0` (off) | Close sessions parked this long. The transcript is kept, so they can resume |

## 5. Metrics added (beyond the stories' own)

| Kind / section | Story |
|---|---|
| Work-hours / off-hours split on every report section; weekday table; notifications by hour | M1 |
| `feature.used {feature, actor: person \| agent, via}` for every registered UI action and `aw` command; *Unused in 30 days* section | M2 |
| `ask.answered.outside` split into `person` / `rule` | M3 |
| Glances split: quick opens followed by a review action within 10 s vs not; what happens after a review | M4 |
| `status.corrected {from, to, rule, features}`; *Done/Waiting accuracy* section (replaces nothing: *why done* stays and gains the new rules) | D1 |
| `status.changed.outcome: needs-input \| offer \| done`; `ask.via: tool \| text` | D2, D3 |
| `notify.sent.presence`; Dock badge updates | F1 |
| `session.closed {by: parked-timeout}` | F2 |

## 6. Stories

### M1 · Work-hours lens for the attention report
- effort: S · labels: feature, metrics · blockedBy: —

**Purpose.** Most long waits happen off hours, when they don't matter to James. Report work
and off hours separately, without touching notifications (E1).

**Scope.**
- Setting `metrics.workHours` (§4), editable in Preferences.
- `aw metrics attention` and `--json` gain a `workHours` / `offHours` split for: time to first
  look (wall clock and active), unread backlog, attention v2 backlog, decision latency, time to
  review, left sitting, and notifications.
- A weekday table (Mon–Sun: first looks, median, backlog).
- Notifications by hour of day.
- `--hours work|off|all` (default `all`, which prints both).
- The success targets in `triage-inbox.md` §8.4 are judged on work hours from now on. Update
  that section.

**Acceptance criteria.**
- [ ] Changing `metrics.workHours` changes no notification, delivery or count (test: the notify policy has no dependency on it).
- [ ] A synthetic stream with looks at 10:00, 18:00 and 02:00 Denver splits 1/2. Daylight-saving boundaries are handled (test a March and a November date).
- [ ] With `--hours all`, the v1 sections and the golden test are unchanged.

**Effort.** S.

### M2 · Feature-usage tracking for every UI action, with who did it
- effort: M · labels: feature, metrics · blockedBy: —

**Purpose.** Base removal decisions on a report, not on guesses. Today only routes and `aw`
subcommands are counted, and agents' `aw` calls count as James's.

**Scope.**
- A feature registry in `src/shared/features.ts` (id, label, surface).
- `feature.used {feature, actor, via}` from: every row-menu item, toolbar button, handoff
  action, composer control (dictation, attach, `@` mention, model and permission dropdowns),
  Pause / auto-pause firing, Take over, Resume here, Close, Open in tab, column picker,
  status/sections/project view switch, file viewer, side-by-side diff, child conversations,
  durable-agent memory approve/reject, leases, jobs (create/edit/run now), pairing, and every
  `aw` subcommand.
- `actor` is `agent` when the `aw` process runs with `AGENTWRANGLER_HOSTED=1` or inside a
  session's process tree, otherwise `person`.
- The report gains *Feature usage* (by actor) and *Unused in 30 days*: every registered feature
  with zero person uses in the window.
- The existing `route.*` and `cli.*` counts keep their names and meaning.

**Acceptance criteria.**
- [ ] A test enumerates the registry and fails when a UI action listed above has no `feature.used` emission.
- [ ] `aw rename` run from a hosted session records `actor: agent`; from James's terminal, `person`.
- [ ] *Unused in 30 days* lists a registered feature with no uses, and leaves out one used only by agents if `--actor person` (the default) is given.
- [ ] No feature id, label or field carries text, paths or names.

**Effort.** M: many small call sites. Uncertainty: low.

### M3 · Report correctness fixes
- effort: S · labels: bug, metrics · blockedBy: —

**Purpose.** Several figures mislead today. Fix them before using them for decisions.

**Scope.**
- **Answered "outside":** split into `person` (Claude Code's own dialog answered by someone) and
  `rule` (resolved with no human: an allow rule, or the parent's rules covering a subagent ask).
  Classify `rule` when the ask closes in under 1 s with no `UserPromptSubmit`/interaction
  evidence, or when the hook payload says it was auto-allowed. Document the rule.
- **Per-day figures** (*All caught up a day* and any other `…/day`): divide by days with records
  for that feature, not by the window length.
- **"via other" opens** (13 in 7 days, median 25 min): find what causes them (a reload, a
  reconnect, a pushed route, a phone resume) and give each its own `via`. Keep `other` only for
  the truly unknown.
- **Unknown project:** confirm it no longer occurs, and add a test.

**Acceptance criteria.**
- [ ] The *Decision latency* and *Where actions happen* sections show `outside (person)` and `outside (rule)` separately, and their sum equals the old `outside`.
- [ ] A 30-day window with 7 days of Inbox records reports per-day rates over 7.
- [ ] A replayed stream with each newly named cause produces its own `via`, and `other` drops to unexplained cases.
- [ ] The golden v1 fixture is updated only for the per-day denominator, noted in the commit.

**Effort.** S.

### M4 · Glances vs fast reviews, and what follows a review
- effort: S · labels: feature, metrics · blockedBy: —

**Purpose.** 42% "quick opens" mostly look like 10-second reviews. Measure them as that, and
see where James goes after reviewing, now that *Mark reviewed* stays put and *Next* is a
separate button (commit 629b347).

**Scope.**
- Split quick opens into *quick review* (a review, reply or close within 10 s of opening) and
  *glance* (nothing).
- `review.after {next: next-button | row | route | stay | other, withinMs}` for the first
  navigation after a review.
- Report sections for both. The v1 *Glances* line stays.

**Acceptance criteria.**
- [ ] The sum of quick reviews and glances equals v1 quick opens.
- [ ] The report shows the share of reviews followed by *Next*, by a row click, or by staying.

**Effort.** S.

### R1 · Remove the Missions page and `aw mission*`
- effort: M · labels: tech-debt, removal · blockedBy: M2

**Purpose.** 0 visits in 30 days. The CLI was used once, to clean up. James decided to remove
it. Note: mission cancel/remove/read-state landed in the last week (commits 8c0b635, ebf4928, 9433cae). Confirm with
`aw metrics attention` (M2's *Unused*) that nothing else now uses missions, then remove.

**Scope.**
- Remove the `#/missions` route and its nav entry, `dashboard/missions.ts`, the mission read
  state and mission attention count (`missionAttention` in `attentionTotal` goes to 0 and the
  parameter is removed), the `aw mission`, `aw missions`, `aw mission cancel|finish|remove`
  commands, and their README sections.
- Finished mission records on disk are left alone. Document how to delete them by hand.
- The orchestration engine itself is R3.

**Acceptance criteria.**
- [ ] `#/missions` redirects to the home route. No nav item, no CLI command, no README mention remains.
- [ ] `aw status` and the tab count are unchanged for a fleet with no missions.
- [ ] Attention records that referenced missions still parse, and the report notes the removal (§0).
- [ ] Typecheck and tests green with mission tests removed, not skipped.

**Effort.** M.

### R2 · Remove the Analytics page
- effort: S · labels: tech-debt, removal · blockedBy: —

**Purpose.** 2 visits in 30 days. `aw metrics attention` is the place for numbers.

**Scope.** Remove `#/analytics`, `dashboard/analytics.ts`, the nav entry and the conversation
pane's analytics detail. Keep the per-turn telemetry and its indexes, which the session Usage
column and the attention report read. If an analytics-only index (`routingEvidenceIndex`, the
analytics view model) has no other reader, it moves to R3's audit rather than being deleted here.

**Acceptance criteria.**
- [ ] `#/analytics` redirects home, and no nav item remains.
- [ ] The Usage column and conversation header usage are unchanged.
- [ ] `orchestration/telemetry/*.jsonl` keeps being written exactly as before.

**Effort.** S.

### R3 · Audit, then remove, the orchestration engine
- effort: L · labels: tech-debt, removal · blockedBy: R1, R2

**Purpose.** With Missions and Analytics gone, see what of `src/orchestration` (planner,
router, tiers, local models, policies, mission grants, verification, worktree manager) still
has a person-facing use, and remove the rest.

**Scope.**
1. **Audit first:** write `docs/plans/orchestration-removal.md`, listing every import of
   `src/orchestration` from outside it, what each gives a person today (for example, does the
   runner's model choice or delegation suggestion depend on the router; do Jobs or durable
   agents?), and a keep/remove call for each. Post it on the issue and **set the card Blocked
   for James's sign-off.**
2. After sign-off, remove what was agreed: code, Preferences tabs (`orch*`), settings (cleaned
   from `settings.json` at startup, like #147 did), tests and README sections.

**Acceptance criteria.**
- [ ] The audit doc exists and James approved it on the issue before any deletion commit.
- [ ] Per-turn telemetry, the Usage column, attention metrics, Jobs and durable agents work exactly as before.
- [ ] No `src/orchestration` import remains outside what the audit kept. Typecheck and tests green.
- [ ] Removed settings are cleaned from an existing `settings.json` without error.

**Effort.** L. Uncertainty: high until the audit. Orchestration types are imported by
telemetry, approvals, the session store and the conversation pane.

### R4 · Remove Archive
- effort: S · labels: tech-debt, removal · blockedBy: —

**Purpose.** 0 archives in 30 days. Close and parking cover "off my table".

**Scope.**
- Remove *Archive*/*Unarchive* from the row menu and `aw`, the Archived section, the
  `archived` decoration, and the ×-archives fallback. Where × can't close (no pid), it parks
  instead.
- Migration at startup: sessions archived today are unarchived and parked. They don't
  reappear as unread.
- `session.lifecycle` `archived`/`unarchived` stay readable. The report section keeps its row at
  0 with the removal note.

**Acceptance criteria.**
- [ ] No Archive item or section anywhere (desktop, phone, `aw`).
- [ ] A previously archived session shows up parked after upgrade, not in *Your turn*.
- [ ] × on a live session with no known pid parks it.

**Effort.** S.

### R5 · Remove *Mute 1h* and the bell
- effort: S · labels: tech-debt, removal · blockedBy: —

**Purpose.** 0 uses. Turning notifications off in Preferences is the way to silence them.

**Scope.** Remove the toolbar bell, the push notice's *Mute 1h* action, the mute state and its
access action (#211). `notify.muted` and `notify.suppressed {muted}` stay readable, with
report rows at 0 and the removal note.

**Acceptance criteria.**
- [ ] No mute control on desktop, phone or push notices. A stored mute from before the upgrade is ignored and cleared.
- [ ] Push notices still show their open action.

**Effort.** S.

### R6 · Remove *Park everything reviewed*
- effort: S · labels: tech-debt, removal · blockedBy: —

**Purpose.** 2 uses in 30 days, 0 in the last 7. Auto-park does the job.

**Scope.** Remove the footer ⋯ menu item, the access action and `readStateService`'s sweep
(#210). Keep manual *Park* and auto-park. `session.parked {by: sweep}` stays readable.

**Acceptance criteria.**
- [ ] No sweep item or action remains. Manual Park (row menu, P) and auto-park still work.

**Effort.** S.

### D1 · Correct Done vs Waiting in one tap, and measure accuracy
- effort: M · labels: feature, metrics · blockedBy: —

**Purpose.** E2: get ground truth for every later change.

**Scope.**
- On the handoff card and the row menu: *Was this really waiting on you?* / *Actually done*
  (wording to taste). One tap flips the status and the Inbox group.
- The flip lasts until the next turn.
- Record `status.corrected {from, to, rule, features}`. `features` is a fixed set of booleans
  and buckets computed by the classifier, never text, for example: `endsWithQuestion`,
  `questionInLastParagraph`, `offerPhrase`, `askPhrase`, `requestLine`, `codeBlockAtEnd`,
  `lengthBucket`, `outcome`.
- Report: a *Done/Waiting accuracy* section, with corrections per 100 finished turns by
  direction and by rule, and work-hours split once M1 lands.
- Replace the "probably misfiled" line's label with *continued within 5 min* (same number,
  honest name).

**Acceptance criteria.**
- [ ] One tap on a desktop or phone flips the status everywhere within one snapshot, and the next turn re-classifies.
- [ ] Each correction writes one record whose fields are in the documented feature list only (test enumerates them).
- [ ] The accuracy section shows rates by rule. The v1 heuristic line keeps its number.

**Effort.** M.

### D2 · Three outcomes: needs input, offer, done
- effort: M · labels: feature · blockedBy: D1

**Purpose.** E3: stop optional next steps ("Want me to also…?") from reading as blocks, and
show them for what they are.

**Scope.**
- `finishedTurn` returns `outcome: needs-input | offer | done`, plus `reason`.
- Offer patterns are matched only when the reply also reports completed work, e.g. "want me to
  (also)", "would you like me to", "if you'd like, I can", "I can also", "happy to … if",
  "next, I could". They move out of `ASK_PHRASES`.
- Session status: `needs-input` → `waiting`; `offer` and `done` → `done`.
- The turn digest gains `offer` (the sentence). The handoff card's *What it needs from you*
  shows *Nothing blocking. Suggests: …*, and the row shows a small *offer* chip.
- Grow the synthetic corpus in `test/` to at least 60 cases, covering each class and the
  confusing ones. Every case from a correction James shares is re-written synthetically,
  never pasted.
- `status.changed` gains `outcome`.

**Acceptance criteria.**
- [ ] The corpus passes, including: "All tests pass. Want me to also update the README?" → offer; "Which of the two schemas should I use?" → needs-input; "Done — merged to main." → done; a failed turn → needs-input.
- [ ] On James's local data, `aw classify eval` (D4) shows fewer corrections for the offer rule than before. Record the before/after numbers on the issue (numbers only).
- [ ] Offers don't trigger a waiting-kind notification.

**Effort.** M.

### D3 · Ask with the tool in sessions Agent Wrangler runs
- effort: M · labels: feature · blockedBy: D1

**Purpose.** E4: make "it's waiting on you" exact instead of inferred, for the sessions where we
can.

**Scope.**
- When `runner.askWithTool` is on, append a short instruction through `conversationInstructions`
  for Claude sessions Agent Wrangler runs, kept under ~60 words and reviewed on the issue. It
  says: use `AskUserQuestion` when blocked on the user's decision; when finished, report and
  stop, ending on a question only for an optional offer. Merge it with durable agents'
  instructions; don't replace them.
- Codex: the equivalent through its instructions if its app server supports a structured ask;
  otherwise document that Codex stays heuristic.
- A pending `AskUserQuestion` already shows as a question card. Confirm it counts as Waiting
  with `ask.via: tool`, and that a text-inferred Waiting is `ask.via: text`.
- Also honour Claude Code's `Notification` hook types that mean input is needed (the
  `agent_needs_input` family in `hookEvents.ts`) as exact Waiting for sessions run elsewhere.
- Report: the share of Waiting turns by `ask.via`, and the correction rate for each.

**Acceptance criteria.**
- [ ] A new Agent Wrangler session's launch options include the instruction when the setting is on, and not when it is off. Durable-agent instructions are still present.
- [ ] A simulated `AskUserQuestion` turn is Waiting with `ask.via: tool` and never re-filed by the text heuristic.
- [ ] After a week, the report shows tool vs text shares. Post the numbers on the issue.

**Effort.** M. Uncertainty: moderate. How consistently models follow the instruction is
measured, not assumed.

### D4 · Local classifier evaluation: `aw classify eval`
- effort: S · labels: feature, metrics · blockedBy: D1

**Purpose.** Tune against James's real turns without any of them leaving his Mac or entering
the repo.

**Scope.**
- `aw classify eval [--since 30d]`: for every finished turn with a `status.corrected` record,
  re-read its final reply from the local transcript, run the current classifier, and print a
  confusion matrix and precision/recall per class, plus per-rule error counts.
- Numbers only. No text is printed or written.
- Refuses in an agent's shell, like `aw web url`, so an agent can't pipe transcripts somewhere.

**Acceptance criteria.**
- [ ] Output contains numbers and rule names only (a test scans for anything else).
- [ ] It refuses when `AGENTWRANGLER_HOSTED=1`.
- [ ] It runs on a synthetic transcript fixture in tests.

**Effort.** S.

### F1 · Notifications follow presence: desktop at the Mac, push when away
- effort: M · labels: feature · blockedBy: —

**Purpose.** E6: 143 of 145 notifications went to a phone that was never picked up while James
sat at the Mac. Work hours don't silence anything (E1).

**Scope.**
- With `notify.presenceRouting` on: when `presence` is `active` (a visible workbench tab, or
  Mac HID idle < 2 min), deliver to the desktop; when idle, away or asleep, deliver push.
- Desktop delivery:
  - a Notifications API notice from the workbench tab or installed app window that **opens the
    conversation** when clicked;
  - the Badging API (`navigator.setAppBadge`) on the installed app's Dock icon, kept in step
    with the attention count;
  - the daemon's Mac banner only when no tab can show one.
- `notify.presentNudgeMinutes`: while present, unread finished work gets one desktop notice
  after N minutes (default 15). Asks remain immediate.
- `notify.sent` gains `presence`.

**Acceptance criteria.**
- [ ] Present at the Mac: an ask produces a desktop notice and no push. Away: push and no desktop notice.
- [ ] Clicking the desktop notice opens that conversation in the tab or app window (`pane.opened via: notification`).
- [ ] The Dock badge equals the tab count, and clears at zero.
- [ ] No setting or time of day suppresses notifications except the existing on/off switches.

**Effort.** M. Uncertainty: the Badging API needs the installed app window (#162). Document the
behaviour in a plain tab.

### F2 · Optionally close sessions that stay parked
- effort: S · labels: feature · blockedBy: —

**Purpose.** Sessions live a median of ~24 h, and parked ones keep their processes. Offer a
tidy-up, off by default.

**Scope.**
- `inbox.closeParkedAfterHours` (default 0 = off). When set, a session parked that long, idle,
  and not owned by a scheduled job that will wake it, is closed the way × closes it.
- Record `session.closed {by: parked-timeout}`.

**Acceptance criteria.**
- [ ] Off by default. With 24, a session parked 25 h closes and resumes normally afterwards.
- [ ] A session a scheduled job targets is never auto-closed.

**Effort.** S.

## 7. Out of scope

- Notification quiet hours of any kind (E1).
- A model-based classifier. Revisit only if D2 and D3 miss the 5-per-100 target.
- Discord and the up-next bar (already removed).
