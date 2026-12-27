/**
 * The agent header above a durable agent's conversation (#245): who it is and whether you can talk
 * now; under it, separately, what is going on in the background; and the two conversation controls,
 * *New conversation* and *History*.
 *
 * It never takes focus or scrolls on its own, and is redrawn only when what it says changes, so a
 * worker finishing cannot move the caret. Built with the DOM API and classes: no inline styles.
 */
import { availabilityText, workSummary, type AgentHeaderView, type LiveTurn } from '../../shared/agentHeader';
import { wakeText, type WakeOp, type WakeView } from '../../shared/agentWake';
import { formatAge } from '../../shared/model';
import { requestComposerFocus } from '../common/composerFocus';

export interface AgentHeaderStrip {
  /** Undefined: the conversation on screen is not a durable agent's. */
  set(header: AgentHeaderView | undefined): void;
  /** What the pane knows before the next snapshot: the turn it drives, and messages waiting. */
  turn(live: LiveTurn | undefined, queued: number): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * What the header's controls do. Opening a conversation is a message of this pane's; the other two
 * are the table's own (the Agents view sends them), so there is one path to each.
 */
export interface AgentHeaderActions {
  open(sessionKey: string): void;
  newConversation(agentId: string): void;
  makeCurrent(agentId: string, sessionKey: string): void;
  wake(agentId: string, op: WakeOp): void;
}

export function createAgentHeader(root: HTMLElement, actions: AgentHeaderActions): AgentHeaderStrip {
  let header: AgentHeaderView | undefined;
  let live: LiveTurn | undefined;
  let queued = 0;
  let open = false;
  let drawn = '';
  /** The shell's phone layout (`aw-phone`): a one-row header. */
  const onPhone = () => document.body.classList.contains('aw-phone');
  // A rotation changes which header this is; the shell sets the class on the same event.
  window.addEventListener('resize', () => requestAnimationFrame(() => render()));

  function button(key: string, label: string, title: string, run: () => void, className = 'hdrbtn'): HTMLButtonElement {
    const b = el('button', className, label);
    b.type = 'button';
    b.title = title;
    b.dataset.fk = key;
    b.addEventListener('click', run);
    return b;
  }

  function historyPanel(h: AgentHeaderView): HTMLElement {
    const panel = el('div', 'agh-history');
    panel.id = 'aghHistory';
    if (h.history.length === 0) panel.append(el('p', 'agh-note', 'No earlier conversations. New conversation keeps the current one here.'));
    else {
      const list = el('ul', 'agh-list');
      for (const item of h.history) {
        const li = el('li', 'agh-item');
        const known = item.title !== undefined;
        const when = item.lastActivityAt ?? item.linkedAt;
        li.append(el('span', 'agh-title', known ? item.title! : 'Not in the table any more'));
        if (when) li.append(el('span', 'agh-age', `${formatAge(Date.now(), when)} ago`));
        if (known) {
          li.append(
            button(`open:${item.key}`, 'Open', 'Read it here. The current conversation stays current.', () => {
              open = false;
              render();
              actions.open(item.key);
            }),
            button(`make:${item.key}`, 'Make current', `Typing to ${h.agentName} continues this conversation again; the current one moves here.`, () => {
              open = false;
              render();
              actions.makeCurrent(h.agentId, item.key);
            }),
          );
        }
        list.append(li);
      }
      panel.append(list);
    }
    const manage = el('a', 'agh-manage', 'Instructions and memory in Agents');
    manage.href = '#/agents';
    manage.dataset.fk = 'manage';
    panel.append(manage);
    if (onPhone()) {
      // What the phone's one-row header has no room for (#254).
      if (h.wake && !wakeText(h.wake)) panel.append(wakeRow(h, h.wake));
      panel.append(
        button('find', 'Find in conversation', 'Search this conversation', () => {
          open = false;
          render();
          document.getElementById('findtoggle')?.click();
        }),
      );
    }
    return panel;
  }

  /** Worker updates (#247): why they wait, and the controls for that; always the on/off switch. */
  function wakeRow(h: AgentHeaderView, view: WakeView): HTMLElement {
    const row = el('div', 'agh-wake');
    const text = wakeText(view);
    if (text) {
      const note = el('span', 'agh-wake-text', text);
      note.setAttribute('role', 'status');
      row.append(note);
    }
    const act = (op: WakeOp, label: string, title: string) => row.append(button(`wake:${op}`, label, title, () => actions.wake(h.agentId, op)));
    if (view.hold === 'chain-cap') act('resume', 'Resume', 'Allow automatic follow-ups again');
    if (view.unconfirmed > 0 || view.hold === 'send-failed' || view.hold === 'resume-failed') {
      act('retry', 'Send again', 'Send the update again. If the first copy arrived, the agent is told twice.');
      if (view.unconfirmed > 0 || view.hold === 'send-failed') act('dismiss', 'Dismiss', 'Do not send it. The work records keep the results.');
    }
    const toggle = button(
      'wake:toggle',
      `Follow-up: ${view.enabled ? 'on' : 'off'}`,
      view.enabled ? 'When workers report back, the agent is told and replies by itself. Press to turn that off.' : 'Press to have the agent follow up when workers report back.',
      () => actions.wake(h.agentId, view.enabled ? 'off' : 'on'),
    );
    toggle.setAttribute('aria-pressed', String(view.enabled));
    row.append(toggle);
    return row;
  }

  function render(): void {
    const h = header;
    root.hidden = !h;
    if (!h) {
      root.replaceChildren();
      drawn = '';
      return;
    }
    const state = availabilityText(h, live, queued);
    const work = workSummary(h.project, state.tone === 'busy');
    // Ages are left out of the signature: they are read when the panel is drawn.
    const signature = JSON.stringify([h, state, work, open, onPhone()]);
    if (signature === drawn) return;
    drawn = signature;
    const focused = root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.fk : undefined;

    const top = el('div', 'agh-top');
    const name = el('span', 'agh-name', h.agentName);
    name.title = h.role;
    const chip = el('span', `agh-state av-${state.tone}`, state.label);
    chip.setAttribute('role', 'status');
    const fresh = button('new', 'New', 'Start a new conversation: this one is kept in History, and nothing running is stopped.', () => {
      open = false;
      requestComposerFocus();
      actions.newConversation(h.agentId);
    });
    fresh.setAttribute('aria-label', 'New conversation');
    fresh.disabled = !h.currentKey;
    const history = button('history', `History ${h.history.length}`, 'Earlier conversations with this agent', () => {
      open = !open;
      render();
    });
    history.setAttribute('aria-expanded', String(open));
    history.setAttribute('aria-controls', 'aghHistory');
    top.append(name, chip, el('span', 'agh-grow'), fresh, history);

    const sub = el('div', 'agh-sub');
    sub.append(el('span', 'agh-project', h.project?.label ?? h.role));
    if (work) sub.append(el('span', `agh-work${work.needsYou ? ' asks' : ''}`, work.text));

    root.replaceChildren(top, sub);
    // On a phone the row is only for what needs saying or doing; the switch is in History.
    if (h.wake && (!onPhone() || wakeText(h.wake))) root.append(wakeRow(h, h.wake));
    if (h.shown === 'earlier') {
      const earlier = el('div', 'agh-earlier');
      earlier.append(el('span', undefined, 'Sending here continues this one, not the current conversation.'));
      if (h.currentKey) {
        const key = h.currentKey;
        earlier.append(button('current', 'Back to current', 'Show the current conversation', () => actions.open(key)));
      }
      root.append(earlier);
    }
    if (open) root.append(historyPanel(h));
    if (focused) root.querySelector<HTMLElement>(`[data-fk="${CSS.escape(focused)}"]`)?.focus();
  }

  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault();
    event.stopPropagation();
    open = false;
    render();
    root.querySelector<HTMLElement>('[data-fk="history"]')?.focus();
  });

  return {
    set(next) {
      if (next?.agentId !== header?.agentId) open = false;
      header = next;
      render();
    },
    turn(nextLive, nextQueued) {
      live = nextLive;
      queued = nextQueued;
      render();
    },
  };
}
