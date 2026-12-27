/**
 * Work cards and the activity strip of a project agent's conversation (#253). A live overlay: the
 * cards are nodes of this pane between the transcript's blocks, never blocks themselves, and no
 * provider text is touched. The daemon sends the facts (`workCards`); the words are
 * `shared/workCards.ts`.
 *
 * Nothing here takes focus, notifies, counts towards attention or sends anything to a provider. An
 * update keeps the reader where they were. A prompt is answered through approvals, in the Inbox or
 * the worker's conversation: there is no button for it here.
 *
 * Built with the DOM API and classes: no inline styles.
 */
import {
  anchorIndex,
  batchFeed,
  headline,
  isSettled,
  phaseOf,
  reportOf,
  workerName,
  type AnchorBlock,
  type FeedEntry,
  type WorkCardsData,
} from '../../shared/workCards';
import { formatAge } from '../../shared/model';
import { DECISION_WORDS, INTEGRATION_WORDS, SOURCE_WORDS, VERIFICATION_WORDS, milestoneWords, workerStatus, type PanelWork, type PanelWorker } from '../../shared/workPanel';
import { requestWorkInspect } from '../common/shellBus';

export interface WorkCardsDeps {
  /** The activity strip, above the transcript. */
  strip: HTMLElement;
  /** The transcript's top-level nodes, and what scrolls them. */
  blocks: HTMLElement;
  scroller: HTMLElement;
  /** When the block with this id was said, and whether it is the user's. */
  blockAt(id: string): AnchorBlock | undefined;
  /** The pane is following the end of the conversation. */
  following(): boolean;
  follow(): void;
}

export interface WorkCards {
  set(data: WorkCardsData | undefined): void;
  /** Whether the conversation shown is the agent's current one. */
  setCurrent(current: boolean): void;
  /** The transcript gained or lost nodes: put the cards back where they belong. */
  place(): void;
  /** Another conversation: its cards come with its own data. */
  reset(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

const ago = (at: number) => `${formatAge(Date.now(), at)} ago`;

export function createWorkCards(deps: WorkCardsDeps): WorkCards {
  let data: WorkCardsData | undefined;
  let current = true;
  /** Cards in the transcript, by the id of their first assignment. */
  const cards = new Map<string, { node: HTMLElement; sig: string }>();
  /** `<details>` the user opened. */
  const open = new Set<string>();
  let stripOpen = false;
  let stripDrawn = '';
  /** Why the last *Inspect* did nothing, by worker. */
  const notes = new Map<string, string>();

  // ---- links ----

  function conversationLink(key: string, label: string, fk: string): HTMLAnchorElement {
    const a = el('a', 'wc-link', label);
    a.href = `#/c/${encodeURIComponent(key)}`;
    // Another tab: the project agent's chat stays where it is.
    a.target = '_blank';
    a.rel = 'noopener';
    a.dataset.fk = fk;
    return a;
  }

  function inspectButton(work: PanelWork, w: PanelWorker): HTMLButtonElement {
    const b = el('button', 'wc-link', 'Inspect');
    b.type = 'button';
    b.title = 'Show this worker in the work panel';
    b.dataset.fk = `inspect:${w.workerId}`;
    b.addEventListener('click', () => {
      notes.delete(w.workerId);
      void requestWorkInspect({ workId: work.id, workerId: w.workerId }).then((shown) => {
        if (shown) return;
        notes.set(w.workerId, 'The work panel does not list it here. Open its conversation instead.');
        render();
      });
    });
    return b;
  }

  function details(id: string, summary: string, body: Node[], cls = ''): HTMLDetailsElement {
    const d = el('details', `wc-details ${cls}`);
    d.open = open.has(id);
    const s = el('summary', undefined, summary);
    s.dataset.fk = `sum:${id}`;
    d.append(s, ...body);
    d.addEventListener('toggle', () => {
      if (d.open) open.add(id);
      else open.delete(id);
    });
    return d;
  }

  // ---- one assignment ----

  function workerLine(work: PanelWork, w: PanelWorker): HTMLElement {
    const li = el('li', 'wc-worker');
    const top = el('div', 'wc-line');
    const status = workerStatus(w);
    top.append(el('span', 'wc-name', workerName(w)), el('span', `wc-tone-${status.tone}`, status.text));
    if (w.attempt > 1) top.append(el('span', 'wc-dim', `attempt ${w.attempt}`));
    if (data?.retried.includes(w.workerId)) top.append(el('span', 'wc-dim', 'retried'));
    li.append(top);
    const m = w.milestone;
    if (m) li.append(el('div', 'wc-dim wc-clamp', `${milestoneWords(m)} · ${ago(m.at)}`));
    const links = el('div', 'wc-actions');
    if (status.tone === 'ask') {
      if (w.key) links.append(conversationLink(w.key, 'Answer in its conversation ↗', `answer:${w.workerId}`));
      const inbox = el('a', 'wc-link', 'Inbox');
      inbox.href = '#/inbox';
      inbox.dataset.fk = `inbox:${w.workerId}`;
      links.append(inbox);
    } else if (w.key) links.append(conversationLink(w.key, 'Conversation ↗', `open:${w.workerId}`));
    links.append(inspectButton(work, w));
    li.append(links);
    const note = notes.get(w.workerId);
    if (note) li.append(el('div', 'wc-dim', note));
    return li;
  }

  function assignment(work: PanelWork): HTMLElement {
    const retried = new Set(data?.retried);
    const settled = isSettled(work, retried);
    const box = el('section', 'wc-item');
    box.append(el('h4', 'wc-title', work.title));
    box.append(el('div', 'wc-dim', [headline([work], retried), VERIFICATION_WORDS[work.verification], INTEGRATION_WORDS[work.integration]].join(' · ')));
    for (const d of work.openDecisions) {
      box.append(el('div', 'wc-tone-ask wc-clamp', `${DECISION_WORDS[d.kind]} needed${d.summary ? `: ${d.summary}` : ''}`));
    }
    if (work.workers.length) {
      const list = el('ul', 'wc-workers');
      list.append(...work.workers.map((w) => workerLine(work, w)));
      box.append(list);
    } else box.append(el('div', 'wc-dim', 'No worker yet.'));
    if (settled) {
      const body: Node[] = [];
      for (const w of work.workers) {
        if (w.report) body.push(el('div', 'wc-quote', `${workerName(w)}’s own claim: ${w.report.summary}`));
      }
      if (work.checks.length) {
        const list = el('ul', 'wc-lines');
        list.append(
          ...[...work.checks].reverse().map((c) => {
            const result = c.result === 'none' ? 'Note' : c.result === 'passed' ? 'Passed' : 'Failed';
            return el('li', c.result === 'failed' ? 'wc-tone-bad' : undefined, `${result} · ${SOURCE_WORDS[c.source]}${c.outdated ? ' · before the latest changes' : ''}: ${c.summary}`);
          }),
        );
        body.push(list);
      } else body.push(el('div', 'wc-dim', 'No checks recorded.'));
      box.append(details(`item:${work.id}`, 'Result and evidence', body));
    }
    return box;
  }

  // ---- one card: what was delegated in one turn ----

  function reportSection(items: PanelWork[], id: string): HTMLElement {
    const r = reportOf(items, new Set(data?.retried));
    const box = el('div', 'wc-report');
    const unseen = items.some((i) => i.workers.some((w) => w.certainty === 'unknown'));
    box.append(el('div', 'wc-report-head', `${unseen ? 'Report (incomplete)' : 'Report'} · ${r.verified}`));
    const part = (key: string, label: string, lines: string[], cls = '') => {
      if (!lines.length) return;
      const list = el('ul', 'wc-lines');
      list.append(...lines.map((l) => el('li', undefined, l)));
      // What went wrong and what is not known are shown; the rest opens on request.
      if (key === 'fail' || key === 'unknown') box.append(el('div', `wc-label ${cls}`, label), list);
      else box.append(details(`${key}:${id}`, `${label} (${lines.length})`, [list]));
    };
    part('fail', 'Failures', r.failures, 'wc-tone-bad');
    part('unknown', 'Unknown', r.unknowns, 'wc-tone-unknown');
    part('open', 'Still open', r.remaining);
    part('evidence', 'Evidence', r.evidence);
    return box;
  }

  function cardBody(items: PanelWork[]): Node[] {
    const retried = new Set(data?.retried);
    const settled = items.every((i) => isSettled(i, retried));
    const head = el('div', 'wc-head');
    const needs = items.some((i) => phaseOf(i, retried) === 'needs-you');
    head.append(el('span', 'wc-tag', 'Work · live'), el('span', `wc-headline${needs ? ' wc-tone-ask' : ''}`, headline(items, retried)));
    return [head, ...(settled ? [reportSection(items, items[0].id)] : []), ...items.map(assignment)];
  }

  function newCard(): HTMLElement {
    const node = el('article', 'wc-card');
    node.setAttribute('aria-label', 'Delegated work, updated live by Agent Wrangler');
    return node;
  }

  /** Redraw a card only when what it says changes; focus inside it is kept. */
  function fill(node: HTMLElement, items: PanelWork[]): void {
    const active = node.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.fk : undefined;
    node.replaceChildren(...cardBody(items));
    if (active) node.querySelector<HTMLElement>(`[data-fk="${CSS.escape(active)}"]`)?.focus({ preventScroll: true });
  }

  const signature = (items: PanelWork[]): string => JSON.stringify([items, items.map((i) => i.workers.map((w) => [data?.retried.includes(w.workerId), notes.get(w.workerId)]))]);

  // ---- placing ----

  /** The transcript's own nodes, each with when it was said. A group of tool work has its first block's. */
  function anchors(): { node: HTMLElement; block: AnchorBlock }[] {
    const out: { node: HTMLElement; block: AnchorBlock }[] = [];
    for (const node of Array.from(deps.blocks.children) as HTMLElement[]) {
      if (node.classList.contains('wc-card')) continue;
      const id = node.dataset.id ?? node.querySelector<HTMLElement>('[data-id]')?.dataset.id;
      out.push({ node, block: (id ? deps.blockAt(id) : undefined) ?? { user: false } });
    }
    return out;
  }

  /** Each assignment by the transcript node its card goes before (`null`: the end). */
  function grouped(): { groups: Map<HTMLElement | null, PanelWork[]>; elsewhere: PanelWork[] } {
    const nodes = anchors();
    const blocks = nodes.map((n) => n.block);
    const groups = new Map<HTMLElement | null, PanelWork[]>();
    const elsewhere: PanelWork[] = [];
    for (const item of [...(data?.items ?? [])].sort((a, b) => a.createdAt - b.createdAt)) {
      const at = anchorIndex(blocks, item.createdAt, current);
      if (at === undefined) {
        elsewhere.push(item);
        continue;
      }
      const before = nodes[at]?.node ?? null;
      groups.set(before, [...(groups.get(before) ?? []), item]);
    }
    return { groups, elsewhere };
  }

  /** Change the transcript's height without moving what is being read. */
  function steady(change: () => void): void {
    const following = deps.following();
    const top = deps.scroller.getBoundingClientRect().top;
    const held = following ? undefined : (Array.from(deps.blocks.children) as HTMLElement[]).find((n) => !n.classList.contains('wc-card') && n.getBoundingClientRect().bottom > top);
    const was = held?.getBoundingClientRect().top;
    change();
    if (following) deps.follow();
    // Zero when the browser's own scroll anchoring has already done it.
    else if (held && was !== undefined) deps.scroller.scrollTop += held.getBoundingClientRect().top - was;
  }

  function render(): void {
    const { groups, elsewhere } = grouped();
    const wanted = new Map([...groups].map(([before, items]) => [items[0].id, { before, items }]));
    const stale = [...cards.keys()].filter((id) => !wanted.has(id));
    const changed = [...wanted].filter(([id, w]) => {
      const card = cards.get(id);
      return !card || card.sig !== signature(w.items) || card.node.parentElement !== deps.blocks || card.node.nextElementSibling !== w.before;
    });
    if (stale.length || changed.length) {
      steady(() => {
        for (const id of stale) {
          cards.get(id)!.node.remove();
          cards.delete(id);
        }
        for (const [id, { before, items }] of changed) {
          const card = cards.get(id) ?? { node: newCard(), sig: '' };
          cards.set(id, card);
          const sig = signature(items);
          if (card.sig !== sig) {
            fill(card.node, items);
            card.sig = sig;
          }
          if (card.node.parentElement !== deps.blocks || card.node.nextElementSibling !== before) {
            const focused = card.node.contains(document.activeElement) ? (document.activeElement as HTMLElement) : undefined;
            deps.blocks.insertBefore(card.node, before);
            focused?.focus({ preventScroll: true });
          }
        }
      });
    }
    renderStrip(elsewhere);
  }

  // ---- the activity strip ----

  function feedLine(e: FeedEntry): HTMLElement {
    const li = el('li', 'wc-event');
    const line = el('div', 'wc-line');
    line.append(el('span', 'wc-name', e.subject), el('span', `wc-tone-${e.tone}`, e.text), el('span', 'wc-dim', ago(e.at)));
    li.append(line);
    if (e.quote) li.append(el('div', 'wc-quote wc-clamp', e.quote));
    return li;
  }

  function renderStrip(elsewhere: PanelWork[]): void {
    const root = deps.strip;
    const feed = data?.feed ?? [];
    root.hidden = !data || (feed.length === 0 && elsewhere.length === 0);
    if (root.hidden) {
      root.replaceChildren();
      stripDrawn = '';
      return;
    }
    const sig = JSON.stringify([feed, elsewhere, data?.older, stripOpen, [...notes]]);
    if (sig === stripDrawn) return;
    stripDrawn = sig;
    const active = root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.fk : undefined;
    const top = root.querySelector('.wc-panel')?.scrollTop ?? 0;

    const head = el('button', 'wc-strip-head');
    head.type = 'button';
    head.dataset.fk = 'activity';
    head.setAttribute('aria-expanded', String(stripOpen));
    const latest = feed.find((e) => !e.routine) ?? feed[0];
    head.append(el('span', 'wc-strip-title', `${stripOpen ? '▾' : '▸'} Activity`));
    head.append(el('span', 'wc-strip-latest', latest ? `${latest.subject}: ${latest.text} · ${ago(latest.at)}` : 'Earlier work'));
    head.addEventListener('click', () => {
      stripOpen = !stripOpen;
      steady(() => render());
    });
    root.replaceChildren(head);

    if (stripOpen) {
      const panel = el('div', 'wc-panel');
      const list = el('ul', 'wc-feed');
      for (const row of batchFeed(feed)) {
        if ('entry' in row) list.append(feedLine(row.entry));
        else {
          const li = el('li', 'wc-event');
          const inner = el('ul', 'wc-feed');
          inner.append(...row.batch.map(feedLine));
          li.append(details(`batch:${row.batch[row.batch.length - 1].id}`, `${row.batch.length} routine updates · ${ago(row.batch[0].at)}`, [inner]));
          list.append(li);
        }
      }
      panel.append(list);
      // Work this transcript has no place for: filed earlier, or above what is loaded.
      const card = (items: PanelWork[]) => {
        const node = newCard();
        fill(node, items);
        return node;
      };
      const stillOpen = elsewhere.filter((i) => !i.closed);
      const closed = elsewhere.filter((i) => i.closed).reverse();
      if (stillOpen.length) panel.append(details('elsewhere', `Open work from earlier (${stillOpen.length})`, stillOpen.map((i) => card([i]))));
      if (closed.length || data?.older) {
        const body: Node[] = closed.map((i) => card([i]));
        if (data?.older) body.push(el('div', 'wc-dim', `${data.older} older closed item${data.older === 1 ? '' : 's'} not shown.`));
        panel.append(details('archived', `Archived (${closed.length + (data?.older ?? 0)})`, body));
      }
      root.append(panel);
      panel.scrollTop = top;
    }
    if (active) root.querySelector<HTMLElement>(`[data-fk="${CSS.escape(active)}"]`)?.focus({ preventScroll: true });
  }

  // Ages move on without a message.
  window.setInterval(() => {
    if (document.hidden || !data) return;
    stripDrawn = '';
    for (const c of cards.values()) c.sig = '';
    render();
  }, 60_000);

  return {
    set(next) {
      if (next?.agentId !== data?.agentId) {
        open.clear();
        notes.clear();
        stripOpen = false;
      }
      data = next;
      render();
    },
    setCurrent(next) {
      if (next === current) return;
      current = next;
      if (data) render();
    },
    place() {
      if (data) render();
    },
    reset() {
      for (const c of cards.values()) c.node.remove();
      cards.clear();
      data = undefined;
      stripDrawn = '';
      deps.strip.hidden = true;
      deps.strip.replaceChildren();
    },
  };
}
