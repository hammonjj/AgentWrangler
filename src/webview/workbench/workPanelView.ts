/**
 * What the work panel draws (#248), as HTML from the daemon's projection. No DOM
 * here: `workPanel.ts` owns the element, the events and the requests.
 *
 * Everything from a record, a session or a worker is escaped. A button that
 * answers a prompt carries `data-wp-decide`, which the freshness guard disables
 * while the table is not confirmed current.
 */
import { ageLabel } from '../../shared/freshness';
import type { SessionDTO } from '../../shared/model';
import type { ProjectView } from '../../shared/projectViews';
import { runningCounts, runningWork, type RunningConversation, type RunningGroup } from '../../shared/runningWork';
import { BUSY_EXECUTIONS } from '../../shared/workItems';
import {
  DECISION_WORDS,
  INTEGRATION_WORDS,
  SOURCE_WORDS,
  VERIFICATION_WORDS,
  milestoneWords,
  workerStatus,
  workerTiming,
  type PanelCheck,
  type PanelUnfiled,
  type PanelWork,
  type PanelWorker,
  type WorkerDetail,
  type WorkPanelData,
} from '../../shared/workPanel';
import type { WorkerActionResult } from '../../shared/workSteering';
import { esc, reviewHtml, workerControlsHtml, type PanelConfirm, type PanelReview, type PendingAction } from './workPanelControls';

export { esc };

export interface Inspected {
  workId: string;
  workerId: string;
}

export interface PanelState {
  /** The selected project; undefined until the daemon lists it. */
  project?: ProjectView;
  projectId?: string;
  agentId?: string;
  data?: WorkPanelData;
  rows: ReadonlyMap<string, SessionDTO>;
  now: number;
  /** A snapshot has arrived at all. */
  seen: boolean;
  /** The daemon had not finished its first scan. */
  scanning: boolean;
  inspected?: Inspected;
  tab: 'conversation' | 'log';
  detail?: { loading: boolean; value?: WorkerDetail; fetchedAt?: number; error?: string };
  /** Why the last *View changes* showed nothing. */
  changesNote?: string;
  /** Prompts answered from here and not yet settled by a snapshot. */
  answered: ReadonlySet<string>;
  /** `<details>` the user opened. */
  open: ReadonlySet<string>;
  /** The work item whose review is open (#252); a worker opened from it goes back to it. */
  reviewing?: string;
  /** What the daemon says about the open work: its checks, branches and what is allowed. */
  review?: PanelReview;
  confirm?: PanelConfirm;
  /** Actions sent and not yet answered, by `actionKey`. */
  pending?: ReadonlyMap<string, PendingAction>;
  /** The last answer, by `actionKey`. */
  results?: ReadonlyMap<string, WorkerActionResult>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ago = (now: number, at: number) => ageLabel(now - at);
const workerName = (w: PanelWorker) => w.childId ?? w.workerId;
const conversationLink = (key: string, label: string) =>
  `<a class="wp-link" href="#/c/${esc(encodeURIComponent(key))}" target="_blank" rel="noopener" data-fk="open:${esc(key)}">${esc(label)}</a>`;

const details = (state: PanelState, id: string, summary: string, body: string, cls = '') =>
  `<details class="wp-details ${cls}" data-wp-details="${esc(id)}"${state.open.has(id) ? ' open' : ''}><summary data-fk="sum:${esc(id)}">${summary}</summary>${body}</details>`;

/** The prompt a worker's session is waiting on: answered here only when it is a plain permission. */
function promptHtml(state: PanelState, w: Pick<PanelWorker, 'key' | 'workerId'>): string {
  const row = w.key ? state.rows.get(w.key) : undefined;
  if (!w.key || row?.status !== 'blocked' || (!row.permissionRequestId && !row.pendingQuestion && !row.blockedAsk)) return '';
  const what = row.pendingQuestion?.questions[0]?.question ?? row.blockedAsk?.summary ?? row.blockedAsk?.body ?? row.blockedReason ?? 'A prompt is waiting';
  const id = row.permissionRequestId;
  const sent = id !== undefined && state.answered.has(id);
  const button = (action: 'allow' | 'deny', label: string) =>
    `<button type="button" class="wp-btn wp-${action}" data-wp-decide="${action}" data-key="${esc(w.key!)}" data-request="${esc(id!)}" data-fk="${action}:${esc(w.workerId)}"${sent ? ' disabled' : ''}>${label}</button>`;
  const answer =
    id && !row.pendingQuestion
      ? `<div class="wp-actions">${button('allow', 'Allow')}${button('deny', 'Deny')}${sent ? '<span class="wp-dim">Sent…</span>' : ''}</div>`
      : `<div class="wp-actions">${conversationLink(w.key, 'Answer in its conversation ↗')}</div>`;
  return `<div class="wp-prompt"><div class="wp-clamp">${esc(what)}</div>${row.blockedAsk?.isCommand && row.blockedAsk.body ? `<pre class="wp-cmd">${esc(row.blockedAsk.body)}</pre>` : ''}${answer}</div>`;
}

function statusHtml(state: PanelState, w: PanelWorker): string {
  const status = workerStatus(w);
  const turn = w.key ? state.rows.get(w.key)?.turnStartedAt : undefined;
  return `<span class="wp-status wp-tone-${status.tone}">${esc(status.text)}</span><span class="wp-dim">${esc(workerTiming(w, state.now, turn))}</span>`;
}

function milestoneHtml(state: PanelState, w: PanelWorker): string {
  const m = w.milestone;
  if (!m) return '';
  return `<span class="wp-line wp-dim">${esc(milestoneWords(m))} · ${esc(ago(state.now, m.at))}</span>${m.text ? `<span class="wp-line wp-quote wp-clamp">“${esc(m.text)}”</span>` : ''}`;
}

function workerRow(state: PanelState, work: PanelWork, w: PanelWorker): string {
  return `<li class="wp-worker">
    <button type="button" class="wp-worker-open" data-wp-inspect="${esc(w.workerId)}" data-work="${esc(work.id)}" data-fk="worker:${esc(w.workerId)}">
      <span class="wp-name">${esc(workerName(w))}${w.attempt > 1 ? ` <span class="wp-dim">attempt ${w.attempt}</span>` : ''}</span>
      <span class="wp-line">${statusHtml(state, w)}</span>
      ${milestoneHtml(state, w)}
      <span class="wp-line wp-dim">${esc(w.provider === 'codex' ? 'Codex' : 'Claude')}${w.branch ? ` · ${esc(w.branch)} · ${esc(INTEGRATION_WORDS[w.integration])}` : ''}</span>
    </button>
    ${promptHtml(state, w)}
  </li>`;
}

function checkHtml(state: PanelState, c: PanelCheck): string {
  const result = c.result === 'none' ? 'Note' : c.result === 'passed' ? 'Passed' : 'Failed';
  return `<li><span class="wp-status wp-tone-${c.result === 'failed' ? 'bad' : 'quiet'}">${result}</span> <span class="wp-dim">${esc(SOURCE_WORDS[c.source])} · ${esc(ago(state.now, c.at))}${c.outdated ? ' · before the latest changes' : ''}</span><div class="wp-clamp">${esc(c.summary)}</div></li>`;
}

function decisionsHtml(decisions: PanelWork['openDecisions']): string {
  if (decisions.length === 0) return '';
  return `<ul class="wp-decisions">${decisions.map((d) => `<li><span class="wp-status wp-tone-ask">${esc(DECISION_WORDS[d.kind])} needed</span>${d.summary ? ` <span class="wp-clamp">${esc(d.summary)}</span>` : ''}</li>`).join('')}</ul>`;
}

function workCard(state: PanelState, work: PanelWork): string {
  const facts = [work.closed ? (work.closed === 'accepted' ? 'Accepted' : 'Abandoned') : work.state, VERIFICATION_WORDS[work.verification], INTEGRATION_WORDS[work.integration]];
  const mine = work.ownerAgentId === state.agentId;
  return `<article class="wp-card">
    <h3 class="wp-title">${esc(work.title)}</h3>
    <div class="wp-line wp-dim">${esc(facts.join(' · '))}</div>
    <div class="wp-line wp-dim">${mine ? '' : `${esc(work.ownerName ?? 'a deleted agent')} · `}filed ${esc(ago(state.now, work.createdAt))}</div>
    ${decisionsHtml(work.openDecisions)}
    ${work.workers.length ? `<ul class="wp-workers">${work.workers.map((w) => workerRow(state, work, w)).join('')}</ul>` : '<p class="wp-dim">No worker yet.</p>'}
    ${work.checks.length ? details(state, `checks:${work.id}`, plural(work.checks.length, 'check'), `<ul class="wp-checks">${[...work.checks].reverse().map((c) => checkHtml(state, c)).join('')}</ul>`) : '<div class="wp-line wp-dim">No checks recorded.</div>'}
    <div class="wp-actions"><button type="button" class="wp-btn" data-wp-review="${esc(work.id)}" data-fk="review:${esc(work.id)}">Review${work.closed ? '' : ' or cancel'}</button></div>
  </article>`;
}

function unfiledRow(u: PanelUnfiled): string {
  const words = u.needsYou ? ['ask', 'Needs you'] : u.running ? ['busy', 'Running'] : ['quiet', 'Not running'];
  return `<li class="wp-unfiled"><span class="wp-name">${esc(u.childId)}</span><span class="wp-line"><span class="wp-status wp-tone-${words[0]}">${words[1]}</span><span class="wp-dim">${esc(u.branch)}</span></span>${conversationLink(u.key, 'Open conversation ↗')}</li>`;
}

export function countsText(p: ProjectView): string {
  const c = p.counts;
  return [`${c.activeWork} active`, `${c.runningWorkers} running`, c.unknownWorkers ? `${c.unknownWorkers} unknown` : '', c.needsYou ? `${c.needsYou} need${c.needsYou === 1 ? 's' : ''} you` : ''].filter(Boolean).join(' · ');
}

/** The inspected work and worker, while both are still listed. */
export function inspectedOf(state: PanelState): { work: PanelWork; worker: PanelWorker } | undefined {
  const at = state.inspected;
  const work = at && state.data?.items.find((i) => i.id === at.workId && i.projectId === state.projectId);
  const worker = work?.workers.find((w) => w.workerId === at!.workerId);
  return work && worker ? { work, worker } : undefined;
}

const RUNNING_WORDS: Record<SessionDTO['status'], [string, string]> = {
  busy: ['busy', 'Working'],
  blocked: ['ask', 'Needs you'],
  stuck: ['bad', 'Stuck'],
  waiting: ['ask', 'Asked you'],
  done: ['quiet', 'Idle'],
  ended: ['quiet', 'Ended'],
};

function runningRow(state: PanelState, c: RunningConversation): string {
  const { row } = c;
  const [tone, words] = row.paused ? ['quiet', 'Paused'] : RUNNING_WORDS[row.status];
  const subagents = c.subagents
    .map(
      (s) =>
        `<li class="wp-sub"><span class="wp-name">${esc(s.label)}</span><span class="wp-line"><span class="wp-status wp-tone-${s.status === 'attention' ? 'ask' : 'busy'}">${s.status === 'attention' ? 'Needs attention' : 'Working'}</span><span class="wp-dim">${esc(s.agentType ?? 'Subagent')}</span></span></li>`,
    )
    .join('');
  const nested = subagents + c.children.map((child) => runningRow(state, child)).join('');
  // The same tab: on a phone this closes Work and shows the conversation.
  return `<li class="wp-running">
    <a class="wp-run" href="#/c/${esc(encodeURIComponent(row.key))}" data-fk="run:${esc(row.key)}">
      <span class="wp-name">${esc(row.title)}</span>
      <span class="wp-line"><span class="wp-status wp-tone-${tone}">${words}</span><span class="wp-dim">${esc(row.provider === 'codex' ? 'Codex' : 'Claude')}</span></span>
    </a>
    ${promptHtml(state, { key: row.key, workerId: row.key })}
    ${nested ? `<ul class="wp-nested">${nested}</ul>` : ''}
  </li>`;
}

/** Every project's running conversations, the selected project's first. */
const runningOf = (state: PanelState): RunningGroup[] => runningWork(state.rows.values(), state.project?.label);

function runningHtml(state: PanelState): string {
  const groups = runningOf(state);
  if (!groups.length) return '<p class="wp-empty">Nothing is running.</p>';
  return groups
    .map((g) => `<h3 class="wp-title">${esc(g.project)}</h3><ul class="wp-workers">${g.conversations.map((c) => runningRow(state, c)).join('')}</ul>`)
    .join('');
}

/** `2 conversations · 3 subagents`, for the panel's head. */
export function runningText(state: PanelState): string {
  const c = runningCounts(runningOf(state));
  return [plural(c.conversations, 'conversation'), c.subagents ? plural(c.subagents, 'subagent') : ''].filter(Boolean).join(' · ');
}

function listHtml(state: PanelState): string {
  if (!state.seen) return '<p class="wp-empty">Loading…</p>';
  const running = runningHtml(state);
  const data = state.data;
  if (!data) return `${running}<p class="wp-empty">Work records are not available from this daemon.</p>`;
  const items = data.items.filter((i) => i.projectId === state.projectId);
  // The selected agent's first; otherwise newest change first, as sent.
  items.sort((a, b) => Number(b.ownerAgentId === state.agentId) - Number(a.ownerAgentId === state.agentId));
  const open = items.filter((i) => !i.closed);
  const done = items.filter((i) => i.closed);
  const unfiled = data.unfiled.filter((u) => u.projectId === state.projectId);
  const older = (state.projectId && data.olderFinished[state.projectId]) || 0;
  const parts: string[] = [];
  if (state.scanning) parts.push('<p class="wp-note">Sessions are still being read: states may be behind.</p>');
  parts.push(running);
  if (open.length) {
    const where = state.project ? ` · ${state.project.label} · ${countsText(state.project)}` : '';
    parts.push(`<h3 class="wp-title wp-section">${esc(`Delegated work${where}`)}</h3>`, ...open.map((w) => workCard(state, w)));
  }
  if (unfiled.length) parts.push(details(state, 'unfiled', `Not filed as work (${unfiled.length})`, `<ul class="wp-workers">${unfiled.map(unfiledRow).join('')}</ul>`, 'wp-section'));
  if (done.length) {
    parts.push(details(state, 'finished', `Finished (${done.length + older})`, done.map((w) => workCard(state, w)).join('') + (older ? `<p class="wp-dim">${plural(older, 'older item')} not shown.</p>` : ''), 'wp-section'));
  }
  return parts.join('');
}

function transcriptHtml(state: PanelState): string {
  const d = state.detail;
  const value = d?.value;
  const bar = `<div class="wp-actions"><button type="button" class="wp-btn" data-wp="refresh" data-fk="refresh"${d?.loading ? ' disabled' : ''}>Refresh</button><span class="wp-dim">${d?.loading ? 'Loading…' : d?.fetchedAt ? `read ${esc(ago(state.now, d.fetchedAt))}` : ''}</span></div>`;
  if (d?.error) return `${bar}<p class="wp-note">${esc(d.error)}</p>`;
  if (!value) return bar;
  if (state.tab === 'log') {
    const log = value.log ?? [];
    return `${bar}${log.length ? `<ul class="wp-log">${log.map((m) => `<li><span>${esc(milestoneWords(m))}${m.certainty === 'exact' ? '' : ` (${m.certainty})`}</span> <span class="wp-dim">${esc(ago(state.now, m.at))}</span>${m.text ? `<div class="wp-quote wp-clamp">“${esc(m.text)}”</div>` : ''}</li>`).join('')}</ul>` : '<p class="wp-empty">Nothing recorded for this worker yet.</p>'}`;
  }
  const lines = value.lines ?? [];
  return `${bar}${value.error ? `<p class="wp-note">${esc(value.error)}</p>` : ''}${value.truncated ? '<p class="wp-dim">Only the newest part is shown.</p>' : ''}<ol class="wp-transcript">${lines.map((l) => `<li class="wp-said wp-said-${l.role}"><span class="wp-who">${l.role === 'user' ? 'Asked' : l.role === 'assistant' ? 'Worker' : 'Tool'}</span><div>${esc(l.text)}</div></li>`).join('')}</ol>`;
}

function inspectorHtml(state: PanelState): string {
  const back = backButton(state.reviewing ? '‹ Review' : '‹ All work');
  const at = inspectedOf(state);
  if (!at) return `${back}<p class="wp-empty">${state.seen ? 'That worker is no longer listed.' : 'Loading…'}</p>`;
  const { work, worker: w } = at;
  const fact = (label: string, value: string) => `<dt>${label}</dt><dd>${value}</dd>`;
  const checks = work.checks.filter((c) => !c.workerId || c.workerId === w.workerId);
  const tab = (id: PanelState['tab'], label: string) => `<button type="button" class="wp-tab" data-wp-tab="${id}" data-fk="tab:${id}" aria-pressed="${state.tab === id}">${label}</button>`;
  return `${back}
    <h3 class="wp-title" tabindex="-1" data-fk="inspect-title">${esc(workerName(w))}</h3>
    <div class="wp-line">${statusHtml(state, w)}</div>
    ${milestoneHtml(state, w)}
    ${promptHtml(state, w)}
    ${workerControlsHtml(state, work.id, w.workerId)}
    <div class="wp-actions">
      ${w.branch ? `<button type="button" class="wp-btn" data-wp="changes" data-fk="changes">View changes</button>` : ''}
      ${w.key ? conversationLink(w.key, 'Open conversation ↗') : '<span class="wp-dim">No conversation yet.</span>'}
    </div>
    ${state.changesNote ? `<p class="wp-note">${esc(state.changesNote)}</p>` : ''}
    <dl class="wp-facts">
      ${fact('Work', esc(work.title))}
      ${work.objective !== work.title ? fact('Objective', `<span class="wp-pre">${esc(work.objective)}</span>`) : ''}
      ${fact('Attempt', `${w.attempt} · ${w.provider === 'codex' ? 'Codex' : 'Claude'}`)}
      ${w.branch ? fact('Branch', `${esc(w.branch)} · ${INTEGRATION_WORDS[w.integration]}`) : ''}
      ${w.worktree ? fact('Worktree on the Mac', esc(w.worktree)) : ''}
      ${fact('Verification', VERIFICATION_WORDS[work.verification])}
      ${w.report ? fact('Its report (its own claim)', `<span class="wp-pre">${esc(w.report.summary)}</span><div class="wp-dim">${esc(ago(state.now, w.report.at))}</div>`) : ''}
      ${fact('Checks', checks.length ? `<ul class="wp-checks">${[...checks].reverse().map((c) => checkHtml(state, c)).join('')}</ul>` : 'None recorded.')}
    </dl>
    ${decisionsHtml(work.openDecisions.filter((d) => d.workerId === w.workerId))}
    <div class="wp-tabs" role="group" aria-label="Worker history">${tab('conversation', 'Conversation')}${tab('log', 'Log')}</div>
    ${transcriptHtml(state)}`;
}

const backButton = (label: string) => `<button type="button" class="wp-btn wp-back" data-wp="back" data-fk="back">${label}</button>`;

/** The work item under review, while it is still listed. */
export function reviewedOf(state: PanelState): PanelWork | undefined {
  return state.data?.items.find((i) => i.id === state.reviewing && i.projectId === state.projectId);
}

/** The panel's scrolling body. */
export function panelHtml(state: PanelState): string {
  if (state.inspected) return inspectorHtml(state);
  if (!state.reviewing) return listHtml(state);
  const work = reviewedOf(state);
  return `${backButton('‹ All work')}${work ? reviewHtml(state, work) : '<p class="wp-empty">That work is no longer listed.</p>'}`;
}

/** What the button that opens the panel counts: the project's decisions, and everything running. */
export function openerCounts(state: PanelState): { needsYou: number; runningWorkers: number; unknownWorkers: number } {
  let running = 0;
  let blocked = 0;
  const visit = (c: RunningConversation) => {
    running += 1 + c.subagents.length;
    if (c.row.status === 'blocked') blocked++;
    c.children.forEach(visit);
  };
  runningOf(state).forEach((g) => g.conversations.forEach(visit));
  return { needsYou: Math.max(state.project?.counts.needsYou ?? 0, blocked), runningWorkers: running, unknownWorkers: 0 };
}

export function openerLabel(c: { needsYou: number; runningWorkers: number }): string {
  if (c.needsYou) return `Work · ${c.needsYou} !`;
  return c.runningWorkers ? `Work · ${c.runningWorkers}` : 'Work';
}

/** Whether a worker may still be changing, so its transcript is worth reading again. */
export const isBusy = (w: PanelWorker) => BUSY_EXECUTIONS.has(w.execution);
