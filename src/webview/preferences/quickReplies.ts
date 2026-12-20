/**
 * Preferences → Conversations → Quick replies (#231): the chips above the conversation's
 * message box. Each is a label and the message it sends, optionally only in some projects:
 * in a git checkout, or where a file exists (e.g. `ProjectSettings/ProjectVersion.txt` for
 * Unity). Edited as a draft and saved whole; the host checks it again before it writes.
 */
import type { PreferencesToHost } from '../../shared/preferences';
import { MAX_QUICK_REPLIES, MAX_REPLY_LABEL, MAX_REPLY_TEXT, type QuickReply } from '../../shared/replyShortcuts';

export const QUICK_REPLIES_GROUP = 'Conversations';

type Condition = 'always' | 'git' | 'file';
interface DraftRow {
  label: string;
  text: string;
  condition: Condition;
  /** The file, when `condition` is `file`. */
  path: string;
}

let stored: QuickReply[] = [];
let draft: DraftRow[] = [];
let dirty = false;
let error: string | undefined;
let container: HTMLElement | undefined;
let errorLine: HTMLElement | undefined;
let saveBtn: HTMLButtonElement | undefined;
let post: ((message: PreferencesToHost) => void) | undefined;

function rowOf(r: QuickReply): DraftRow {
  const file = r.when?.projectHas?.[0];
  return { label: r.label, text: r.text, condition: file ? 'file' : r.when?.git ? 'git' : 'always', path: file ?? '' };
}

function replyOf(r: DraftRow): QuickReply {
  const out: QuickReply = { label: r.label.trim(), text: r.text.trim() };
  if (r.condition === 'git') out.when = { git: true };
  if (r.condition === 'file' && r.path.trim()) out.when = { projectHas: [r.path.trim()] };
  return out;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function createQuickRepliesBlock(send: (message: PreferencesToHost) => void): HTMLElement {
  post = send;
  const block = el('div', 'pf-row pf-devices pf-quickreplies');
  const head = el('div', 'pf-head');
  head.append(el('span', 'pf-label', 'Quick replies'));
  const desc = el(
    'p',
    'pf-desc',
    'Chips above the message box that send a reply you type often, in one click (Alt-click, or a long press, puts it in the box to edit first). ' +
      'A chip can show only in a git checkout, or only where a file exists in the session’s folder. ' +
      'Agents can also offer buttons of their own for a turn, with aw offer.',
  );
  const line = el('p', 'pf-desc pf-grant-error');
  line.setAttribute('role', 'alert');
  line.hidden = true;
  const list = el('div', 'pf-devicelist');
  const actions = el('div', 'pf-actionrow pf-qr-actions');
  const add = el('button', 'pf-action', 'Add chip');
  add.type = 'button';
  add.addEventListener('click', () => {
    if (draft.length >= MAX_QUICK_REPLIES) return;
    draft.push({ label: '', text: '', condition: 'always', path: '' });
    dirty = true;
    draw();
    (container?.querySelector('.pf-qr-row:last-child input') as HTMLInputElement | null)?.focus();
  });
  const save = el('button', 'pf-action primary', 'Save');
  save.type = 'button';
  save.addEventListener('click', () => {
    post?.({ type: 'quickReplies', replies: draft.map(replyOf) });
    dirty = false;
    draw();
  });
  const revert = el('button', 'pf-action', 'Restore defaults');
  revert.type = 'button';
  revert.addEventListener('click', () => {
    dirty = false;
    post?.({ type: 'quickReplies', replies: 'default' });
  });
  actions.append(add, save, revert);
  block.append(head, desc, line, list, actions);
  container = list;
  errorLine = line;
  saveBtn = save;
  draw();
  return block;
}

export function setQuickReplies(next: QuickReply[], refused?: string): void {
  stored = next;
  error = refused;
  // A push while editing (another browser saved) does not throw the draft away; a refusal keeps it too.
  if (!dirty) draft = stored.map(rowOf);
  draw();
}

function valid(r: DraftRow): boolean {
  const label = r.label.trim();
  const text = r.text.trim();
  if (!label || label.length > MAX_REPLY_LABEL || !text || text.length > MAX_REPLY_TEXT) return false;
  if (r.condition === 'file') {
    const p = r.path.trim();
    if (!p || p.startsWith('/') || p.startsWith('~') || p.split('/').includes('..')) return false;
  }
  return true;
}

function draw(): void {
  const list = container;
  if (!list) return;
  if (errorLine) {
    errorLine.textContent = error ?? '';
    errorLine.hidden = !error;
  }
  if (saveBtn) saveBtn.disabled = !dirty || !draft.every(valid);
  list.textContent = '';
  if (draft.length === 0) {
    list.appendChild(el('p', 'pf-desc', 'No chips. Add one, or restore the defaults.'));
    return;
  }
  draft.forEach((r, i) => {
    const row = el('div', 'pf-device pf-qr-row');
    const fields = el('div', 'pf-qr-fields');
    const label = el('input', 'pf-input pf-qr-label');
    label.placeholder = 'Label';
    label.maxLength = MAX_REPLY_LABEL;
    label.value = r.label;
    label.setAttribute('aria-label', 'Chip label');
    const text = el('input', 'pf-input pf-qr-text');
    text.placeholder = 'Message it sends';
    text.maxLength = MAX_REPLY_TEXT;
    text.value = r.text;
    text.setAttribute('aria-label', 'Message the chip sends');
    const cond = el('select', 'pf-input pf-select pf-qr-cond');
    cond.setAttribute('aria-label', 'Where the chip shows');
    for (const [value, name] of [
      ['always', 'Every conversation'],
      ['git', 'In a git checkout'],
      ['file', 'Where this file exists:'],
    ] as const) {
      const o = el('option', undefined, name);
      o.value = value;
      cond.appendChild(o);
    }
    cond.value = r.condition;
    const file = el('input', 'pf-input pf-qr-path');
    file.placeholder = 'ProjectSettings/ProjectVersion.txt';
    file.value = r.path;
    file.hidden = r.condition !== 'file';
    file.setAttribute('aria-label', 'File that must exist, relative to the session folder');
    const changed = () => {
      dirty = true;
      if (saveBtn) saveBtn.disabled = !draft.every(valid);
    };
    label.addEventListener('input', () => { r.label = label.value; changed(); });
    text.addEventListener('input', () => { r.text = text.value; changed(); });
    file.addEventListener('input', () => { r.path = file.value; changed(); });
    cond.addEventListener('change', () => {
      r.condition = cond.value as Condition;
      file.hidden = r.condition !== 'file';
      changed();
    });
    const where = el('div', 'pf-qr-where');
    where.append(cond, file);
    fields.append(label, text, where);
    const buttons = el('div', 'pf-qr-buttons');
    const mk = (glyph: string, title: string, disabled: boolean, act: () => void) => {
      const b = el('button', 'pf-action pf-qr-btn', glyph);
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-label', title);
      b.disabled = disabled;
      b.addEventListener('click', () => {
        act();
        dirty = true;
        draw();
      });
      return b;
    };
    buttons.append(
      mk('↑', 'Move up', i === 0, () => draft.splice(i - 1, 0, ...draft.splice(i, 1))),
      mk('↓', 'Move down', i === draft.length - 1, () => draft.splice(i + 1, 0, ...draft.splice(i, 1))),
      mk('×', 'Remove', false, () => draft.splice(i, 1)),
    );
    row.append(fields, buttons);
    list.appendChild(row);
  });
}
