# Project workspaces: contracts (#238, epic #237)

A **project** is derived from a folder. A **durable agent** (#179) is who you talk to. A **work
item** is what an agent was asked to get done. A **worker** is one attempt at it, usually a child
conversation (#198). This document is the contract the other tickets build on. The code is pure
TypeScript in `src/shared/`, so the browser imports the DTOs without any daemon module. Nothing
here depends on `src/orchestration`, which #199 removes.

| File | Holds | Built on by |
|---|---|---|
| `projects.ts` | project identity, default agent | #240, #242 |
| `workItems.ts` | records, ids, stored-record parser, pruning | #242, #249 |
| `workEvents.ts` | events, actors, `applyWorkEvent` | #243, #252 |
| `dispatch.ts` | telling an agent about its work | #247 |
| `projectViews.ts` | wire DTOs and counts | #240, #245, #246, #248 |
| `sync.ts` | epoch and revision envelope, types only | #241, #244, #246 |
| `stableId.ts` | deterministic ids | all |

The records, their store (`core/workStore.ts`), the spawn path and `aw work` are built (#242).
So is lifecycle capture (#243, section 5a). A worker's turns are read off its row only where it has
no live session here (one taken over in a terminal).

## 1. Invariants

| # | Invariant |
|---|---|
| 1 | The daemon alone writes work records and dispatches. Browsers and `aw` ask. |
| 2 | An actor is derived by the daemon from where a request came from, never from the request body. |
| 3 | A work item has one owning durable agent and one project, both fixed at creation. They are independent: a Global agent may own work in any repository. |
| 4 | A worker's identity is `workerId`. Session ids, child slugs and branches are attributes of it. |
| 5 | Intent is persisted before any side effect: the worker before its worktree, the dispatch before `send`. |
| 6 | No axis moves because another did, except as section 4 lists. |
| 7 | A worker's own report is never verification. |
| 8 | Missing information is shown as unknown. It is never read as success or failure. |
| 9 | Unmerged or dirty work is removed only by an explicit `discarded` from the owner or the user. |
| 10 | Distinct agents stay distinct, including several on one folder. |

## 2. Project identity

The key is the **main repository's real path**, hashed: `p-<16 hex>`. `global` and `unknown` are
literal ids.

| Existing helper | What it returns | Use for the key |
|---|---|---|
| `checkout.checkoutFor(dir).repoRoot` | main repository root, also from a linked worktree (not realpathed) | **Yes**: realpath the result |
| `checkout.projectNameFor` | basename of that root | No: two clones collide. Still the table's label |
| `checkout.checkoutRootFor` | the linked worktree's root when in one | No |
| `childWorktree.repoRootOf` | `git rev-parse --show-toplevel`: the worktree's root | No. `ChildOrigin.repo` comes from it, so **it can be a worktree**: run it through `checkoutFor` first (`ProjectFacts.recorded`) |

| Case | Project |
|---|---|
| Subfolder or linked worktree of a repository | the repository |
| Folder outside git | that folder. Each subfolder is its own |
| Repository at the home folder | ignored; the folder itself |
| Global agent, or the global scratch folder | `global` |
| No cwd | `unknown` |
| `git init` later | same id (the path alone is hashed) |
| Repository moved or renamed | a **new** project. Old work keeps its old id and path and lists under the old label; agents need their folder edited. No automatic re-link |
| Submodule | its own root |

A work item's `projectId` is recorded and never re-derived.

**Default agent.** The user's stored choice while that agent is unarchived and in the project;
otherwise the only unarchived agent of the project; otherwise none, and the UI asks and stores the
answer. Never by recency or name. Several agents on one `scope.dir` are all listed.

**Routes** (#240 implements): `#/p/<projectId>` and `#/p/<projectId>/a/<agentId>`. Neither holds a
session id, so both survive resume and compaction. `#/c/<key>` and the other routes stay.

## 3. The axes

| Axis | Lives on | Values | Who moves it |
|---|---|---|---|
| Conversation availability | agent, derived, not stored | `empty` `ready` `busy` `needs-you` `missing` | the current conversation's status only |
| Work state | item | `planned` `active` `completed` `failed` `cancelled` | owner, user |
| Worker execution | worker | `launching` `running` `idle` `blocked` `rate-limited` `reported` `failed` `stopped` | daemon; `report` by the worker |
| Certainty | worker | `exact` `estimated` `unknown` | daemon |
| Verification | item | `unverified` `verified` `rejected` | owner, user |
| Integration | worker; item derives | `none` `pending` `merged` `discarded` | daemon (`none` `pending` `merged`, from git); owner, user (`discarded`) |
| Closeout | item | `open`, `closed` as `accepted` or `abandoned` | owner, user |
| Human decision | item | `open` `answered` `withdrawn` | daemon (mirrored prompts); owner raises, user answers `review` and `merge` |

## 4. Transitions

**Work state**

| From | Event | To | Condition |
|---|---|---|---|
| `planned` | `worker-added` | `active` | |
| `planned`, `active` | `work-state completed` | `completed` | no busy worker |
| `planned`, `active` | `work-state failed` / `cancelled` | same name | |
| `completed`, `failed`, `cancelled` | `work-state active` | `active` | not closed |

Busy means `launching`, `running`, `blocked` or `rate-limited`. A terminal item takes no new worker.

**Worker execution**

| Signal | Allowed from | To |
|---|---|---|
| `worker-added` | (new) | `launching` |
| `turn-started` | any | `running` |
| `turn-ended`, `backgroundTasks` 0 | `launching` `running` `idle` `blocked` `rate-limited` | `idle`; `reported` if it reported during the turn |
| `turn-ended`, `backgroundTasks` above 0 | same | `running` |
| `ask-raised` | those, and `reported` | `blocked` |
| `ask-resolved` | `blocked` with no other open ask | `running` |
| `rate-limited` | `launching` `running` `idle` `blocked` | `rate-limited` |
| `report` | busy | unchanged; `reportedAt` is set and takes effect when the turn ends |
| `report` | not busy | `reported` |
| `failed` | any but `reported` | `failed` |
| `stopped` | any but `reported`, `failed` | `stopped` |

- `idle` is a finished turn, not a finished assignment.
- A report never ends busyness. `failed`, `stopped`, or a new turn (other than one that simply
  carries on a running or blocked worker) clears `reportedAt`.
- `stopped` means someone stopped it. An idle-stopped or parked host, a daemon restart and a lost
  link are **not** `stopped` or `failed`: emit nothing, or `certainty unknown`.

**Other side effects** (the whole list)

| Event | Also does |
|---|---|
| `turn-started` | verification back to `unverified`; a `merged` worker back to `pending` |
| `worker-added` | work `active`; verification `unverified` |
| `criteria` (owner, user; not when closed) | verification `unverified`; older checks stop counting |
| `failed`, `stopped` | withdraws that worker's open prompts |
| `close` | withdraws open decisions |

**Verification.** `verified` needs: no busy worker; at least one `passed` check newer than the last
turn start whose source is not `worker-report`; no `failed` one. Evidence source comes from the
actor (`user`, `agent-review`, `daemon-observed`, `worker-report`), so a worker cannot write a
check that counts.

**Integration.** `git merge-base --is-ancestor` is also true of a branch with no commits. The daemon
reports `merged` only when the branch has moved past `baseCommit` and is in the default branch;
a branch still at `baseCommit` with a clean tree is `none`.

Git cannot say when the branch was removed by hand, or when the base is unknown; the worker stays
`pending`. The owner or the user then names a commit (`work.update` `merged`): the daemon records
`merged` only if that commit is in the default branch, is newer than `baseCommit` when known, and
contains the branch if it still exists, and keeps the claim as a note. With the branch gone this
rests on the caller having named the right commit.

A turn is taken to have started when a message is sent through `aw child`, and when a session shows
activity newer than the record's last signal; a session waiting on a prompt is busy.

**Closeout** needs a terminal work state, no busy worker and no `pending` integration. `accepted`
also needs `completed` and no open decision. It does not need `verified`: the record shows what
verification it had, and there is no mandatory ceremony.

## 5. Events

| Property | Rule |
|---|---|
| Id | `workEventId(workId, type, subject, sourceKey)`. `sourceKey` is unique at the source: prompt id, turn or message id, command client id, commit. Never a session id |
| Duplicate | id in `appliedEventIds` (last 500): `duplicate`, no change |
| Order | each worker axis keeps the source time of its newest signal; older is `stale`. Equal times apply in arrival order, and the table above decides |
| Late facts | a late report is kept as evidence without moving execution; `ask-resolved` before `ask-raised` records the resolution, so the raise opens nothing |
| Commands | may carry `expectedVersion`; a mismatch is `stale` |
| Result | `applied`, `duplicate`, `stale` or `refused` with a reason. Only `applied` changes the item and `version` |

**Restart.** Turn-end callbacks are lost when the daemon restarts, for both providers. #243 keeps
`Worker.watermark` (last message or turn id read) and, at start, reads each open worker's
transcript or rollout from there, emitting events with the same source keys, so overlap is
harmless. A worker nothing can see gets `certainty unknown`.

### 5a. Capture and the journal (#243)

`app/workCapture.ts` listens to each worker's live `SessionHandle`; `app/workLogs.ts` reads its
transcript or rollout on attach and at start. Codex turn ids are the source key both live and
from the rollout. Claude's live `result` names no transcript line, so there the event's source
time is what keeps a replay from applying twice.

| A session says | Recorded |
|---|---|
| running | `turn-started` |
| turn end, or idle | `turn-ended`, `failed` or `rate-limited`; an interrupt is `turn-ended`. A Claude `error_during_execution` is an interrupt only with an `aborted` terminal reason or when the daemon interrupted it, else `failed` |
| idle with background tasks | nothing until they stop |
| permission, question, plan | `ask-raised`, then `ask-resolved` |
| link unreachable, or gone mid-turn | `certainty unknown`, never `failed` |
| error mid-turn, not while being ended | `failed` |
| after a restart: the file's last turn is open but the session is idle, or only an older idle or ended row is left | `certainty unknown`, not `idle` |

The CLI's own commands (`/model`, `!ls`) in a Claude transcript are not turns.

The worker's completion report is `aw work report "<text>"` from its own conversation
(`work.report`, asked as `worker:<workerId>`). A Codex sandbox cannot connect to the control
socket, so a Codex child is told to say its result in its final reply instead, and nothing
depends on the command: a turn that ends without a report reaches the journal as below.

**Journal** (`core/workJournal.ts`, `work-events.json` in the data folder; on the app as
`workJournal`). Written from applied events, before the record is saved; listeners are told after
it is. `pending()` is what needs the owning agent: `report`, `turn-ended`, `failed`, `ask`,
`rate-limit`, until `ack(ids)` or a later event supersedes it.

- `turn-ended` is a turn that ended with no report. Its `summary` is the first 600 characters of
  the final reply (untrusted, absent if none was seen). It claims nothing: execution is `idle` and
  no verification or evidence is added. The next turn supersedes it.
- A report made mid-turn is entered at once, while the worker is still busy, and again when the
  turn ends and it becomes `reported`.
- `stopped`, `lost` and `recovered` are context (`list()`), one per worker.

Cap 500 entries; waiting ones go last and are counted in `dropped`. A journal file that cannot be
read in full is renamed to `work-events.json.corrupt-<time>` and logged, never overwritten.

**Spawn** (#242). `spawnKey` is minted by the caller (`aw`) per request and reused on retry;
`workerId = workerId(workId, spawnKey)`.

1. Choose slug, branch, path and base commit (split `createChildWorktree` into plan and create).
2. Apply and persist `worker-added` with all of them.
3. `git worktree add`, launch with `workItemId` and `workerId` in the origin, send the prompt.
4. `session-linked` once the session id is known.

| At restart, a `launching` worker has | Action |
|---|---|
| a session | `session-linked`, carry on |
| a worktree, no session | orphan: show it, `failed`; never delete it, the owner discards or retries |
| neither | `failed`, integration `none` |

A `child/*` worktree that no record names (from before this) stays as it is and is listed as
unfiled. A second spawn with a known `spawnKey` returns the first worker.

**Every new spawn is filed.** With no `--work`, the daemon creates an `implicit` item keyed by the
spawn key, so idempotency and history do not depend on the agent opting in. `aw child done`
completes and closes an implicit item (one whose work was discarded is `cancelled`, one whose
worker failed is `failed`, both closed as `abandoned`). History after `done` is the worker record (branch, session
id, reports, evidence), not the worktree, so `list` must read records and stop hiding children
whose worktree is gone. A child id can be reused after `done`: look children up by `childId` only
among open items.

## 6. Authorization

| Actor | How the daemon knows | May |
|---|---|---|
| user | the owner principal (browser; `aw` outside an agent conversation) | work state, verification, discard, evidence, answer `review` and `merge`, close |
| owning agent | the calling conversation is held by `ownerAgentId` (`holderOf`) | the same except answering decisions; raise `review` and `merge` |
| worker | the calling conversation's child origin names the `workerId` | `report` and evidence about itself |
| daemon | its own observations | launch, session, execution, certainty, prompts, `none`/`pending`/`merged` |
| another agent | | nothing; refused and audited |

`applyWorkEvent` enforces this; it is not a substitute for `authorize`. #242 adds `work.read`
(read) and `work.write` (mutate) to `core/access.ts`, with a `work` resource whose `agentId` is the
owner, scoped as the child actions are; #243 adds `work.report` for a child's own conversation,
which today has no principal of its own. Prompts are still answered only through
`src/app/approvals.ts`; a decision record mirrors the prompt and grants nothing. #249 enforces
policy at admission of `worker-added`.

## 7. Telling the agent (#247)

`send` answering `applied` means handed over, not received. Claude drops a repeated message UUID
in its session host only; Codex takes `clientUserMessageId` and drops nothing; `gone` says nothing
about arrival.

| From | Signal | To |
|---|---|---|
| `pending` | `send-started` (persisted first) | `sending` |
| `sending` | `send-applied` / `send-refused` / `send-ambiguous` | `accepted` / `pending` / `unknown` |
| `accepted` | `send-ambiguous` | `unknown` |
| `pending` `sending` `accepted` `unknown` | `seen-in-transcript` | `received` |
| `received` | `turn-ended` | `consumed` |
| `sending` `accepted` `unknown` | `proven-absent` | `pending` |
| `pending` `unknown` | `drop` | `dropped` |

After a restart every `sending` is `send-ambiguous`; `sending`, `accepted` and `unknown` are then
looked up by `messageId` in the target's transcript. `proven-absent` needs both absence there and
no live process that could still hold it. Without that proof it stays `unknown`, is shown, and is
never resent automatically.

| The agent | Pending dispatches | Already sent, unconfirmed |
|---|---|---|
| starts a fresh conversation, or changes harness or folder | wait, then go to the new current conversation | reconciled against the old `target`; never resent to the new one |
| has no conversation | held. An event never starts one | |
| is archived | held, visible; sent after unarchiving. Workers are not stopped | reconciled as usual |
| is deleted | dropped. Work items stay, listed as unowned; only the user can act | reconciled, then dropped |

Events are never lost by holding: the items and their decisions stay visible to the user.

### 7a. The dispatcher (#247)

`app/agentWake.ts` reads the journal (§5a) and sends one batched message to the agent's current
conversation. Nothing polls: it moves on journal, session, row and agent changes, and one timer for
the next moment a wait ends. Dispatches, opt-outs and counts are in `agent-dispatches.json`
(`core/dispatchStore.ts`). One that cannot be read is copied aside and replaced by a state saying so:
everything then waiting is marked unconfirmed, on disk, before anything else happens, and every
agent that existed is held until its follow-up is turned on again, since opt-outs and caps went with
the file. If it cannot be replaced, nothing is sent. On its first run the dispatcher records the
time: what was already waiting never wakes anyone, and only goes along with later news.

| What | Rule |
|---|---|
| Wakes | `report`, `turn-ended`, `failed`, `ask` (after 60 s unanswered). `rate-limit` only goes along |
| Waits for | a mid-turn report's turn end (10 min at most); the agent's turn, open prompts, queued messages; 15 s after its turn ends; a paused or rate-limited session |
| Batch | 10 s quiet, 60 s at most; 10 events; 400 characters of each worker's text; 8,000 in all |
| Bounds | 2 min between follow-ups; 6 an hour and 20 a day per agent; 30 an hour in all; 8 in a row with nothing from the user; 3 refused sends or failed resumes; news over 7 days old wakes nobody |
| Admission | every wake, live or resumed, passes what a scheduled job passes (`admissionRefusal`): fleet paused, plan usage, and the agent's own `usageLimitPercent` (#249). Held and shown, sent later |
| Receipt | Claude: the transcript `uuid`, or a `queued_command` attachment naming it (`source_uuid`). Codex: rollout `item_completed` `client_id`, or still in `thread/queue/list`. Acknowledged in the journal only then |
| Resent | only when refused, or (Claude) absent from the transcript with no process that could hold it. Codex is never proven absent. Otherwise the user chooses *Send again* or *Dismiss* |
| Resume | headless (`app/headlessResume.ts`): only a Claude conversation Agent Wrangler ran and nothing else holds; never one the user closed; no dialog, nothing shown, no takeover. A Codex thread with no runner here is never resumed: nothing says whether an idle one is open in VS Code |
| Mode | the registry follows the session's permission mode. An unattended resume uses the last one known, made stricter by a later prompt in the transcript; `plan` when none is known (records from before this) |
| Opt-out | per agent, *Follow-up* in the conversation header, which also says why updates are waiting |

Worker text is quoted between random fences, stripped of control characters and `@` mentions, and
described as unverified claims. The follow-up turn runs with the conversation's own permission
mode: the framing is not a sandbox.

## 8. Freshness (#241)

`SyncStamp {epoch, revision}`: a random epoch per daemon process, and a revision that rises with each
change to a projection (`src/core/web/syncBook.ts`, shared by LAN and relay; the same state keeps its
revision, so a reconnect is comparable). `version` on a work item is a separate, persisted thing: it
guards commands, not rendering.

| Wire | Carries |
|---|---|
| `hello` | the `epoch` |
| table envelope | `rev`, the `sessions` revision (rows, projects and pending approvals); `seq`, this connection's table message number |
| conversation envelope | `rev`, a number per connection (not a revision) |
| `freshnessProbe {cid, quiet?}` → `freshness` | `epoch`, `rev` last sent, `pending`, `convRev`, `observedAt` |

The receipt with nothing pending, when the client holds `rev`, is the `unchanged` reply of
`src/shared/sync.ts`; the `snapshot` reply is the ordinary table envelope. The client sends no
`SyncHave` yet: it compares for itself. `observedAt` is the daemon's clock and is never subtracted
from the client's; ages are on the client's.

The client (`src/webview/common/freshness.ts`) shows `loading`, `validating`, `live` or `offline`
with the last confirmed age. A scope is `live` only after a snapshot or `init` on a new socket, or,
on a surviving one, a receipt for a probe sent after the doubt (return, hidden pane, offline,
stopped timers) and data at least that new. A table older than the applied revision is dropped.
While not confirmed, approvals and destructive actions are refused in the page
(`src/shared/freshness.ts`); the daemon revalidates all of them regardless.

Sync on foreground (#244):

| Rule | Detail |
|---|---|
| When the page asks | Return (`visibilitychange`, `pageshow`, `focus`, `resume`, `online`), cold connect, a pane coming on screen; a focus or `online` on a page that never left, only after 5 s of silence. One probe out at a time |
| Held table | A probe sends it ahead of the receipt, unless the tab or pane is out of sight |
| Unanswered | Return probe: 1.5 s LAN, 2 s relay; others 8 s. The page drops the socket and opens another, unless frames are still arriving or it is still uploading. Each drop without an answer doubles the deadline (max 30 s) |
| Before the first scan | The table says `scanning` and never counts as current |
| Conversation that is gone | After 10 s (and the scan) the daemon sends `missing`; the badge says "Conversation gone" and its actions stay refused |

The relay loader's own 5 s probe (#189) is unchanged; the page's usually fires first. New
projections add a scope and stamp it the same way.

Priority and incremental table updates (#246, `src/shared/snapshotDelta.ts`):

| Rule | Detail |
|---|---|
| First table | A whole `snapshot`: on a new connection, a pane's `ready`, or a `{type: 'resync'}` |
| Later tables | `snapshotDelta`: changed sections, and field changes of rows, agents, jobs, workspaces and projects by id. It is against what *that connection* was last sent. The daemon keeps no history and replays nothing |
| Gap | `seq` jumps: the page marks the table not current, asks `resync`, and gets a whole table. A repeated `seq` is ignored. A new socket or a daemon restart starts from a whole table |
| Priority first | When the rest is 8 KB of JSON or more: a `partial: true` message first (rows not ended, approvals, projects, hooks, Inbox; lane `interactive`), then the rest (lane `bulk`) |
| Scope `priority` | Carries the table's revision. It is current after the first message. `sessions` is current only after the rest |
| What needs it | The project view, and allow, deny, always, close, dismiss, pause, unpause, answer and pause-all. Resume, mission and agent deletion need `sessions` |
| Who sees a partial table | The project, sessions and Inbox views. Other views on a first load wait for the whole table |

The webshim rebuilds whole tables, so the panes still read ordinary `snapshot` messages.

## 9. Storage and migration

| Data | Where | Bound |
|---|---|---|
| Work items | `state.json`, `agentWrangler.workItems`, read fresh before each write, as `DurableAgentStore` does | open items never dropped; 200 closed (`pruneWorkItems`) |
| Default agents | `agentWrangler.projectAgents` | one per project |
| Event journal | `work-events.json` (#243, section 5a) | 500 entries, waiting ones dropped last and counted |
| Dispatches | #247 chooses a file beside `state.json` | must keep anything not `consumed` or `dropped` |

- No migration step. Missing keys are empty. Durable agent and registry records are unchanged.
- Older children have no `workItemId`: they work as in #198, counted as unfiled.
- Parsers drop an unidentifiable record and read a bad part as the less certain value.
- **Trap for #249:** `editAgent` and `parseStoredAgents` rebuild an agent field by field, and
  `parseChildOrigin` does the same. A new field is silently dropped unless added to each. Store
  policy under its own key, keyed by agent id, or add it to both and test the round trip.

## 10. Wire

`ProjectView` and `WorkItemView` (`projectViews.ts`). Counts are the daemon's; `needsYou` counts
the same prompts the Inbox shows, so the two are never added.

```json
{
  "id": "p-4c1f0a9b2d3e5f61",
  "kind": "repo",
  "label": "proj",
  "agents": [{ "id": "agent-a", "name": "Lead", "role": "Ships the app", "provider": "claude", "availability": "ready", "currentKey": "claude:1111" }],
  "defaultAgentId": "agent-a",
  "counts": { "activeWork": 1, "runningWorkers": 1, "unknownWorkers": 0, "needsYou": 0 }
}
```

```json
{
  "id": "w-9a0b1c2d3e4f5061",
  "projectId": "p-4c1f0a9b2d3e5f61",
  "ownerAgentId": "agent-a",
  "title": "Fix the login test",
  "objective": "Fix the login test",
  "criteria": ["npm test passes"],
  "state": "active",
  "verification": "unverified",
  "integration": "pending",
  "closeout": "open",
  "openDecisions": [],
  "workers": [{ "workerId": "wk-0123456789abcdef", "childId": "fix-login-test", "attempt": 1, "provider": "codex", "branch": "child/fix-login-test", "worktree": "/Users/test/proj-child-fix-login-test", "execution": "reported", "certainty": "exact", "integration": "pending", "key": "codex:2222", "since": 1800000000000, "report": { "summary": "Fixed the selector; tests pass for me", "at": 1800000000000 } }],
  "updatedAt": 1800000000000,
  "version": 6
}
```

Control methods for #242 to add: `work.create` (with a create key), `work.list`, `work.read`,
`work.update` (criteria, state, verification, evidence, close), and `child.spawn` gains `workId`
and `spawnKey`. `work.link` puts a child started before records on an item; its `baseCommit` is
where its branch's reflog starts. Raising and answering `review` and `merge` decisions has no
control method yet. #243 adds `work.report`.

**Work cards** (#253, `shared/workCards.ts`, `app/workCards.ts`, `webview/conversation/workCards.ts`).

| Part | Detail |
|---|---|
| Wire | `workCards` on the conversation channel (not the table snapshot, so a phone showing only the chat gets it): the agent's work from the panel's projection, its retried workers and an activity feed. Batched 300 ms, sent only when changed |
| Placement | A live overlay between transcript nodes, at the end of the turn that was running when the work was filed. No block is changed. Work with no place there (earlier conversation, above the loaded part, archived) is under *Activity* |
| Report | Derived from the records, no model: evidence, failures, unknowns, what is still open. A worker's report is labelled its claim; `unknown` is never done or failed |
| Attention | None raised: no notice, badge, focus or provider message. A prompt links to the worker's conversation and the Inbox |
| Inspect | `requestWorkInspect` (`shellBus`) → `workbench/inspectSeam.ts`, which presses the panel's own controls (`data-wp-inspect`) |

**Work panel** (#248, `shared/workPanel.ts`, `app/workPanel.ts`, `webview/workbench/workPanel*.ts`).

| Part | Detail |
|---|---|
| Projection | `work` on the table snapshot: open items, the newest 10 finished per project, unfiled children, each worker's newest journal entry. It is part of the `sessions` revision and goes stale with it; no scope of its own. #246 may split it out, with its own stamp |
| One worker | `workerDetail {workId, workerId, part: transcript\|changes}` (`work.read`) → conversation tail and journal, or a patch against the recorded base. Paths and branches come from the record only |
| Actions | Allow and Deny on a worker's plain permission, as the table's `action` message. Questions and plans are answered in the conversation |
| Page | Docked from 900px of workbench width (resizable, collapsible), else over the panes from a bar button. It never moves the conversation pane; *Open conversation* is a new tab. The inspector has no route of its own |

## 11. Who owns which files

| Ticket | Owns | Must not touch |
|---|---|---|
| #240 navigation | `src/shared/appRoutes.ts`, `src/webview/workbench/*`, `src/webview/dashboard/*` project rail, project decoration in `src/ui/dashboardHost.ts` | work records, child spawn |
| #242 persistence | `src/core/workStore.ts` (new), `src/app/childConversations.ts`, `src/core/childWorktree.ts`, `src/core/access.ts`, `src/core/control/protocol.ts`, `src/cli/*`, wiring in `src/app/createApp.ts` | webviews |
| #241 freshness (after #239) | `src/core/web/*`, `src/webview/webshim/*`, `src/webview/relayLoader/*`, behaviour around `sync.ts` | work and project modules |

`createApp.ts` and `dashboardHost.ts` are shared: keep edits to wiring, merge #242 first where both
change. A change to any contract file in this document's first table is its own small commit, so
the others can take it early. #240 can start against `projectViews` with no work items.

## 12. Agent policy (#249)

`shared/agentPolicy.ts` (rules), `core/agentPolicyStore.ts` (`agentWrangler.agentPolicies`, by agent
id, with a revision), changed only from Preferences as `agent.policy` (owner only). Admitted in
`childConversations.ts`: a spawn before anything is created, and a message that would start an idle
child. Over a limit is refused with the reason and not queued; running work is never stopped.

| Setting | Default | How far it holds |
|---|---|---|
| May start child conversations | yes | `aw child spawn` and `send` |
| Workers busy at once | 2 | same; counts launching, running, blocked and rate-limited workers |
| Retries per work item | 2 | spawns filed on that item (`--work`), by `retryOf` chain or failed workers. A respawn without `--work` is a new item and is not counted |
| Start nothing new at plan usage | 90% | the provider's reported usage; not checked when there is no reading. A pause of all agents refuses too |
| Finished branches | ask the user | **instruction only** |
| May discard unmerged work | no | `aw child done --discard`, `aw work update --discard` |
| Model and effort for children | app default | applied at spawn |

Not enforceable: a conversation's shell can merge, push, delete worktrees, start another CLI, use the
owner's `aw` commands (`aw send`, `aw delegate`) or edit Agent Wrangler's files. A provider's own
subagents are not workers and are not counted. A conversation hears a changed merge rule at its next
launch or resume, or from `aw child list`.

## 13. Steering, cancel, retry, closeout (#252)

`app/workSteering.ts` over `childConversations.ts`; shapes in `shared/workSteering.ts`. It never
merges, pushes, or closes a GitHub issue.

Three different cancels. The project chat's **reply** is stopped by that conversation's own
interrupt and touches no worker. **Stop** ends one worker. **Cancel** ends one work item's workers.

| Action | What it does | Refused when |
|---|---|---|
| `send` | message to one worker; an idle one resumes. The agent's limits apply to the agent, not to the user | finished, work cancelled or closed |
| `stop` | ends its process, mid-turn too; keeps worktree and transcript | it could not be stopped |
| `cancel` | records `work-state cancelled` first, waits for a launch in flight, then stops each worker and reports each. `partial` if one would not stop | closed, or completed with nothing running |
| `retry` | new attempt (new worktree, `retryOf`), within the retry and concurrency limits, for the user too. Reopens a finished open item, and puts it back if nothing starts | closed, may still be working, already retried, over limit |
| `done` | removes a worktree. `discard`: the user, or an agent its policy lets; an unmerged branch is always kept | dirty, unmerged, working, still starting |
| `update` | what `work.update` changes: state, verification, evidence, discard, merged, close | as §4 |

| Rule | Detail |
|---|---|
| Record first | `agentWrangler.workActions` (500, ids and a digest, never message text), written before the action runs. `aw child send\|stop\|done` are recorded too |
| Request id | the same id answers as before and runs nothing. One cut off by a restart is `unknown` and is never run again. A retry's `spawnKey` is its request id |
| Stale | `expectedVersion` is the item's `version` the caller saw; a mismatch is `stale` and does nothing |
| One worktree at a time | send, stop, done and expiry of a child queue behind each other; `done` looks again after stopping the process. Typing in the conversation pane and `aw send` do not queue here |
| Merges | the daemon performs none, so there is nothing of its own to serialize; `merged` is still only what git confirms (§4) |

**Review** (`work.review`) gives checks on record (a worker's reports apart, as claims), what is
missing, each attempt's branch facts (dirty, merged, commits and lines since its base), what can be
done to it now, and four independent outcomes: `failed`, `partial`, `verified`, `merged`.

| Caller | How |
|---|---|
| Page (dashboard pane) | `{type:'workAction', requestId, workId, spec, expectedVersion?}` → `workActionResult`; `{type:'workReview', requestId, workId}` → `workReviewResult` |
| Control socket | `work.act {ref, spec, requestId?, expectedVersion?}`, `work.review {ref}` (owner, or the owning agent) |
| `aw` | `aw work review\|send\|stop\|cancel\|retry\|done` |

## Phone workspace (#254)

| What | Decision |
|---|---|
| Bottom bar | Chat / Work / Inbox / Projects, on every one-pane touch screen; hidden while the keyboard is up. Other routes are in the header's ☰ menu |
| Work | The work panel over the screen, above the bar. It is a `history.state` entry (`awSheet`), not a route, so Back closes it and no link changes |
| Freshness | A phone's conversation surface now keeps the table subscribed (`aw-needs-table`), so the bar's counts are current. Deltas (#246) keep it small |
| Place | An agent's conversation is not reopened while the pane still shows it; the transcript and each list keep their scroll |
| Desktop | Unchanged, except that *Work* opened over a narrow window now closes with Back too |

## Deliberately left out

- Persistence, control methods, CLI, UI and any change to how children run.
- Token or money budgets: only the provider's plan usage is read.
- Which events wake an agent, batching, cooldowns, follow-through (#247).
- Client freshness states and stamp comparison (#241), deltas (#246). Both are built (§8).
- Worker steering and cancel commands (#252): they are actions; their results are the events here.
- Plans, task graphs, routing, reviewers, several owners per item, ownership transfer.
- Re-linking a moved repository; more than one repository per project.
- Cross-item dependencies.
