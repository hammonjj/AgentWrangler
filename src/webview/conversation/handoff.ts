/**
 * The handoff card (#208, triage inbox S6, `docs/plans/triage-inbox.md` §5.2), pinned above the
 * transcript while the session is the person's turn: what the turn did, what it needs, the
 * evidence, and *Mark reviewed → next*, *Open diff*, *Snooze 1h* and *Ticket done*.
 *
 * What it says and offers is decided in `shared/handoff.ts`; this only draws it. Every action
 * goes through the table (`requestSessionAction`), so it is the row menu's and the ×'s own path
 * to the daemon, with the same authorisation and confirm rule. Text from the digest is set with
 * `textContent`, never parsed as HTML, and never leaves the page in a record.
 */
import { handoffMenuItems, handoffRenderKey, handoffTurnId, handoffView, type HandoffMenuItem, type HandoffView } from '../../shared/handoff';
import type { SessionDTO } from '../../shared/model';
import { snoozeUntilFor, type ReadState } from '../../shared/readState';
import { noteHandoffShown, noteInboxAction } from '../common/attentionCause';
import { requestInboxNext, requestSessionAction, type SessionActionRequest } from '../common/shellBus';

export interface HandoffDeps {
  /** Open a file in the file viewer (the pane's `openFile`). */
  openFile(path: string): void;
  /** *Show the rest*: bring the last reply into view. */
  showRest(): void;
  /** The turn's patch from the blocks the pane holds (`turnPatchOf`); empty when none. */
  turnPatch(): string;
  /** Show the patch in the file viewer's diff view. */
  showPatch(title: string, patch: string): void;
  /** A one-line note in the conversation, for an action that could not be done. */
  note(text: string): void;
  /** The pane is in its compact form (a phone): the card opens folded, so it leaves the transcript room. */
  compact?(): boolean;
}

export interface HandoffCard {
  /** The pane's session changed or was updated; undefined when it shows none. */
  set(session: SessionDTO | undefined): void;
}

/** A clicked read change waits this long for the daemon's answer before the card forgets it. */
const PENDING_MS = 10_000;
/** The headline's "N ago" is redrawn this often while the card shows. */
const TICK_MS = 30_000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** `key`: the Inbox shortcut that does the same (#209), shown on the button (hidden on touch and narrow). */
function btn(label: string, className: string, title: string, onClick: () => void, key?: string, fk?: string): HTMLButtonElement {
  const b = el('button', `ibtn ${className}`, label);
  b.type = 'button';
  // What the focus comes back to after a rebuild (`render`).
  if (fk) b.dataset.fk = fk;
  b.title = key ? `${title} (${key})` : title;
  if (key) {
    const k = el('kbd', undefined, key);
    k.setAttribute('aria-hidden', 'true');
    b.appendChild(k);
    b.setAttribute('aria-keyshortcuts', key);
  }
  b.addEventListener('click', onClick);
  return b;
}

export function createHandoffCard(root: HTMLElement, deps: HandoffDeps): HandoffCard {
  let session: SessionDTO | undefined;
  /** Turns whose `handoff.shown` this tab has written: once per turn, not per redraw. */
  const shown = new Set<string>();
  /** The person folded or unfolded this turn's card. Otherwise unread is open and the rest folded. */
  const folds = new Map<string, boolean>();
  /** A read change clicked here, shown at once until the daemon's snapshot agrees or it times out. */
  let pending: { turn: string; read: ReadState; at: number } | undefined;
  let menuOpen = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** `handoffRenderKey` of what the card's DOM shows now: unchanged, only the age is updated. */
  let lastKey: string | undefined;

  const closeMenu = (e: Event) => {
    const target = e.target as Node;
    if (!menuOpen || root.querySelector('.handoff-menuwrap')?.contains(target) || root.querySelector('.handoff-menu')?.contains(target)) return;
    menuOpen = false;
    render();
  };
  document.addEventListener('click', closeMenu, true);
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menuOpen) {
      menuOpen = false;
      render();
      (root.querySelector('.handoff-more') as HTMLButtonElement | null)?.focus();
    }
  });

  function act(r: Omit<SessionActionRequest, 'key'>, record?: 'review' | 'snooze' | 'close' | 'park', optimistic?: ReadState): boolean {
    const s = session;
    if (!s) return false;
    if (!requestSessionAction({ key: s.key, ...r })) {
      deps.note('This action needs the session table, which is not on this page.');
      return false;
    }
    if (record) noteInboxAction(s.key, record, 'handoff');
    if (optimistic) pending = { turn: handoffTurnId(s), read: optimistic, at: Date.now() };
    menuOpen = false;
    render();
    return true;
  }

  function review(next: boolean): void {
    const s = session;
    if (!s) return;
    if (!act({ action: 'markReviewed', by: 'button' }, 'review', 'reviewed')) return;
    // S7 opens the next item from here; until it exists, nothing handles this and the card
    // stays, reviewed.
    if (next) requestInboxNext({ via: 'after-review', from: s.key });
  }

  function snooze(choice: '1h' | '3h' | 'tomorrow'): void {
    act({ action: 'snooze', until: snoozeUntilFor(choice, Date.now()), by: 'button' }, 'snooze', 'snoozed');
  }

  function menuItem(item: HandoffMenuItem): void {
    if (item.snooze) snooze(item.snooze);
    else if (item.id === 'mark-unread') act({ action: 'markUnread', by: 'button' }, undefined, 'unread');
    else if (item.id === 'mark-reviewed') review(false);
    // Parking (#210) marks it reviewed too, so the card shows reviewed until it leaves.
    else if (item.id === 'park') act({ action: 'park', by: 'button' }, 'park', 'reviewed');
  }

  function openDiff(v: HandoffView): void {
    const patch = deps.turnPatch();
    if (!patch) {
      deps.note(
        v.files && v.files.count > 0
          ? "This turn's edits are not in the part of the conversation loaded here. Open the files from Evidence instead."
          : 'This turn changed no files.',
      );
      return;
    }
    deps.showPatch(`Changes in the last turn${v.files ? ` · ${v.files.count} file${v.files.count === 1 ? '' : 's'}` : ''}`, patch);
  }

  function column(label: string, body: HTMLElement[]): HTMLElement {
    const col = el('div', 'handoff-col');
    col.append(el('div', 'handoff-label', label), ...body);
    return col;
  }

  function render(): void {
    const s = session;
    const now = Date.now();
    let v = s ? handoffView(s, now) : undefined;
    if (!s || !v) {
      root.hidden = true;
      root.replaceChildren();
      if (timer) clearInterval(timer);
      timer = undefined;
      menuOpen = false;
      lastKey = undefined;
      return;
    }
    const turn = handoffTurnId(s);
    if (pending && (pending.turn !== turn || pending.read === v.read || now - pending.at > PENDING_MS)) pending = undefined;
    if (pending) v = handoffView({ ...s, read: pending.read, ...(pending.read === 'snoozed' ? {} : { snoozeUntil: undefined }) }, now) ?? v;

    if (!shown.has(turn)) {
      shown.add(turn);
      noteHandoffShown({ session: s.key, read: v.read, evidence: v.evidence });
    }
    if (!timer) timer = setInterval(render, TICK_MS);

    const folded = folds.get(turn) ?? (v.read !== 'unread' || deps.compact?.() === true);
    // Nothing but the clock moved (the tick, a snapshot that changed nothing here): update the
    // age in place. Rebuilding would drop the keyboard focus from the card's buttons.
    const key = handoffRenderKey(v, { turn, folded, menuOpen, parked: s.parked === true });
    if (key === lastKey && !root.hidden) {
      const age = root.querySelector('.handoff-head strong');
      if (age) age.textContent = v.headline;
      return;
    }
    lastKey = key;
    const active = document.activeElement;
    const focusFk = active instanceof HTMLElement && root.contains(active) ? active.closest<HTMLElement>('[data-fk]')?.dataset.fk : undefined;
    root.hidden = false;
    root.className = `handoff ${v.read}${folded ? ' folded' : ''}`;
    const parts: HTMLElement[] = [];

    // ---- head ----
    const head = el('div', 'handoff-head');
    if (v.read === 'unread') {
      const dot = el('span', 'handoff-dot');
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', 'Unread');
      head.appendChild(dot);
    }
    head.appendChild(el('strong', undefined, v.headline));
    head.appendChild(el('span', 'handoff-note', v.read === 'unread' ? `— ${v.headNote}` : `· ${v.headNote}`));
    const fold = el('button', 'handoff-fold', folded ? 'Show' : 'Hide');
    fold.type = 'button';
    fold.dataset.fk = 'handoff:fold';
    fold.setAttribute('aria-expanded', String(!folded));
    fold.title = folded ? 'Show what the turn did and its evidence' : 'Fold the card to one line';
    fold.addEventListener('click', () => {
      folds.set(turn, !folded);
      render();
    });
    head.appendChild(fold);
    parts.push(head);

    // ---- the three columns ----
    if (!folded) {
      const cols = el('div', 'handoff-cols');
      const did: HTMLElement[] = [];
      if (v.did) {
        const p = el('p', 'handoff-text', v.did.text);
        did.push(p);
        if (v.did.more) {
          const rest = el('button', 'handoff-link', 'Show the rest');
          rest.type = 'button';
          rest.dataset.fk = 'handoff:rest';
          rest.addEventListener('click', () => deps.showRest());
          did.push(rest);
        }
      } else did.push(el('p', 'handoff-text quiet', 'No summary for this turn. The reply is below.'));
      cols.appendChild(column('What it did', did));

      const needs = v.needs.map((line, i) => el('p', `handoff-text${i === 0 && v.waiting ? ' ask' : ''}`, line));
      cols.appendChild(column('What it needs from you', needs));

      const ev: HTMLElement[] = [];
      if (v.tests) ev.push(el('p', `handoff-ev ${v.tests.result}`, v.tests.text));
      if (v.files) {
        if (v.files.count === 0) ev.push(el('p', 'handoff-ev', 'No files changed'));
        else {
          ev.push(el('p', 'handoff-ev', `${v.files.count} file${v.files.count === 1 ? '' : 's'}${v.files.lines ? ` ${v.files.lines}` : ''}`));
          const list = el('ul', 'handoff-files');
          for (const f of v.files.list) {
            const li = el('li');
            const open = el('button', 'handoff-file', f.label);
            open.type = 'button';
            open.title = `Open ${f.label} in the file viewer`;
            open.addEventListener('click', () => deps.openFile(f.path));
            li.appendChild(open);
            list.appendChild(li);
          }
          if (v.files.more > 0) list.appendChild(el('li', 'handoff-more-files', `and ${v.files.more} more`));
          ev.push(list);
        }
      }
      if (v.checkout) ev.push(el('p', 'handoff-ev', v.checkout));
      if (v.usage) ev.push(el('p', 'handoff-ev', v.usage));
      if (ev.length === 0) ev.push(el('p', 'handoff-text quiet', 'Nothing recorded for this turn.'));
      cols.appendChild(column('Evidence', ev));
      parts.push(cols);
    }

    // ---- actions ----
    const actions = el('div', 'handoff-actions');
    if (v.read !== 'reviewed') {
      actions.appendChild(btn('Mark reviewed', 'primary', 'Mark this turn reviewed on every device and stay here', () => review(false), undefined, 'handoff:review'));
    }
    actions.appendChild(btn('Next', 'secondary', 'Open the next item: the oldest decision, else the oldest unread turn', () => requestInboxNext({ via: 'button' }), 'N', 'handoff:next'));
    const diff = btn('Open diff', 'secondary', "Show the turn's changes in the diff viewer", () => openDiff(v!), undefined, 'handoff:diff');
    if (v.files?.count === 0) {
      diff.disabled = true;
      diff.title = 'This turn changed no files';
    }
    actions.appendChild(diff);
    if (v.read === 'snoozed') actions.appendChild(btn('Unsnooze', 'secondary', 'Bring it back as unread now', () => act({ action: 'markUnread', by: 'button' }, undefined, 'unread'), undefined, 'handoff:snooze'));
    else actions.appendChild(btn('Snooze 1h', 'secondary', 'Put it off: it comes back unread in an hour', () => snooze('1h'), 'S', 'handoff:snooze'));

    const wrap = el('span', 'handoff-menuwrap');
    const more = btn('More', 'quiet handoff-more', 'More actions', () => {
      menuOpen = !menuOpen;
      render();
      if (menuOpen) (root.querySelector('.handoff-menu button') as HTMLButtonElement | null)?.focus();
    }, undefined, 'handoff:more');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', String(menuOpen));
    wrap.appendChild(more);
    actions.appendChild(wrap);
    actions.appendChild(el('span', 'spacer'));
    actions.appendChild(btn(v.close.label, 'secondary handoff-close', v.close.title, () => act({ action: v!.close.action }, 'close'), 'X', 'handoff:close'));
    parts.push(actions);
    // In the card's flow rather than floating: the card scrolls, and would clip a popup.
    if (menuOpen) {
      const menu = el('div', 'handoff-menu');
      menu.setAttribute('role', 'menu');
      for (const item of handoffMenuItems(v.read, s.parked === true)) {
        const b = el('button', 'handoff-menuitem', item.label);
        b.type = 'button';
        b.setAttribute('role', 'menuitem');
        if (item.title) b.title = item.title;
        b.addEventListener('click', () => menuItem(item));
        menu.appendChild(b);
      }
      parts.push(menu);
    }

    // Ids for the focus to come back to after a rebuild: by role, never by a label that toggles.
    let fileN = 0;
    let itemN = 0;
    for (const part of parts) {
      for (const b of part.querySelectorAll<HTMLButtonElement>('button')) {
        if (b.dataset.fk) continue;
        if (b.classList.contains('handoff-file')) b.dataset.fk = `handoff:file:${fileN++}`;
        else if (b.classList.contains('handoff-menuitem')) b.dataset.fk = `handoff:item:${itemN++}`;
      }
    }
    root.replaceChildren(...parts);
    if (focusFk) {
      const again = [...root.querySelectorAll<HTMLElement>('[data-fk]')].find((e) => e.dataset.fk === focusFk);
      again?.focus({ preventScroll: true });
    }
  }

  return {
    set(next) {
      if (next?.key !== session?.key) {
        menuOpen = false;
        pending = undefined;
      }
      session = next;
      render();
    },
  };
}
