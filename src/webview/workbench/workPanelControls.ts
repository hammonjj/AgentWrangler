/**
 * The work panel's controls and review view (#252), as HTML. No DOM here, as in
 * `workPanelView.ts`: `workPanel.ts` sends the requests.
 *
 * Every button that changes something carries `data-wp-act`, which the freshness
 * guard disables while the table is not confirmed current. Whether a button may
 * be pressed is the daemon's answer (`workReview`, `can`), never worked out here,
 * and its reason is written out: a phone has no hover.
 */
import { ageLabel } from '../../shared/freshness';
import { BUSY_EXECUTIONS, type Certainty, type WorkerExecution } from '../../shared/workItems';
import { INTEGRATION_WORDS, SOURCE_WORDS, workerStatus, type PanelWork } from '../../shared/workPanel';
import type { Allowed, ReviewCheck, ReviewWorker, WorkerActionName, WorkerActionResult, WorkReview } from '../../shared/workSteering';
import type { PanelState } from './workPanelView';

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export interface PanelReview {
  workId: string;
  loading: boolean;
  value?: WorkReview;
  fetchedAt?: number;
  error?: string;
}

/** A step that asks before it acts: discarding a worker's changes, or cancelling an objective. */
export interface PanelConfirm {
  kind: 'discard' | 'cancel';
  workId: string;
  /** `discard` only. */
  workerId?: string;
  /** A read made after it was opened has arrived, so what it names is current. */
  ready: boolean;
}

export interface PendingAction {
  action: WorkerActionName;
}

/** Where an action's pending mark and result are kept: one worker, or (no worker) the whole item. */
export const actionKey = (workId: string, workerId = '') => `${workId}|${workerId}`;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const nameOf = (w: Pick<ReviewWorker, 'childId' | 'workerId'>) => w.childId ?? w.workerId;

/** The review of this work, when the one held is for it. */
const reviewOf = (state: PanelState, workId: string): PanelReview | undefined => (state.review?.workId === workId ? state.review : undefined);

/** Something is being done to this worker, or to the whole item. */
function waiting(state: PanelState, workId: string, workerId: string): boolean {
  return !!state.pending?.has(actionKey(workId)) || !!state.pending?.has(actionKey(workId, workerId));
}

const itemWaiting = (state: PanelState, workId: string) => [...(state.pending?.keys() ?? [])].some((k) => k.startsWith(`${workId}|`));

function actButton(act: string, label: string, workId: string, workerId: string | undefined, enabled: boolean, cls = ''): string {
  return `<button type="button" class="wp-btn ${cls}" data-wp-act="${act}" data-work="${esc(workId)}"${workerId ? ` data-worker="${esc(workerId)}"` : ''} data-fk="act:${act}:${esc(workerId ?? workId)}"${enabled ? '' : ' disabled'}>${label}</button>`;
}

const RESULT_WORDS: Record<WorkerActionResult['outcome'], [tone: string, words: string]> = {
  done: ['busy', 'Done'],
  partial: ['ask', 'Partly done'],
  refused: ['bad', 'Not done'],
  stale: ['ask', 'Not done: it changed'],
  unknown: ['unknown', 'Unknown'],
};

/** What became of the last action here, or that one is still on its way. */
function resultHtml(state: PanelState, key: string): string {
  const pending = state.pending?.get(key);
  if (pending) return '<p class="wp-note" role="status">Working…</p>';
  const r = state.results?.get(key);
  if (!r) return '';
  const [tone, words] = RESULT_WORDS[r.outcome];
  const workers = r.workers?.length
    ? `<ul class="wp-log">${r.workers.map((w) => `<li>${esc(w.childId ?? w.workerId)}: ${esc(w.message)}</li>`).join('')}</ul>`
    : '';
  return `<div class="wp-result" role="status"><span class="wp-status wp-tone-${tone}">${words}.</span> <span>${esc(r.message)}</span>${workers}</div>`;
}

/** Why each disabled button is disabled; buttons with the same reason share a line. */
function reasonsHtml(entries: [label: string, allowed: Allowed][]): string {
  const by = new Map<string, string[]>();
  for (const [label, a] of entries) if (!a.ok) by.set(a.reason ?? 'Not possible now.', [...(by.get(a.reason ?? 'Not possible now.') ?? []), label]);
  return [...by].map(([reason, labels]) => `<p class="wp-why">${esc(labels.join(', '))}: ${esc(reason)}</p>`).join('');
}

function reviewNote(review: PanelReview | undefined): string {
  if (review?.error) return `<p class="wp-note">${esc(review.error)}</p>`;
  return review?.value ? '' : '<p class="wp-note">Checking what can be done…</p>';
}

/** What a discard of this worker throws away, and what it does not. */
function discardHtml(state: PanelState, review: PanelReview | undefined, w: ReviewWorker | undefined, confirm: PanelConfirm): string {
  const keep = '<button type="button" class="wp-btn" data-wp="dismiss-confirm" data-fk="keep">Keep it</button>';
  const b = w?.branch;
  if (!confirm.ready || !w || !b) {
    const why = review?.error ?? (confirm.ready ? 'There is nothing of it to discard any more.' : 'Reading what would be lost…');
    return `<div class="wp-confirm" role="group" aria-label="Discard"><p>${esc(why)}</p><div class="wp-actions">${keep}</div></div>`;
  }
  const more = b.dirtyCount - b.dirty.length;
  const files = b.dirtyCount
    ? `<li>${plural(b.dirtyCount, 'uncommitted change')}:<ul class="wp-files">${b.dirty.map((f) => `<li>${esc(f)}</li>`).join('')}${more > 0 ? `<li>and ${more} more</li>` : ''}</ul></li>`
    : '<li>No uncommitted changes were found.</li>';
  const busy = BUSY_EXECUTIONS.has(w.execution as WorkerExecution) ? '<li>The turn it is working on now: it is stopped.</li>' : '';
  const commits = b.commits === undefined ? 'its commits' : plural(b.commits, 'commit');
  const kept =
    b.merged === true
      ? `The branch ${esc(b.name)} is merged into ${esc(b.defaultBranch ?? 'the default branch')} and is deleted.`
      : `The branch ${esc(b.name)} and ${commits} are kept, but the work record will say they were discarded.`;
  return `<div class="wp-confirm" role="group" aria-label="Discard">
    <p class="wp-status wp-tone-bad">Discard ${esc(nameOf(w))}? This cannot be undone.</p>
    <p>Lost:</p>
    <ul class="wp-lost">${files}${busy}<li>The worktree folder, with anything git ignores in it: ${esc(b.worktree)}</li></ul>
    <p>${kept}</p>
    <div class="wp-actions">${actButton('confirm', `Discard ${esc(nameOf(w))}`, confirm.workId, confirm.workerId, !waiting(state, confirm.workId, w.workerId), 'wp-danger')}${keep}</div>
  </div>`;
}

/** Send, stop, retry and done for the inspected worker. */
export function workerControlsHtml(state: PanelState, workId: string, workerId: string): string {
  const review = reviewOf(state, workId);
  const w = review?.value?.workers.find((x) => x.workerId === workerId);
  const key = actionKey(workId, workerId);
  const free = !waiting(state, workId, workerId);
  const allowed = (a: Allowed | undefined) => free && a?.ok === true;
  const confirm = state.confirm?.kind === 'discard' && state.confirm.workId === workId && state.confirm.workerId === workerId ? state.confirm : undefined;
  const can = w?.can;
  // Offered only where a plain *Done* would be refused, and there is a worktree to throw away.
  const discardable = !!can && !can.done.ok && !!w?.branch?.worktreeExists;
  return `<section class="wp-controls" aria-label="Worker controls">
    <label class="wp-send"><span class="wp-dim">Message to this worker</span>
      <textarea class="wp-input" rows="2" data-wp-draft="${esc(key)}" data-fk="draft:${esc(key)}" maxlength="50000"${can && !can.send.ok ? ' disabled' : ''}></textarea>
    </label>
    <div class="wp-actions">
      ${actButton('send', 'Send', workId, workerId, allowed(can?.send))}
      ${actButton('stop', 'Stop worker', workId, workerId, allowed(can?.stop))}
      ${actButton('retry', 'Retry', workId, workerId, allowed(can?.retry))}
      ${actButton('done', 'Done', workId, workerId, allowed(can?.done))}
      ${discardable && !confirm ? actButton('discard', 'Discard…', workId, workerId, free) : ''}
    </div>
    ${can ? reasonsHtml([['Send', can.send], ['Stop', can.stop], ['Retry', can.retry], ['Done', can.done]]) : ''}
    ${reviewNote(review)}
    ${confirm ? discardHtml(state, review, w, confirm) : ''}
    ${resultHtml(state, key)}
  </section>`;
}

function reviewCheckHtml(state: PanelState, c: ReviewCheck): string {
  const result = c.result === 'none' ? 'Note' : c.result === 'passed' ? 'Passed' : 'Failed';
  return `<li><span class="wp-status wp-tone-${c.result === 'failed' ? 'bad' : 'quiet'}">${result}</span> <span class="wp-dim">${esc(SOURCE_WORDS[c.source])} · ${esc(ageLabel(state.now - c.at))}${c.commit ? ` · ${esc(c.commit.slice(0, 8))}` : ''}${c.outdated ? ' · before the latest changes' : ''}</span><div class="wp-pre">${esc(c.summary)}</div></li>`;
}

function branchHtml(b: NonNullable<ReviewWorker['branch']>): string {
  const into = b.defaultBranch ?? 'the default branch';
  const merged = b.merged === undefined ? 'Git cannot say whether it is merged' : b.merged ? (b.commits === 0 ? 'No commits of its own' : `Merged into ${into}`) : `Not merged into ${into}`;
  const size =
    b.commits === undefined || (b.commits === 0 && b.merged)
      ? ''
      : [plural(b.commits, 'commit'), b.files === undefined ? '' : `${plural(b.files, 'file')} +${b.insertions ?? 0} −${b.deletions ?? 0}`].filter(Boolean).join(' · ');
  const more = b.dirtyCount - b.dirty.length;
  return `<div class="wp-line wp-dim">${esc(b.name)}${b.head ? ` @ ${esc(b.head.slice(0, 8))}` : ' (no such branch)'}</div>
    <div class="wp-line">${esc([merged, size].filter(Boolean).join(' · '))}</div>
    <div class="wp-line">${b.dirtyCount ? `<span class="wp-status wp-tone-ask">${plural(b.dirtyCount, 'uncommitted change')}</span>` : 'No uncommitted changes'}${b.worktreeExists ? '' : ' · worktree removed'}</div>
    ${b.dirtyCount ? `<ul class="wp-files">${b.dirty.map((f) => `<li>${esc(f)}</li>`).join('')}${more > 0 ? `<li>and ${more} more</li>` : ''}</ul>` : ''}`;
}

function reviewWorkerHtml(state: PanelState, workId: string, review: WorkReview, w: ReviewWorker): string {
  const status = workerStatus({ execution: w.execution as WorkerExecution, certainty: w.certainty as Certainty });
  const other = (id: string) => {
    const x = review.workers.find((y) => y.workerId === id);
    return x ? `attempt ${x.attempt}` : id;
  };
  const history = [w.retryOf ? `retry of ${other(w.retryOf)}` : '', w.retriedBy ? `replaced by ${other(w.retriedBy)}` : ''].filter(Boolean).join(', ');
  return `<li class="wp-card">
    <div class="wp-name">${esc(nameOf(w))} <span class="wp-dim">attempt ${w.attempt}${history ? ` · ${esc(history)}` : ''}</span></div>
    <div class="wp-line"><span class="wp-status wp-tone-${status.tone}">${esc(status.text)}</span><span class="wp-dim">${esc(INTEGRATION_WORDS[w.integration as keyof typeof INTEGRATION_WORDS] ?? w.integration)}</span></div>
    ${w.branch ? branchHtml(w.branch) : '<div class="wp-line wp-dim">No branch.</div>'}
    ${w.reports.length ? `<div class="wp-line wp-dim">Its report (its own claim):</div><div class="wp-pre wp-clamp">${esc(w.reports[w.reports.length - 1].summary)}</div>` : '<div class="wp-line wp-dim">No report from it.</div>'}
    <div class="wp-actions"><button type="button" class="wp-btn" data-wp-inspect="${esc(w.workerId)}" data-work="${esc(workId)}" data-fk="worker:${esc(w.workerId)}">Open worker</button></div>
  </li>`;
}

/** One work item: its outcome, checks, attempts and branches, and *Cancel item*. */
export function reviewHtml(state: PanelState, work: PanelWork): string {
  const review = reviewOf(state, work.id);
  const v = review?.value;
  const bar = `<div class="wp-actions"><button type="button" class="wp-btn" data-wp="reread" data-fk="reread"${review?.loading ? ' disabled' : ''}>Refresh</button><span class="wp-dim">${review?.loading ? 'Loading…' : review?.fetchedAt ? `read ${esc(ageLabel(state.now - review.fetchedAt))}` : ''}</span></div>`;
  const head = `<h3 class="wp-title" tabindex="-1" data-fk="inspect-title">${esc(work.title)}</h3>
    ${work.objective !== work.title ? `<div class="wp-pre wp-dim">${esc(work.objective)}</div>` : ''}${bar}`;
  if (!v) return `${head}${reviewNote(review)}`;
  const o = v.outcome;
  const yes = (label: string, on: boolean, tone: string) => `<dt>${label}</dt><dd>${on ? `<span class="wp-status wp-tone-${tone}">Yes</span>` : 'No'}</dd>`;
  const confirm = state.confirm?.kind === 'cancel' && state.confirm.workId === work.id ? state.confirm : undefined;
  const free = !itemWaiting(state, work.id);
  const running = v.workers.filter((w) => BUSY_EXECUTIONS.has(w.execution as WorkerExecution));
  const cancel = confirm
    ? `<div class="wp-confirm" role="group" aria-label="Cancel item">
        <p>Cancel “${esc(work.title)}”? ${running.length ? `Stops ${esc(running.map(nameOf).join(', '))}.` : 'No worker is running.'} No new attempt or message is accepted. No worktree or branch is removed.</p>
        <div class="wp-actions">${actButton('confirm', 'Cancel item', work.id, undefined, free && v.canCancel.ok, 'wp-danger')}<button type="button" class="wp-btn" data-wp="dismiss-confirm" data-fk="keep">Keep it</button></div>
      </div>`
    : `<div class="wp-actions">${actButton('cancel', 'Cancel item…', work.id, undefined, free && v.canCancel.ok)}</div>${reasonsHtml([['Cancel', v.canCancel]])}`;
  return `${head}
    ${review?.error ? `<p class="wp-note">${esc(review.error)}</p>` : ''}
    <h4 class="wp-sub">Outcome</h4>
    <dl class="wp-outcome">${yes('Failed', o.failed, 'bad')}${yes('Partial', o.partial, 'ask')}${yes('Verified', o.verified, 'busy')}${yes('Merged', o.merged, 'busy')}</dl>
    <h4 class="wp-sub">Checks on record</h4>
    ${v.checks.length ? `<ul class="wp-checks">${[...v.checks].reverse().map((c) => reviewCheckHtml(state, c)).join('')}</ul>` : '<p class="wp-dim">None recorded.</p>'}
    <h4 class="wp-sub">Not shown yet</h4>
    ${v.missing.length ? `<ul class="wp-missing">${v.missing.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : '<p class="wp-dim">Nothing missing.</p>'}
    <h4 class="wp-sub">Attempts</h4>
    ${v.workers.length ? `<ul class="wp-workers">${v.workers.map((w) => reviewWorkerHtml(state, work.id, v, w)).join('')}</ul>` : '<p class="wp-dim">No worker yet.</p>'}
    ${cancel}
    ${resultHtml(state, actionKey(work.id))}`;
}
