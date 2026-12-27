import { createBrowserDictation, isBrowserHost } from '../common/browserDictation';
import { renderDelegationOffer } from '../common/delegationOffer';
import './conversation.css';
import { fileUriToPath, fileUrisToPaths, mentionForPath } from '../../shared/attachments';
import type {
  AskState,
  ComposerState,
  ConvBlock,
  ConversationCapabilities,
  ImageAttachment,
  ModelChoice,
  PermissionModeName,
  QuestionView,
} from '../../shared/conversation';
import { decodedBytes, IMAGE_MEDIA_TYPES, MAX_IMAGE_BYTES } from '../../shared/conversation';
import { describeDictation, spliceDictation } from '../../shared/dictationText';
import { renderMarkdown as mdToHtml } from '../../shared/markdown';
import type { ConversationToHost, DashboardToHost, HostToConversation, HostToDashboard } from '../../shared/messages';
import { displayTitle, messageTimeTitle, STATUS_LABEL, type SessionDTO, type SessionStatus } from '../../shared/model';
import {
  assessmentChipTitle,
  assessmentRowTitle,
  attemptLine,
  CRITERION_GLYPH,
  diffStatText,
  escalationStepLine,
  policyChangeLine,
  reviewHeadText,
  routeChipText,
  routeChipTitle,
  routeIsLoud,
  routeModeMarker,
  taskStateLabel,
  TASK_ACTION_LABEL,
  TASK_STRIP_ACTIONS,
  type DelegationAction,
  type DelegationView,
  type TaskProposalView,
  type TaskView,
} from '../../shared/orchestration/taskView';
import { linkedWorkText, type LinkedWork, type WaitInfo } from '../../shared/orchestration/delegatedState';
import {
  certaintyMark,
  certaintyText,
  drillsToConversation,
  LINKED_PHASE_LABEL,
  linkedTone,
  outcomeFacts,
  waitReasonText,
} from '../../shared/orchestration/delegatedLabels';
import { resetsInText } from '../../shared/usage';
import { isRemoteHost, paneApi } from '../common/paneApi';
import { takeComposerDraft, takeComposerFocus } from '../common/composerFocus';
import { onSwitch } from '../common/conversationSwitch';
import { renderSideBySide } from '../common/sideBySide';
import { onUploadAck, uploadFile } from '../common/upload';
import { createDraftStore, type Draft } from '../common/drafts';
import { trackTouch } from '../common/phone';
import { CONV_NARROW_PX, isNarrowWidth } from '../../shared/phoneLayout';
import { announceConversation } from '../common/shellBus';
import { createMemoryStrip } from './agentMemory';
import { createAgentHeader } from './agentHeader';
import { createWorkCards } from './workCards';
import type { AgentHeaderView } from '../../shared/agentHeader';
import { agentIdOfDraftKey } from '../../shared/durableAgents';
import { createHandoffCard } from './handoff';
import { mountUpNext } from './upNext';
import { mountShortcuts } from './shortcuts';
import { turnPatchOf } from '../../shared/handoff';
import { showPatchView } from '../common/hostView';

// See `common/paneApi.ts`: one acquire, one message envelope and one state slot
// per pane, so the dashboard can share this webview.
const vscodeApi = paneApi<{ key: string }>('conversation');
const post = (msg: ConversationToHost) => vscodeApi.post(msg);

/** Rendered blocks kept in the DOM. Older ones are dropped with a notch. */
const MAX_BLOCK_NODES = 400;
/** The ceiling while the reader is scrolled up (or has loaded earlier pages): see `trimAboveView`. */
const MAX_BLOCK_NODES_SCROLLED = 1500;
/** Treat the view as "at the bottom" within this many pixels. */
const STICK_PX = 56;
/** How long after the last change an unsent draft is written to storage. */
const DRAFT_SAVE_MS = 300;
/** Composer grows with the message up to this, then scrolls. */
const MAX_COMPOSER_PX = 180;
const MAX_COMPOSER_NARROW_PX = 112;
const MAX_COMPOSER_NARROW_MAX_PX = 280;
/**
 * How much of an ask card has to be on screen for it to count as seen. An ask
 * whose first line is the last pixel of the view has not been read, and the
 * strip that points at it should stay up.
 */
const ASK_HEAD_PX = 44;
/** Gap left above an ask card when the view is moved to it, so it does not sit flush. */
const ASK_TOP_GAP_PX = 8;
/** How often an expanded block re-asks for its full text while it is still streaming. */
const REFETCH_MS = 500;

/**
 * The modes worth offering. `bypassPermissions` is deliberately absent: it
 * needs an extra opt-in flag and turns every guard off at once, which is not
 * something a dropdown should do by accident.
 */
const MODES: { value: PermissionModeName; label: string }[] = [
  { value: 'default', label: 'Ask permission' },
  { value: 'acceptEdits', label: 'Auto-accept edits' },
  { value: 'auto', label: 'Auto (classifier)' },
  { value: 'plan', label: 'Plan mode' },
];

const app = document.getElementById('convApp')!;
app.innerHTML = `
<div id="agentHdr" hidden></div>
<div id="hdr">
  <span id="pill" class="pill"></span>
  <span id="ttl"></span>
  <span id="meta"></span>
  <span id="convRateLimit" hidden></span>
  <span id="spacer"></span>
  <button id="findtoggle" class="hdrbtn" type="button" title="Find in conversation" aria-label="Find in conversation" aria-controls="findbar" aria-expanded="false"><svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false"><circle cx="6.8" cy="6.8" r="4.3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10 10l4 4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
</div>
<div id="taskStrip" hidden></div>
<div id="delegated" class="delegated" hidden></div>
<div id="agentMemory" hidden></div>
<div id="workActivity" hidden></div>
<div id="banner" hidden></div>
<section id="handoff" class="handoff" aria-label="Handoff: what the last turn did" hidden></section>
<form id="findbar"><input id="find" type="search" placeholder="Find in conversation" aria-label="Find in conversation"><button>Find</button><button type="button" id="clearfind">Clear</button></form>
<div id="opening" hidden></div>
<div id="scroll"><div id="searchresults" hidden></div><button id="notch" hidden>Load earlier messages</button><div id="blocks"></div><div id="convDelegationOffer" hidden></div><div id="proposals" hidden></div><div id="memoryProposals" hidden></div></div>
<button id="jump" hidden></button>
<button id="asknav" class="asknav" hidden></button>
<div id="composer">
  <div id="offers" class="offers" role="toolbar" aria-label="Next steps the agent offered" hidden></div>
  <div id="composerRead">
    <span id="composerNote"></span>
    <button id="adopt" class="askbtn primary" hidden></button>
  </div>
  <div id="composerWrite" hidden>
    <div id="replyChips" class="replychips" role="toolbar" aria-label="Quick replies" hidden></div>
    <div id="composerBar">
      <select id="mode" title="Permission mode"></select>
      <select id="model" title="Model" hidden></select>
      <select id="effort" title="How hard Claude thinks before answering" hidden></select>
      <span id="queued" hidden></span>
      <span class="grow"></span>
    </div>
    <div id="slashcommands" role="listbox" hidden></div>
    <div id="mentions" class="mentions" role="listbox" hidden></div>
    <div id="composerInput">
      <div id="attachments" hidden></div>
      <div id="dictation" class="dictation" hidden>
        <div class="dicthead"><span class="dictdot" aria-hidden="true"></span><span id="dictLabel" class="dictlabel" role="status"></span><button id="dictClose" class="dictclose" title="Dismiss" aria-label="Dismiss" hidden>×</button></div>
        <div id="dictDetail" class="dictdetail" hidden></div>
        <div id="dictText" class="dicttext" aria-label="Provisional dictation"></div>
      </div>
      <textarea id="msg" rows="1" placeholder="Message Claude…  (Enter to send, Shift+Enter for a new line)"></textarea>
      <input id="attachpick" type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
      <div id="composerActions">
        <button id="attach" class="clipbtn" title="Attach an image" aria-label="Attach an image"><svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false"><path d="M10.5 4.6v6a2.5 2.5 0 0 1-5 0V3.7a1.5 1.5 0 0 1 3 0v6.6a.5.5 0 0 1-1 0V5.1" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
        <button id="mic" class="micbtn" title="Dictate a message" aria-label="Dictate a message"><svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false"><rect x="6" y="1.8" width="4" height="7.4" rx="2" fill="currentColor"/><path d="M3.9 7.4a4.1 4.1 0 0 0 8.2 0" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/><path d="M8 11.5v2.4" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg></button>
        <span class="grow"></span>
        <button id="send" class="askbtn primary" title="Send this message">Send</button>
      </div>
    </div>
  </div>
</div>
<div id="keys" class="keys" role="toolbar" hidden></div>
`;
// The up-next bar above the composer and the shortcut strip below it (#209).
mountUpNext(document.getElementById('keys')!);

const pill = document.getElementById('pill')!;
const ttl = document.getElementById('ttl')!;
const meta = document.getElementById('meta')!;
// Not `#usage`: that is the table pane's plan-usage strip, in the same
// document. Sharing the id made this line overwrite the plan cards.
const rateLimitEl = document.getElementById('convRateLimit')!;
const banner = document.getElementById('banner')!;
const taskStrip = document.getElementById('taskStrip')!;
const scroller = document.getElementById('scroll')!;
const notch = document.getElementById('notch')!;
const blocksEl = document.getElementById('blocks')!;
const jump = document.getElementById('jump')!;
const askNav = document.getElementById('asknav') as HTMLButtonElement;
const composerRead = document.getElementById('composerRead')!;
const composerWrite = document.getElementById('composerWrite')!;
const composerNote = document.getElementById('composerNote')!;
const adoptBtn = document.getElementById('adopt') as HTMLButtonElement;
const modeSel = document.getElementById('mode') as HTMLSelectElement;
const modelSel = document.getElementById('model') as HTMLSelectElement;
const effortSel = document.getElementById('effort') as HTMLSelectElement;
const queuedEl = document.getElementById('queued')!;
const msgEl = document.getElementById('msg') as HTMLTextAreaElement;
const micBtn = document.getElementById('mic') as HTMLButtonElement;
const dictEl = document.getElementById('dictation')!;
const dictLabel = document.getElementById('dictLabel')!;
const dictDetail = document.getElementById('dictDetail')!;
const dictText = document.getElementById('dictText')!;
const dictClose = document.getElementById('dictClose') as HTMLButtonElement;
const sendBtn = document.getElementById('send') as HTMLButtonElement;
const attachmentsEl = document.getElementById('attachments')!;
const attachBtn = document.getElementById('attach') as HTMLButtonElement;
const attachPick = document.getElementById('attachpick') as HTMLInputElement;
const mentionsEl = document.getElementById('mentions')!;
const composerInput = document.getElementById('composerInput')!;

// ---- the compact form (#134) ----
// `#convApp.narrow`, from the pane's own width like the table's `#app.narrow`:
// the divider moves, so the window's width says nothing about this pane's. A
// class rather than a media query, and `.touch` (the primary pointer is a
// finger) beside it; the stylesheet keys on both.
let narrow = isNarrowWidth(app.clientWidth, CONV_NARROW_PX, false);
app.classList.toggle('narrow', narrow);
trackTouch(app);
new ResizeObserver(() => {
  const next = isNarrowWidth(app.clientWidth, CONV_NARROW_PX, narrow);
  if (next !== narrow) {
    narrow = next;
    app.classList.toggle('narrow', narrow);
  }
  // The composer's ceiling differs between the two forms, and in the compact one follows the
  // pane's height (the on-screen keyboard shrinks it).
  if (!composerWrite.hidden) autoGrow();
}).observe(app);

// ---- keeping the reader's place while the pane is off screen (#254) ----
// A phone shows one pane at a time: the transcript is hidden, not gone, and a hidden scroller
// forgets where it was. What arrives meanwhile is followed only if the reader was at the end.
let keptTop = 0;
let shownBefore = false;
new ResizeObserver(() => {
  const shown = scroller.clientHeight > 0;
  if (shown && !shownBefore) {
    if (stick) scrollToBottom();
    else scroller.scrollTop = keptTop;
  }
  shownBefore = shown;
}).observe(scroller);
scroller.addEventListener('scroll', () => {
  if (scroller.clientHeight > 0 && shownBefore) keptTop = scroller.scrollTop;
});

/** Block id → its node, so a patch updates in place instead of re-rendering. */
const nodes = new Map<string, HTMLElement>();
/** Latest state of each block, since a patch is partial. */
const blockState = new Map<string, ConvBlock>();
/** Blocks the reader asked to see in full; a later patch must not collapse them. */
const expanded = new Set<string>();
/** Ids with a re-fetch already scheduled, so a streaming block asks once a tick, not once a delta. */
const refetching = new Set<string>();
/** Ids whose full text was fetched for a copy, so the reply lands on the clipboard and not on screen. */
const copyPending = new Set<string>();

let stick = true;
let newCount = 0;
let caps: ConversationCapabilities | undefined;

for (const m of MODES) {
  const opt = document.createElement('option');
  opt.value = m.value;
  opt.textContent = m.label;
  modeSel.appendChild(opt);
}

// ---- rendering helpers ----

function setText(el: HTMLElement, text: string): void {
  el.textContent = text;
}

/** Markdown → HTML. The shared renderer escapes any markup in the source. */
function renderMarkdown(el: HTMLElement, text: string): void {
  el.innerHTML = mdToHtml(text);
  decorateCodeBlocks(el);
}

/**
 * The tail of a block that was too long for the wire, on request.
 *
 * The host caps what it sends so that opening a long conversation does not ship
 * a megabyte of text nobody will read; this is how the reader gets the rest of
 * the one block they *are* reading. It matters most on a plan: approving half a
 * plan is approving something you have not seen.
 */
function appendShowMore(el: HTMLElement, id: string, more: number | undefined): void {
  if (!more) return;
  const btn = document.createElement('button');
  btn.className = 'showmore';
  btn.textContent = `Show the rest (${more.toLocaleString()} more characters)`;
  btn.addEventListener('click', () => {
    btn.disabled = true;
    btn.textContent = 'Loading…';
    // Remembered, so a patch that re-caps this block (a reply still streaming)
    // asks for the rest again instead of collapsing under the reader.
    expanded.add(id);
    const block = searchBlocks.get(id) ?? blockState.get(id);
    post({ type: 'requestBlockText', id, toolUseId: block?.kind === 'tool' ? block.toolUseId : undefined });
  });
  el.appendChild(btn);
}

/**
 * "Copy this reply", on every assistant block.
 *
 * What lands on the clipboard is the markdown source, not the rendered HTML:
 * that is what the agent actually wrote, and it is what pastes usefully into a
 * ticket, a commit message or another agent. Selecting the text by hand gets
 * you the rendering instead — bullets flattened, code fences gone — which is
 * the reason this button exists at all.
 *
 * Hover-revealed and absolutely positioned, the same as the `<pre>` copy
 * button, so a conversation being read is not a column of buttons. It is in the
 * tab order regardless, and `:focus` reveals it, so it is reachable without a
 * pointer.
 */
function flashCopy(btn: HTMLButtonElement, label: string, state: 'done' | 'busy' | 'fail' = 'done', ms = 1200): void {
  btn.dataset.state = state;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  setTimeout(() => {
    if (!btn.isConnected) return;
    delete btn.dataset.state;
    btn.title = COPY_REPLY_LABEL;
    btn.setAttribute('aria-label', COPY_REPLY_LABEL);
  }, ms);
}

const COPY_REPLY_LABEL = 'Copy this reply as markdown';
const COPY_GLYPH = `<svg class="cicon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="1.2" d="M5.6 5.6V2.6h7.8v7.8h-3"/><rect x="2.6" y="5.6" width="7.8" height="7.8" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>`;

function writeCopy(btn: HTMLButtonElement, text: string, label = 'Copied'): void {
  navigator.clipboard.writeText(text).then(
    () => flashCopy(btn, label),
    () => flashCopy(btn, 'Copy failed', 'fail', 1600),
  );
}

/** Write the just-arrived full text, flashing the block's rebuilt copy button. */
function finishPendingCopy(node: HTMLElement, text: string): void {
  const btn = node.querySelector('.blockcopy') as HTMLButtonElement | null;
  if (btn) writeCopy(btn, text);
  else void navigator.clipboard.writeText(text);
}

function appendBlockCopy(el: HTMLElement, b: ConvBlock): void {
  const btn = document.createElement('button');
  btn.className = 'blockcopy';
  btn.innerHTML = COPY_GLYPH;
  btn.title = COPY_REPLY_LABEL;
  btn.setAttribute('aria-label', COPY_REPLY_LABEL);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const block = searchBlocks.get(b.id) ?? blockState.get(b.id);
    const text = block && 'text' in block ? (block.text ?? '') : '';
    const more = block && 'more' in block ? block.more : undefined;
    // Under the wire cap the webview already holds the whole reply. Over it,
    // copying what is on screen would silently hand over a prefix, so the rest
    // is fetched first and the clipboard is written when it lands.
    if (!more) {
      writeCopy(btn, text);
      return;
    }
    copyPending.add(b.id);
    flashCopy(btn, 'Fetching the rest…', 'busy', 4000);
    post({ type: 'requestBlockText', id: b.id });
  });
  // Wrapped in a zero-height sticky spacer so the button follows the reader down
  // a long reply instead of scrolling away with its first line. The spacer must
  // be the block's FIRST child: a sticky box only ever slides down from its
  // place in flow, so one placed after the body sits at the bottom and never
  // comes up. From the top it rides down with `top`, and stops at the block's
  // end because a sticky box never leaves its parent.
  const sticky = document.createElement('div');
  sticky.className = 'blockcopy-sticky';
  sticky.appendChild(btn);
  el.prepend(sticky);
}

/**
 * A Copy button for each code block. The `pre` is wrapped (`.codeblock`) and
 * the button is the wrapper's, not the `pre`'s: on a desktop it floats over the
 * block's top-right corner and shows on hover, and in the narrow or touch form
 * it is a strip of its own above the code, so it never covers the first line
 * (#134) and does not scroll away with a block that scrolls sideways.
 */
function decorateCodeBlocks(root: HTMLElement): void {
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    if (pre.parentElement?.classList.contains('codeblock')) continue;
    const wrap = document.createElement('div');
    wrap.className = 'codeblock';
    pre.replaceWith(wrap);
    const btn = document.createElement('button');
    btn.className = 'copy';
    btn.textContent = 'Copy';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const code = pre.querySelector('code')?.textContent ?? pre.textContent ?? '';
      navigator.clipboard.writeText(code).then(
        () => {
          btn.textContent = 'Copied';
          setTimeout(() => (btn.textContent = 'Copy'), 1200);
        },
        () => {
          btn.textContent = 'Copy failed';
          setTimeout(() => (btn.textContent = 'Copy'), 1600);
        },
      );
    });
    wrap.append(btn, pre);
  }
}

function answeredLabel(state: AskState): string {
  switch (state) {
    case 'allowed':
      return 'Allowed.';
    case 'denied':
      return 'Denied.';
    case 'expired':
      return 'Answered elsewhere.';
    default:
      return '';
  }
}

// ---- block nodes ----

function buildNode(b: ConvBlock): HTMLElement {
  const el = document.createElement('div');
  el.dataset.id = b.id;
  fillNode(el, b);
  return el;
}

function fillNode(el: HTMLElement, b: ConvBlock): void {
  switch (b.kind) {
    case 'user': {
      el.className = 'blk user';
      el.innerHTML = '';
      const body = document.createElement('div');
      body.className = 'body';
      renderMarkdown(body, b.text);
      el.appendChild(body);
      appendShowMore(el, b.id, b.more);
      if (b.imageCount) {
        const img = document.createElement('div');
        img.className = 'sub';
        setText(img, `${b.imageCount} image${b.imageCount === 1 ? '' : 's'} attached`);
        el.appendChild(img);
      }
      break;
    }
    case 'assistant': {
      el.className = b.streaming ? 'blk assistant streaming' : 'blk assistant';
      el.innerHTML = '';
      const body = document.createElement('div');
      body.className = 'body';
      renderMarkdown(body, b.text);
      el.appendChild(body);
      appendShowMore(el, b.id, b.more);
      // Not while it is still being written: a reply copied mid-sentence is a
      // half-answer that looks like a whole one on the clipboard.
      if (!b.streaming) appendBlockCopy(el, b);
      break;
    }
    case 'thinking': {
      el.className = 'blk thinking';
      el.innerHTML = '';
      const d = document.createElement('details');
      d.open = true;
      const s = document.createElement('summary');
      setText(s, b.streaming ? 'Thinking…' : 'Thinking');
      const body = document.createElement('div');
      body.className = 'body';
      renderMarkdown(body, b.text);
      d.append(s, body);
      appendShowMore(d, b.id, b.more);
      el.appendChild(d);
      break;
    }
    case 'tool': {
      const children = el.querySelector(':scope > .subagent-work');
      el.className = `blk tool st-${b.state}`;
      el.innerHTML = '';
      const d = document.createElement('details');
      const s = document.createElement('summary');
      const name = document.createElement('span');
      name.className = 'tname';
      setText(name, b.name);
      const preview = document.createElement('span');
      preview.className = 'tin';
      setText(preview, b.inputPreview);
      s.append(name, preview);
      if (b.state !== 'done') {
        const st = document.createElement('span');
        st.className = 'tstate';
        setText(st, b.state === 'running' ? 'running' : 'failed');
        s.appendChild(st);
      }
      d.appendChild(s);

      if (b.input !== undefined) {
        const pre = document.createElement('pre');
        pre.className = 'tinput';
        let text: string;
        try {
          text = JSON.stringify(b.input, null, 2);
        } catch {
          text = String(b.input);
        }
        setText(pre, text);
        d.appendChild(pre);
      }
      if (b.result) {
        const diffs = b.result.diffs ?? (b.result.diff ? [b.result.diff] : []);
        for (const { file: filePath, patch } of diffs) {
          const file = document.createElement('div');
          file.className = 'sub difftop';
          const name = document.createElement('span');
          setText(name, filePath);
          // The +/- block below is for a glance. Anything worth reading properly
          // wants syntax highlighting and side-by-side, which is a real editor.
          const open = document.createElement('button');
          open.className = 'diffopen';
          open.textContent = 'Side by side';
          open.title = 'Show this change with the before and after next to each other';
          file.append(name, open);
          const pre = document.createElement('pre');
          pre.className = 'tdiff';
          renderDiff(pre, patch);
          // The browser has no diff editor to hand the patch to (#146): the card
          // swaps its own +/- block for the two-column view, and back.
          const split = document.createElement('div');
          split.className = 'tdiff tdiff-split';
          split.hidden = true;
          let drawn = false;
          open.addEventListener('click', (e) => {
            e.stopPropagation();
            const on = split.hidden;
            if (on && !drawn) {
              renderSideBySide(split, patch);
              drawn = true;
            }
            split.hidden = !on;
            pre.hidden = on;
            open.textContent = on ? 'Unified' : 'Side by side';
          });
          d.append(file, pre, split);
        }
        if (b.result.text) {
          const pre = document.createElement('pre');
          pre.className = b.result.isError ? 'tresult err' : 'tresult';
          setText(pre, b.result.text + (b.result.truncated ? '\n… output truncated' : ''));
          d.appendChild(pre);
          if (b.result.truncated) appendShowMore(d, b.id, 1);
        }
      }
      el.appendChild(d);
      if (children) el.appendChild(children);
      if (activeProvider === 'claude' && (b.name === 'Agent' || b.name === 'Task')) {
        const load = document.createElement('button');
        load.className = 'subagent-load';
        load.textContent = 'Load subagent work';
        load.addEventListener('click', () => post({ type: 'subagent', id: b.id, toolUseId: b.toolUseId }));
        el.appendChild(load);
      }
      break;
    }
    case 'permission': {
      el.className = `blk ask permission st-${b.state}`;
      el.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'askhead';
      // Claude's own description if it gave one, since it says why; the tool
      // name alone only says what.
      setText(head, b.summary ?? `${b.toolName} needs permission`);
      el.appendChild(head);
      if (b.summary) {
        const tool = document.createElement('div');
        tool.className = 'sub';
        setText(tool, b.toolName);
        el.appendChild(tool);
      }
      if (b.body) {
        const pre = document.createElement('pre');
        pre.className = b.isCommand ? 'askdetail cmd' : 'askdetail';
        setText(pre, b.body);
        el.appendChild(pre);
      }
      el.appendChild(permissionActions(b.requestId, b.state, b.alwaysAllowRule));
      break;
    }
    case 'question': {
      el.className = `blk ask question st-${b.state}`;
      el.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'askhead';
      setText(head, 'Claude has a question');
      el.appendChild(head);
      el.appendChild(questionForm(b.requestId, b.questions, b.state, b.answers));
      break;
    }
    case 'plan': {
      el.className = `blk ask plan st-${b.state}`;
      el.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'askhead';
      setText(head, 'Plan ready for approval');
      el.appendChild(head);
      const body = document.createElement('div');
      body.className = 'body';
      renderMarkdown(body, b.plan);
      el.appendChild(body);
      appendShowMore(el, b.id, b.more);
      el.appendChild(planActions(b.requestId, b.state));
      break;
    }
    case 'note': {
      el.className = `blk note tone-${b.tone}`;
      el.innerHTML = '';
      const body = document.createElement('span');
      setText(body, b.text);
      el.appendChild(body);
      break;
    }
  }

  // The tooltip is written on hover (below), so "N ago" is current when read.
  if ('ts' in b && b.ts) el.dataset.ts = b.ts;
}

blocksEl.addEventListener('mouseover', (e) => {
  const blk = (e.target as Element).closest<HTMLElement>('[data-ts]');
  if (!blk) return;
  const title = messageTimeTitle(Date.now(), blk.dataset.ts);
  if (title) blk.title = title;
});

/** An ask this pane cannot answer: say so instead of showing dead buttons. */
function cannotAnswer(row: HTMLElement, what: string): void {
  const note = document.createElement('span');
  note.className = 'asknote';
  setText(note, `Answer this in ${what}: this session is not running in this window.`);
  row.appendChild(note);
}

function settledRow(state: AskState): HTMLElement {
  const row = document.createElement('div');
  row.className = 'askrow';
  const done = document.createElement('span');
  done.className = 'asknote';
  setText(done, answeredLabel(state));
  row.appendChild(done);
  return row;
}

function permissionActions(requestId: string, state: AskState, alwaysAllowRule: string | undefined): HTMLElement {
  if (state !== 'pending') return settledRow(state);
  const row = document.createElement('div');
  row.className = 'askrow';

  const mk = (label: string, decision: 'allow' | 'always' | 'deny', cls: string) => {
    const b = document.createElement('button');
    b.className = `askbtn ${cls}`;
    setText(b, label);
    b.addEventListener('click', () => {
      // Disabling is optimistic; the host's patch decides what the card ends
      // up saying, including "too late".
      for (const other of Array.from(row.querySelectorAll('button'))) other.disabled = true;
      post({ type: 'decide', requestId, decision });
      followAfterAnswer();
    });
    return b;
  };

  row.appendChild(mk('Allow', 'allow', 'primary'));
  if (alwaysAllowRule) {
    const always = mk('Always allow', 'always', '');
    // Say exactly which rule gets written, so "always" is never a blank cheque.
    always.title = `Adds the rule ${alwaysAllowRule}`;
    row.appendChild(always);
  }
  row.appendChild(mk('Deny', 'deny', ''));
  return row;
}

/** Files uploaded for a pending question's free-form answer, by `requestId:question`. */
const answerFiles = new Map<string, FileChip[]>();

/**
 * `AskUserQuestion` as a form. Only a session running here can be answered —
 * the hook that carries Allow/Deny to another window explicitly cannot settle
 * a question.
 */
function questionForm(
  requestId: string,
  questions: QuestionView[],
  state: AskState,
  answers: Record<string, string> | undefined,
): HTMLElement {
  const wrap = document.createElement('div');

  for (const q of questions) {
    const qd = document.createElement('div');
    qd.className = 'qtext';
    setText(qd, q.question);
    wrap.appendChild(qd);

    if (state !== 'pending') {
      const chosen = document.createElement('div');
      chosen.className = 'sub';
      setText(chosen, answers?.[q.question] ?? q.options.map((o) => o.label).join(' · '));
      wrap.appendChild(chosen);
      continue;
    }

    const opts = document.createElement('div');
    opts.className = 'qopts';
    for (const o of q.options) {
      const label = document.createElement('label');
      label.className = 'qopt';
      const input = document.createElement('input');
      input.type = q.multiSelect ? 'checkbox' : 'radio';
      input.name = `q:${requestId}:${q.question}`;
      input.value = o.label;
      const text = document.createElement('span');
      setText(text, o.label);
      label.append(input, text);
      if (o.description) label.title = o.description;
      opts.appendChild(label);
    }
    // Claude's own question tool always offers "Other"; so does this.
    const other = document.createElement('textarea');
    other.rows = 1;
    other.className = 'qother';
    other.placeholder = 'Other…';
    other.dataset.question = q.question;
    opts.appendChild(other);
    wrap.appendChild(opts);

    // Images (or any file) for this answer: uploaded to the host, then named in the
    // answer by `@path`, as a file attached to a message is.
    const files: FileChip[] = [];
    answerFiles.set(`${requestId}:${q.question}`, files);
    const chips = document.createElement('div');
    chips.className = 'qfiles';
    chips.hidden = true;
    const renderChips = (): void => {
      chips.hidden = files.length === 0;
      chips.textContent = '';
      files.forEach((f, i) => {
        const chip = document.createElement('div');
        chip.className = 'attach attachfile';
        chip.title = f.name;
        const label = document.createElement('span');
        label.className = 'attachname';
        label.textContent = f.name;
        const x = document.createElement('button');
        x.className = 'attachx';
        x.textContent = '✕';
        x.title = `Remove ${f.name}`;
        x.setAttribute('aria-label', `Remove attached file ${f.name}`);
        x.addEventListener('click', () => {
          files.splice(i, 1);
          renderChips();
        });
        chip.append(label, x);
        chips.appendChild(chip);
      });
    };
    const pick = document.createElement('input');
    pick.type = 'file';
    pick.multiple = true;
    pick.hidden = true;
    pick.accept = isRemoteHost ? '' : 'image/png,image/jpeg,image/gif,image/webp';
    pick.addEventListener('change', () => {
      for (const f of Array.from(pick.files ?? [])) {
        uploadFile(f, activeSession || 'none', (chunk) => post({ type: 'uploadChunk', ...chunk })).then(
          (up) => {
            files.push({ path: up.path, name: up.name || f.name });
            renderChips();
          },
          (err) => note(err instanceof Error ? err.message : `Could not upload ${f.name}.`),
        );
      }
      pick.value = '';
    });
    const clip = document.createElement('button');
    clip.className = 'clipbtn qclip';
    clip.title = 'Attach an image';
    clip.setAttribute('aria-label', 'Attach an image to this answer');
    clip.innerHTML = attachBtn.innerHTML;
    clip.addEventListener('click', () => pick.click());
    other.addEventListener('paste', (e: ClipboardEvent) => {
      const pasted = Array.from(e.clipboardData?.files ?? []).filter(isImageFile);
      if (pasted.length === 0) return;
      e.preventDefault();
      const dt = new DataTransfer();
      pasted.forEach((f) => dt.items.add(f));
      pick.files = dt.files;
      pick.dispatchEvent(new Event('change'));
    });
    const tools = document.createElement('div');
    tools.className = 'qtools';
    tools.append(clip, pick);
    wrap.append(tools, chips);
  }

  if (state !== 'pending') {
    wrap.appendChild(settledRow(state));
    return wrap;
  }

  const row = document.createElement('div');
  row.className = 'askrow';
  if (!caps?.canSend) {
    cannotAnswer(row, 'Claude Code');
    wrap.appendChild(row);
    return wrap;
  }

  const submit = document.createElement('button');
  submit.className = 'askbtn primary';
  setText(submit, 'Answer');
  submit.addEventListener('click', () => {
    const collected: Record<string, string> = {};
    for (const q of questions) {
      const picked = Array.from(
        wrap.querySelectorAll<HTMLInputElement>(`input[name="q:${CSS.escape(requestId)}:${CSS.escape(q.question)}"]`),
      )
        .filter((i) => i.checked)
        .map((i) => i.value);
      const free = wrap.querySelector<HTMLTextAreaElement>(`textarea.qother[data-question="${CSS.escape(q.question)}"]`);
      const freeText = free?.value.trim();
      const mentions = (answerFiles.get(`${requestId}:${q.question}`) ?? []).map((f) => mentionForPath('', f.path));
      const extra = [freeText, ...mentions].filter((t): t is string => !!t).join(' ');
      if (extra) picked.push(extra);
      if (picked.length > 0) collected[q.question] = picked.join(', ');
    }
    if (Object.keys(collected).length === 0) return;
    submit.disabled = true;
    post({ type: 'answer', requestId, answers: collected });
    followAfterAnswer();
  });
  row.appendChild(submit);
  wrap.appendChild(row);
  return wrap;
}

function planActions(requestId: string, state: AskState): HTMLElement {
  if (state !== 'pending') return settledRow(state);
  const wrap = document.createElement('div');
  const row = document.createElement('div');
  row.className = 'askrow';

  if (!caps?.canSend) {
    cannotAnswer(row, 'Claude Code');
    wrap.appendChild(row);
    return wrap;
  }

  const approve = document.createElement('button');
  approve.className = 'askbtn primary';
  setText(approve, 'Approve');
  approve.addEventListener('click', () => {
    approve.disabled = true;
    changes.disabled = true;
    post({ type: 'plan', requestId, decision: 'approve' });
    followAfterAnswer();
  });

  const feedback = document.createElement('textarea');
  feedback.className = 'qfeedback';
  feedback.rows = 2;
  feedback.placeholder = 'What should change?';
  feedback.hidden = true;

  const changes = document.createElement('button');
  changes.className = 'askbtn';
  setText(changes, 'Request changes');
  changes.addEventListener('click', () => {
    if (feedback.hidden) {
      feedback.hidden = false;
      feedback.focus();
      setText(changes, 'Send feedback');
      return;
    }
    approve.disabled = true;
    changes.disabled = true;
    post({ type: 'plan', requestId, decision: 'deny', feedback: feedback.value.trim() || undefined });
    followAfterAnswer();
  });

  row.append(approve, changes);
  wrap.append(row, feedback);
  return wrap;
}

/** Colour a unified patch without a syntax highlighter. */
function renderDiff(pre: HTMLElement, patch: string): void {
  pre.innerHTML = '';
  for (const line of patch.split('\n')) {
    const span = document.createElement('span');
    span.className = line.startsWith('+')
      ? 'dadd'
      : line.startsWith('-')
        ? 'ddel'
        : line.startsWith('@@')
          ? 'dhunk'
          : 'dctx';
    setText(span, `${line}\n`);
    pre.appendChild(span);
  }
}

function childContainer(parent: HTMLElement): HTMLElement {
  let child = parent.querySelector(':scope > .subagent-work') as HTMLElement | null;
  if (!child) { child = document.createElement('div'); child.className = 'subagent-work'; parent.appendChild(child); }
  return child;
}

const searchNodes = new Map<string, HTMLElement>();
const searchBlocks = new Map<string, ConvBlock>();
const searchResults = document.getElementById('searchresults')!;
const findInput = document.getElementById('find') as HTMLInputElement;
let archiveRequest = '';

type WorkGroup = { details: HTMLDetailsElement; summary: HTMLElement; body: HTMLElement; startedAt?: number };
let currentWork: WorkGroup | undefined;

function blockTime(block: ConvBlock): number | undefined {
  if (!('ts' in block) || !block.ts) return undefined;
  const value = Date.parse(block.ts);
  return Number.isFinite(value) ? value : undefined;
}

function durationText(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

function beginWork(block: ConvBlock): WorkGroup {
  const details = document.createElement('details');
  details.className = 'worklog';
  details.open = true;
  const summary = document.createElement('summary');
  summary.textContent = 'Working…';
  const body = document.createElement('div');
  body.className = 'workbody';
  details.append(summary, body);
  blocksEl.appendChild(details);
  return { details, summary, body, startedAt: blockTime(block) ?? Date.now() };
}

function finishWork(block?: ConvBlock): void {
  if (!currentWork) return;
  const end = block ? blockTime(block) : undefined;
  const elapsed = end && currentWork.startedAt ? end - currentWork.startedAt : undefined;
  currentWork.summary.textContent = elapsed && elapsed > 0 ? `Worked for ${durationText(elapsed)}` : 'Work details';
  currentWork.details.open = false;
  currentWork = undefined;
}
function requestArchive(query = '', before?: string, beforeTime?: string): void {
  archiveRequest = String(Date.now());
  notch.textContent = 'Loading…';
  post({ type: 'archive', requestId: archiveRequest, before, beforeTime, query });
}
notch.addEventListener('click', () => {
  const first = [...blocksEl.children].map((el) => (el as HTMLElement).dataset.id).find((id) => id?.startsWith('t:'));
  const firstNode = blocksEl.firstElementChild as HTMLElement | null;
  const live = firstNode?.dataset.id ? blockState.get(firstNode.dataset.id) : undefined;
  requestArchive('', first, !first && live && 'ts' in live ? live.ts : undefined);
});
document.getElementById('findbar')!.addEventListener('submit', (e) => { e.preventDefault(); if (findInput.value.trim()) requestArchive(findInput.value.trim()); });
document.getElementById('clearfind')!.addEventListener('click', () => {
  archiveRequest = ''; searchResults.hidden = true; searchResults.replaceChildren(); searchNodes.clear(); searchBlocks.clear(); findInput.value = '';
  setFindOpen(false);
});

// In the narrow form the find bar is folded behind a search button in the
// header (#134): a whole row above the transcript is too much of a phone to
// spend on something used now and then. `.open` unfolds it; wide, it is always there.
const findBar = document.getElementById('findbar')!;
const findToggle = document.getElementById('findtoggle') as HTMLButtonElement;
function setFindOpen(open: boolean): void {
  findBar.classList.toggle('open', open);
  findToggle.setAttribute('aria-expanded', String(open));
  findToggle.classList.toggle('on', open);
}
findToggle.addEventListener('click', () => {
  const open = !findBar.classList.contains('open');
  setFindOpen(open);
  if (open) findInput.focus();
});
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && narrow && findBar.classList.contains('open')) {
    setFindOpen(false);
    findToggle.focus();
  }
});

// ---- work cards (#253) ----

/** A live overlay between the transcript's nodes; the blocks themselves are never touched. */
const workCards = createWorkCards({
  strip: document.getElementById('workActivity')!,
  blocks: blocksEl,
  scroller,
  blockAt: (id) => {
    const b = blockState.get(id);
    return b ? { at: blockTime(b), user: b.kind === 'user' } : undefined;
  },
  following: () => stick,
  follow: () => scrollToBottom(),
});

// ---- list maintenance ----

/** Take a top-level block (and anything nested in it) out of the DOM and the maps; "Load earlier" brings it back. */
function dropBlockNode(first: HTMLElement): void {
  blocksEl.removeChild(first);
  for (const item of [first, ...Array.from(first.querySelectorAll<HTMLElement>('[data-id]'))]) {
    if (item.dataset.id) { nodes.delete(item.dataset.id); blockState.delete(item.dataset.id); }
  }
  notch.hidden = false;
}

/**
 * Scrolled up, the list still has a ceiling. Without one, a tab left reading
 * back while an agent kept working grew by every block that arrived, for as
 * long as the tab stayed open. Only blocks wholly more than a screen above
 * the view go, and the view is held still against the newest block, so
 * nothing the reader sees moves (whether or not the browser anchors scrolling
 * itself). A reader parked at the very top keeps everything until they move.
 */
function trimAboveView(): void {
  const ref = blocksEl.lastElementChild as HTMLElement | null;
  if (!ref) return;
  const before = ref.getBoundingClientRect().top;
  const limit = scroller.getBoundingClientRect().top - scroller.clientHeight;
  while (blocksEl.children.length > MAX_BLOCK_NODES_SCROLLED) {
    const first = blocksEl.firstElementChild as HTMLElement | null;
    if (!first || first === ref || first.getBoundingClientRect().bottom > limit) break;
    dropBlockNode(first);
  }
  scroller.scrollTop += ref.getBoundingClientRect().top - before;
}

function appendBlocks(blocks: ConvBlock[]): void {
  for (const b of blocks) {
    const existing = nodes.get(b.id);
    if (existing) {
      blockState.set(b.id, b);
      fillNode(existing, b);
      continue;
    }
    const node = buildNode(b);
    nodes.set(b.id, node);
    blockState.set(b.id, b);
    const parent = b.parentToolUseId ? [...blockState.values()].find((x) => x.kind === 'tool' && x.toolUseId === b.parentToolUseId) : undefined;
    const parentNode = parent ? nodes.get(parent.id) : undefined;
    if (parentNode) childContainer(parentNode).appendChild(node);
    else if (b.kind === 'thinking' || b.kind === 'tool') {
      currentWork ??= beginWork(b);
      currentWork.body.appendChild(node);
    } else {
      if (b.kind === 'assistant' || b.kind === 'user') finishWork(b);
      blocksEl.appendChild(node);
    }
  }
  while (stick && blocksEl.children.length > MAX_BLOCK_NODES) {
    const first = blocksEl.firstElementChild as HTMLElement | null;
    if (!first) break;
    dropBlockNode(first);
  }
  if (!stick && blocksEl.children.length > MAX_BLOCK_NODES_SCROLLED) trimAboveView();
  workCards.place();
  // An arriving ask is the one block the bottom of the view is the wrong place
  // to land on: a plan or a multi-part question is usually taller than the
  // pane, so scrolling to the end of the conversation means scrolling past the
  // question to its buttons, and the thing being asked is off-screen above.
  const ask = blocks.find((b) => isAsk(b) && b.state === 'pending');
  const askNode = ask ? nodes.get(ask.id) : undefined;
  if (stick) {
    if (askNode) showAsk(askNode);
    else scrollToBottom();
  } else {
    newCount += blocks.length;
    jump.textContent = `↓ ${newCount} new`;
    jump.hidden = false;
  }
  updateAskNav();
}

/**
 * Apply a patch to one block. `follow` is what keeps a pane that is stuck to
 * the bottom stuck; an expansion the reader asked for passes false, because
 * being thrown to the end of the conversation is the opposite of what clicking
 * "Show the rest" was for.
 */
function patchBlock(id: string, partial: Partial<ConvBlock>, follow = true): void {
  const node = nodes.get(id);
  const prev = blockState.get(id);
  if (!node || !prev) return;
  const next = { ...prev, ...partial } as ConvBlock;
  blockState.set(id, next);
  fillNode(node, next);
  // A block being read in full that has since grown (a reply still streaming)
  // asks again rather than snapping back to its first 6,000 characters.
  if (expanded.has(id) && 'more' in next && next.more) scheduleRefetch(id);
  if (follow && stick) scrollToBottom();
  updateAskNav();
}

function scheduleRefetch(id: string): void {
  if (refetching.has(id)) return;
  refetching.add(id);
  setTimeout(() => {
    refetching.delete(id);
    if (expanded.has(id) && nodes.has(id)) post({ type: 'requestBlockText', id });
  }, REFETCH_MS);
}

function scrollToBottom(): void {
  scroller.scrollTop = scroller.scrollHeight;
  newCount = 0;
  jump.hidden = true;
}

/** Whether the view is at the end of the conversation, which is what makes it follow new blocks. */
function recomputeStick(): void {
  stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < STICK_PX;
  if (stick) {
    newCount = 0;
    jump.hidden = true;
  }
}

// ---- the ask you are being kept waiting by ----

/** The three blocks that stop the agent until they are answered. */
type AskBlock = Extract<ConvBlock, { kind: 'permission' | 'question' | 'plan' }>;

function isAsk(b: ConvBlock | undefined): b is AskBlock {
  return b !== undefined && (b.kind === 'permission' || b.kind === 'question' || b.kind === 'plan');
}

/** What to call an ask in one line, in the reader's terms rather than the tool's. */
function askLabel(b: AskBlock): string {
  if (b.kind === 'plan') return 'Plan ready for approval';
  if (b.kind === 'question') return b.questions[0]?.header || b.questions[0]?.question || 'Claude has a question';
  return b.summary ?? `${b.toolName} needs permission`;
}

/**
 * Unanswered asks, in conversation order. Read from the DOM rather than from
 * `blockState`, because a long conversation drops its oldest nodes and an ask
 * that is no longer rendered is one this strip cannot point at.
 */
function pendingAsks(): AskBlock[] {
  const out: AskBlock[] = [];
  for (const el of Array.from(blocksEl.children)) {
    const b = blockState.get((el as HTMLElement).dataset.id ?? '');
    if (isAsk(b) && b.state === 'pending') out.push(b);
  }
  return out;
}

/** Is enough of this card's head on screen to read what is being asked? */
function headVisible(node: HTMLElement): boolean {
  const r = node.getBoundingClientRect();
  const s = scroller.getBoundingClientRect();
  return r.top >= s.top - 2 && r.top <= s.bottom - ASK_HEAD_PX;
}

/** Put the *top* of an ask card at the top of the view — the question, not its buttons. */
function showAsk(node: HTMLElement): void {
  scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - ASK_TOP_GAP_PX;
  // Parking at an ask means leaving the end of the conversation, so following
  // new blocks has to stop — otherwise the next one drags the view off the
  // question again. Being answered turns it back on.
  recomputeStick();
  flash(node);
  updateAskNav();
}

/** A one-second outline, so the eye finds the card the strip just moved to. */
function flash(node: HTMLElement): void {
  node.classList.remove('flash');
  // Reading offsetWidth restarts the animation; without it a second click on
  // the strip does nothing visible.
  void node.offsetWidth;
  node.classList.add('flash');
  setTimeout(() => node.classList.remove('flash'), 1200);
}

/**
 * The strip above the composer: what Claude is waiting on, whenever the card
 * that says it is off screen. Hidden the moment the card's head is visible —
 * it exists to end a hunt, not to be a second copy of the question.
 */
function updateAskNav(): void {
  const asks = pendingAsks();
  const target = asks.find((b) => {
    const n = nodes.get(b.id);
    return n !== undefined && !headVisible(n);
  });
  if (!target) {
    askNav.hidden = true;
    askNav.removeAttribute('data-id');
    return;
  }
  const node = nodes.get(target.id)!;
  const above = node.getBoundingClientRect().top < scroller.getBoundingClientRect().top;
  const others = asks.length - 1;
  askNav.textContent = `${above ? '↑' : '↓'} ${askLabel(target)}${others > 0 ? ` · ${others} more waiting` : ''}`;
  askNav.title = 'Show what Claude is waiting on';
  askNav.dataset.id = target.id;
  askNav.hidden = false;
}

/**
 * An ask was just answered, so the conversation is about to carry on: follow it
 * again. Without this a pane parked on the question stays there while the work
 * it unblocked scrolls past underneath.
 */
function followAfterAnswer(): void {
  stick = true;
  updateAskNav();
}

// ---- header / composer ----

let pillBase = '';
function setStatus(status: SessionStatus, estimated: boolean, uncertain?: string): void {
  pill.className = `pill st-${status}${uncertain ? ' unknown' : ''}${estimated ? ' estimated' : ''}`;
  // §8: `~` estimated, `?` unknown (a host reconnecting), never a guess.
  pill.textContent = uncertain ? `? ${STATUS_LABEL[status]}` : estimated ? `~ ${STATUS_LABEL[status]}` : STATUS_LABEL[status];
  pillBase = uncertain
    ? `Status unknown: ${uncertain}. Shown as last known.`
    : estimated
      ? 'Estimated from the transcript: install the status hooks for exact status.'
      : '';
  setPillReason();
}

/** The pill's tooltip names what the row waits for, from the store's derivation (§3). */
function setPillReason(): void {
  const why = convWait ? `Why: ${waitReasonText(convWait)}\n${certaintyText(convWait.certainty, convWait.source)}` : '';
  pill.title = [pillBase, why].filter(Boolean).join('\n\n');
}

function setMeta(session: SessionDTO): void {
  activeProvider = session.provider;
  isDurableAgent = !!session.durableAgent;
  document.getElementById('findbar')!.hidden = activeProvider !== 'claude';
  document.getElementById('findtoggle')!.hidden = activeProvider !== 'claude';
  (notch as HTMLButtonElement).disabled = activeProvider !== 'claude';
  notch.textContent = activeProvider === 'claude' ? 'Load earlier messages' : 'Earlier messages not shown';
  // An agent with nothing to continue is titled with its own name, which the header already says.
  ttl.textContent = header && agentIdOfDraftKey(session.key) !== undefined ? 'New conversation' : displayTitle(session);
  meta.textContent = [session.projectName, session.gitBranch !== 'HEAD' ? session.gitBranch : undefined, session.name]
    .filter(Boolean)
    .join(' · ');
  // The handoff card follows the session: it shows for a finished turn and hides while it works (#208).
  handoffCwd = session.cwd;
  // An agent with nothing to continue has no finished turn to hand off (#245).
  handoff.set(agentIdOfDraftKey(session.key) === undefined ? session : undefined);

  // A classified rate-limit stoppage (#75): which window, and its reported
  // reset time when the source gave one. Shown even mid-turn — the session
  // can still be `busy` on the evidence's last known state.
  const rl = session.rateLimit;
  const showRateLimit = !!rl && rl.category !== 'claude-weekly' && rl.category !== 'unknown';
  rateLimitEl.hidden = !showRateLimit;
  if (rl && showRateLimit) {
    rateLimitEl.className = `chip ratelimit ${rl.category}`;
    rateLimitEl.textContent = rl.reason;
    rateLimitEl.title =
      rl.resetAtMs !== undefined
        ? `${rl.reason} — resets ${resetsInText(Date.now(), rl.resetAtMs).toLowerCase()}.`
        : `${rl.reason}.`;
  }
}

function setCaps(next: ConversationCapabilities): void {
  caps = next;

  // Taking over is the way a read-only conversation becomes a typeable one, so
  // it sits in the composer bar where the question "why can't I type?" is asked.
  adoptBtn.hidden = !(next.canAdopt || next.canResumeHere);
  adoptBtn.disabled = false;
  if (next.canAdopt) {
    adoptBtn.textContent = 'Take over here';
    adoptBtn.title = 'End the process running this session and continue it in this window';
  } else if (next.canResumeHere) {
    adoptBtn.textContent = 'Resume here';
    adoptBtn.title = 'Start this session running in this window now, without sending anything';
  }

  composerWrite.hidden = !next.canSend;
  modeSel.disabled = !!next.adoptOnSend;
  modelSel.disabled = !!next.adoptOnSend;
  effortSel.disabled = !!next.adoptOnSend;
  composerRead.hidden = next.canSend;
  // Empty rather than hidden: the note keeps its flex space, so Resume here
  // stays where the Send button sits instead of jumping to the left edge.
  // Cleared on the way in, so a reason from a read-only state cannot survive
  // into a typeable one — the row is hidden then, but a stale sentence waiting
  // in the DOM for the next hiccup is not worth the byte it saves.
  //
  // The note says what the *button* next to it is for, and never what Send
  // does. Those were the same sentence once — "Send resumes this session here…"
  // printed beside a button reading "Resume here", which reads as two ways to
  // do one thing and invites the fair question of why the button exists. It
  // exists because sending is not the only reason to want the session live:
  // until it is adopted the mode, model and effort pickers are disabled (see
  // just above), so picking a model before typing needs the button. The hint
  // about Send moved to where Send is typed — the placeholder.
  //
  // With no button — a busy session, where taking over would throw its turn
  // away — there is nothing to explain, so the Send hint is the note again.
  composerNote.textContent = next.canResumeHere
    ? 'Ended. Resume it here, or just type — sending resumes it too.'
    : next.canAdopt && next.adoptOnSend
      ? 'Running elsewhere. Take it over here, or just type — sending takes it over too.'
      : (next.sendHint ?? (next.canSend ? '' : (next.readOnlyReason ?? '')));
  composerRead.hidden = next.canSend && !next.adoptOnSend;
  msgEl.placeholder = next.sendHint ?? (activeProvider === 'codex' ? 'Message Codex…' : 'Message Claude…');
  // The box is sized by `autoGrow`, which until now only ran on input — so
  // between the composer appearing and the first keystroke it had whatever
  // height `rows="1"` gave it, which is not the height this layout wants, and
  // it sat clipped against the bottom of the pane. Measured here, once it is
  // visible: a `scrollHeight` read on a hidden element is 0, which would set
  // the height to zero and make it worse.
  if (!composerWrite.hidden) autoGrow();
  // Whether a chip can send just changed. (Caps only arrive in host messages, after the module ran.)
  shortcuts.refresh();
}

/** The list currently rendered, so options are rebuilt only when it changes. */
let modelsKey = '';

function setModels(models: ModelChoice[] | undefined): void {
  const list = models ?? [];
  const key = list.map((m) => `${m.value}\u0000${m.label}`).join('\u0001');
  if (key === modelsKey) return;
  modelsKey = key;
  modelSel.textContent = '';
  for (const m of list) {
    const opt = document.createElement('option');
    opt.value = m.value;
    opt.textContent = m.label;
    if (m.resolved) opt.dataset.resolved = m.resolved;
    modelSel.appendChild(opt);
  }
  // Nothing to choose between until the CLI has answered; an empty dropdown
  // would just look broken.
  modelSel.hidden = list.length === 0;
}

/**
 * The effort levels belong to the *selected* model, not to the session: Haiku
 * has none and `xhigh` is not everywhere, so the list is rebuilt whenever the
 * model changes and the dropdown disappears entirely for a model that cannot
 * be asked to think harder. Offering a level the session would ignore is worse
 * than offering none.
 *
 * The blank first row is the CLI's own default, which is a real choice and not
 * the same as any named level — it is what you get back by un-picking.
 */
let effortKey = '';

function setEffortLevels(levels: string[] | undefined): void {
  const list = levels ?? [];
  const key = list.join('\u0001');
  if (key === effortKey) return;
  effortKey = key;
  const previous = effortSel.value;
  effortSel.textContent = '';
  if (list.length > 0) {
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = 'Effort: default';
    effortSel.appendChild(blank);
  }
  for (const level of list) {
    const opt = document.createElement('option');
    opt.value = level;
    opt.textContent = level;
    effortSel.appendChild(opt);
  }
  effortSel.hidden = list.length === 0;
  // Keep the level across a model change when the new model also has it.
  if (previous && list.includes(previous)) effortSel.value = previous;
}

/** What the session reports it is on, which the CLI may have changed itself. */
function selectEffort(effort: string | undefined): void {
  if (effortSel.hidden) return;
  const wanted = effort ?? '';
  if (Array.from(effortSel.options).some((o) => o.value === wanted)) effortSel.value = wanted;
}

/**
 * The CLI reports the wire id it resolved to (`claude-sonnet-4-5-…`) while the
 * list offers aliases (`sonnet`), so match on `resolved` before falling back to
 * showing the raw id — the dropdown must never name a model the session is not
 * actually on.
 */
function selectModel(model: string | undefined): void {
  if (!model || modelSel.options.length === 0) return;
  const opts = Array.from(modelSel.options);
  const match = opts.find((o) => o.value === model) ?? opts.find((o) => o.dataset.resolved === model);
  if (match) {
    modelSel.value = match.value;
    return;
  }
  const extra = document.createElement('option');
  extra.value = model;
  extra.textContent = model;
  modelSel.appendChild(extra);
  modelSel.value = model;
}

/**
 * Whether a turn is running, which is what the primary button does: Send while
 * Claude is idle, Stop while it is working. One button rather than two because
 * the pane is used at ~300px, and because "the button under the box" is where
 * the hand already is when the thing to do is call the model off.
 *
 * Enter keeps sending even while it says Stop — typing the next instruction
 * mid-turn queues it (the "N queued" chip), exactly as it does in a terminal —
 * so the interrupt never eats a message the user meant to send.
 */
let busy = false;

function setBusy(next: boolean): void {
  if (busy === next) return;
  busy = next;
  sendBtn.textContent = pendingSend ? 'Cancel queued send' : next ? 'Stop' : 'Send';
  setSendTitle();
  sendBtn.classList.toggle('stop', next);
}

/** Stop ends this conversation's reply and nothing else (#245). */
function setSendTitle(): void {
  const who = activeProvider === 'codex' ? 'Codex' : 'Claude';
  const workers = header ? ' Workers it started keep running.' : '';
  sendBtn.title = busy ? `Stop this reply: interrupts ${who} here.${workers} (Enter still queues a message)` : 'Send this message';
}

// ---- the durable agent's header (#245) ----

const table = paneApi('dashboard');
/** The *Make current* this pane is waiting to hear a refusal of. */
let makingCurrent: string | undefined;
table.onMessage((body) => {
  const m = body as HostToDashboard;
  if (m.type !== 'agentResult' || m.requestId !== makingCurrent) return;
  makingCurrent = undefined;
  if (m.error) note(m.error);
});
const agentHeader = createAgentHeader(document.getElementById('agentHdr')!, {
  open: (sessionKey) => post({ type: 'openAttempt', sessionKey }),
  newConversation: (id) => {
    table.post({ type: 'agentNewConversation', id } satisfies DashboardToHost);
    // Shown from here: a phone's table may not be listening. The old conversation keeps running.
    table.post({ type: 'openAgent', id } satisfies DashboardToHost);
  },
  makeCurrent: (id, key) => {
    makingCurrent = `head-${Date.now().toString(36)}`;
    table.post({ type: 'agentMakeCurrent', id, key, requestId: makingCurrent } satisfies DashboardToHost);
    table.post({ type: 'openAgent', id } satisfies DashboardToHost);
  },
  wake: (agentId, op) => post({ type: 'agentWake', agentId, op }),
});
let header: AgentHeaderView | undefined;
/** The driven session's composer, when the pane has one: its turn is newer than any snapshot. */
let turnState: { queued: number } | undefined;
/** Messages accepted while a turn ran; the CLI only counts them when that turn ends. */
let sentWhileBusy = 0;
let rowStatus: SessionStatus | undefined;

function queuedCount(): number {
  if (turnState) return turnState.queued + sentWhileBusy;
  // A terminal's session that is mid-turn: the send waits for it to finish.
  return pendingSend && caps?.adoptOnSend && (rowStatus === 'busy' || rowStatus === 'stuck' || rowStatus === 'blocked') ? 1 : 0;
}

/** The header and the composer's queue chip, after anything they read has changed. */
function syncTurn(): void {
  const queued = queuedCount();
  queuedEl.hidden = queued === 0;
  queuedEl.textContent = `${queued} queued`;
  agentHeader.turn(turnState ? { busy } : undefined, queued);
}

function setAgentHeader(next: AgentHeaderView | undefined): void {
  header = next;
  // Only for the current conversation does the header speak for the session's own status.
  app.classList.toggle('agent-chat', next?.shown === 'current');
  agentHeader.set(next);
  // Work filed after an earlier conversation ended has no place in it.
  workCards.setCurrent(next?.shown !== 'earlier');
  setSendTitle();
  syncTurn();
}

/**
 * Back to "nothing is running here": the state a pane starts in, and the one it
 * is put back into when it is reused for a conversation with no composer of its
 * own. Only `init` does this — a `session` push arrives every couple of seconds
 * while the store ticks and carries no composer, so resetting on those was what
 * flicked the button from Stop back to Send moments after a message was sent.
 */
function clearComposer(): void {
  setBusy(false);
  turnState = undefined;
  sentWhileBusy = 0;
  syncTurn();
}

let slashCommands: string[] = [];
function setComposer(c: ComposerState): void {
  slashCommands = activeProvider === 'claude' ? [...new Set(['compact', 'clear', 'context', ...c.slashCommands])] : [];
  if (c.permissionMode) modeSel.value = c.permissionMode;
  setModels(c.models);
  selectModel(c.model);
  // After `selectModel`, so the levels come from the row that is now showing.
  setEffortLevels(c.models?.find((m) => m.value === modelSel.value)?.effortLevels);
  selectEffort(c.effort);
  setBusy(c.busy);
  sendBtn.disabled = false; // sends queue behind a running turn, so never blocked
  // Once the turn is over, or the CLI has counted them, what was sent meanwhile is its count.
  if (!c.busy || c.queued !== (turnState?.queued ?? 0)) sentWhileBusy = 0;
  turnState = { queued: c.queued };
  syncTurn();
}

function setBanner(next: ConversationCapabilities): void {
  if (!next.estimated || activeProvider !== 'claude') {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  banner.hidden = false;
  banner.replaceChildren();
  const text = document.createElement('span');
  text.textContent =
    'Status is estimated from this Claude transcript, and permission prompts cannot be answered here. ' +
    'Install the status hooks, then restart this Claude session.';
  const install = document.createElement('button');
  install.type = 'button';
  install.textContent = 'Install status hooks';
  install.addEventListener('click', () => post({ type: 'installHooks' }));
  banner.append(text, install);
}

// ---- the task strip (#34) ----

/**
 * The task this conversation is an attempt of, or nothing.
 *
 * Kept so a click on an attempt line knows which mission it belongs to without
 * re-deriving it, and so the expanded/collapsed state survives the strip being
 * re-pushed (which happens on every tick of a running task — the diff stat
 * moves constantly, and a list that collapsed under the user each time would
 * be unusable).
 */
let task: TaskView | undefined;
let attemptsOpen = false;
let assessmentOpen = false;
let routingOpen = false;
let policyOpen = false;
let ladderOpen = false;

// ---- the durable agent's memory (#180) ----

// ---- the handoff card (#208) ----
let handoffCwd: string | undefined;
/** The blocks on screen in conversation order (earlier pages are prepended, so not the map's order). */
function orderedBlocks(): ConvBlock[] {
  const out: ConvBlock[] = [];
  for (const node of blocksEl.querySelectorAll<HTMLElement>('[data-id]')) {
    const b = node.dataset.id ? blockState.get(node.dataset.id) : undefined;
    if (b) out.push(b);
  }
  return out;
}
const handoff = createHandoffCard(document.getElementById('handoff')!, {
  openFile: (path) => post({ type: 'openFile', path }),
  showRest: () => {
    // The last reply, top aligned, so its opening paragraph (what the card showed) leads.
    const last = orderedBlocks().reverse().find((b) => b.kind === 'assistant');
    const node = last ? nodes.get(last.id) : undefined;
    if (!node) return scrollToBottom();
    stick = false;
    node.scrollIntoView({ block: 'start' });
  },
  turnPatch: () => turnPatchOf(orderedBlocks(), handoffCwd),
  showPatch: (title, patch) => showPatchView(title, patch),
  note: (text) => note(text),
  compact: () => narrow,
});

const memoryStrip = createMemoryStrip(document.getElementById('agentMemory')!, document.getElementById('memoryProposals')!, post);

// ---- task proposal cards (#81) ----

const proposalsEl = document.getElementById('proposals')!;
let proposals: TaskProposalView[] = [];
/** What the user picked on each card, so a re-render (any task ticking) keeps it. */
const proposalPicks = new Map<string, { optionId?: string; effort?: string }>();
/**
 * Cards whose button was pressed, and when. Disabled until the card goes away,
 * or for `BUSY_MS` if it does not: a start that failed says why in a dialog,
 * and the card can then be pressed again.
 */
const proposalBusy = new Map<string, number>();
const BUSY_MS = 10_000;

/**
 * An `aw task` proposal from this conversation, drawn like a question or a plan
 * and settled the same way: by a click on its own button. Nothing here takes
 * focus, so an Enter meant for the composer can never start a task.
 */
function renderProposals(): void {
  proposalsEl.replaceChildren(...delegations.map(delegationCard), ...proposals.map(proposalCard));
  proposalsEl.hidden = proposals.length === 0 && delegations.length === 0;
  for (const id of [...proposalPicks.keys()]) if (!proposals.some((p) => p.missionId === id)) proposalPicks.delete(id);
  // Busy entries are per card (`p:` or `d:` and the mission), so a delegation that became a proposal is pressable at once.
  const live = new Set([...proposals.map((p) => `p:${p.missionId}`), ...delegations.map((d) => `d:${d.missionId}`)]);
  for (const [id, at] of [...proposalBusy]) if (!live.has(id) || Date.now() - at >= BUSY_MS) proposalBusy.delete(id);
  // The summary's "Show card" buttons follow the cards that exist now.
  renderDelegated();
}

function proposalCard(p: TaskProposalView): HTMLElement {
  const el = document.createElement('div');
  el.className = 'blk ask proposal st-pending';
  el.dataset.card = p.missionId;
  const head = document.createElement('div');
  head.className = 'askhead';
  // Delegate (#82) is the handoff's name; the explicit `aw task` shortcut keeps its own.
  const routeNote = p.verdict === 'route' ? '' : ' · pick a route';
  setText(head, `${cardHead(p.missionId, p.delegated ? 'Delegated: 1 task to start' : 'Task proposal: 1 task to start')}${routeNote}`);
  const title = document.createElement('div');
  title.className = 'qtext proptitle';
  setText(title, p.title);
  el.append(head, title);

  const details = document.createElement('details');
  details.className = 'propdetails';
  const summary = document.createElement('summary');
  setText(summary, p.acceptanceCriteria.length ? `Objective and ${p.acceptanceCriteria.length} criteria` : 'Objective');
  const objective = document.createElement('div');
  objective.className = 'propobjective';
  setText(objective, p.objective);
  details.append(summary, objective);
  if (p.acceptanceCriteria.length) {
    const list = document.createElement('ul');
    for (const c of p.acceptanceCriteria) {
      const li = document.createElement('li');
      setText(li, c);
      list.appendChild(li);
    }
    details.appendChild(list);
  }
  el.appendChild(details);

  const why = document.createElement('div');
  why.className = 'asknote';
  setText(why, p.why.note && p.verdict !== 'route' ? `${p.why.summary} ${p.why.note}` : p.why.summary);
  if (p.why.rules.length) why.title = p.why.rules.map((r) => `${r.ruleId}: ${r.text}`).join('\n');
  el.appendChild(why);

  const busy = proposalBusy.has(`p:${p.missionId}`);
  const row = document.createElement('div');
  row.className = 'askrow';
  const cancel = document.createElement('button');
  cancel.className = 'askbtn';
  setText(cancel, p.delegated ? 'Cancel' : 'Cancel task');
  cancel.disabled = busy;
  cancel.addEventListener('click', () => decide(p, { kind: 'cancel' }));

  if (p.options.length === 0) {
    const none = document.createElement('div');
    none.className = 'asknote';
    setText(none, 'No model can run it: give models a tier in Preferences → Orchestration.');
    el.appendChild(none);
    row.appendChild(cancel);
    el.appendChild(row);
    return el;
  }

  const pick = proposalPicks.get(p.missionId) ?? {};
  const optionId = pick.optionId ?? p.recommended?.optionId ?? p.options[0].id;
  const option = p.options.find((o) => o.id === optionId) ?? p.options[0];

  const picks = document.createElement('div');
  picks.className = 'proppicks';
  const model = document.createElement('select');
  model.className = 'propselect';
  model.title = 'Model';
  model.disabled = busy;
  for (const o of p.options) {
    const opt = document.createElement('option');
    opt.value = o.id;
    opt.textContent = o.id === p.recommended?.optionId ? `${o.label} — recommended` : o.label;
    opt.selected = o.id === option.id;
    model.appendChild(opt);
  }
  const effort = document.createElement('select');
  effort.className = 'propselect';
  effort.title = 'Effort';
  effort.disabled = busy;
  const wantedEffort = pick.effort ?? p.recommended?.effort;
  const efforts = option.efforts;
  const chosenEffort = efforts.find((e) => e.level === wantedEffort) ?? efforts.find((e) => e.level === 'medium') ?? efforts[0];
  for (const e of efforts) {
    const opt = document.createElement('option');
    opt.value = e.level;
    opt.textContent = e.level === p.recommended?.effort && option.id === p.recommended?.optionId ? `${e.level} — recommended` : e.level;
    opt.selected = e.level === chosenEffort?.level;
    effort.appendChild(opt);
  }
  effort.hidden = efforts.length === 0;
  model.addEventListener('change', () => {
    proposalPicks.set(p.missionId, { optionId: model.value, effort: effort.value || undefined });
    renderProposals();
  });
  effort.addEventListener('change', () => {
    proposalPicks.set(p.missionId, { optionId: model.value, effort: effort.value });
    renderProposals();
  });
  picks.append(model, effort);
  el.appendChild(picks);

  const run = document.createElement('button');
  run.className = 'askbtn primary';
  const native = chosenEffort?.native;
  setText(run, `Run${native ? ` at ${native}` : ''}`);
  run.disabled = busy;
  run.addEventListener('click', () => {
    const isRecommended = option.id === p.recommended?.optionId && chosenEffort?.level === p.recommended?.effort;
    decide(p, isRecommended ? { kind: 'run' } : { kind: 'run', route: { harness: option.harness, model: option.model, ...(native ? { effort: native } : {}) } });
  });
  row.append(run, cancel);
  el.appendChild(row);
  return el;
}

function decide(p: TaskProposalView, decision: { kind: 'run'; route?: { harness: string; model: string; effort?: string } } | { kind: 'cancel' }): void {
  proposalBusy.set(`p:${p.missionId}`, Date.now());
  renderProposals();
  post({ type: 'proposalDecision', missionId: p.missionId, decision });
  setTimeout(renderProposals, BUSY_MS + 50);
}

function setProposals(next: TaskProposalView[] | undefined, nextDelegations: DelegationView[] | undefined): void {
  const cards = () => [...proposals.map((x) => `p:${x.missionId}`), ...delegations.map((d) => `d:${d.missionId}:${d.state}`)];
  const before = new Set(cards());
  proposals = next ?? [];
  delegations = nextDelegations ?? [];
  renderProposals();
  // A new card arrives at the end of the conversation (or a plan arrives in one): follow it there if the user was following.
  if (stick && cards().some((x) => !before.has(x))) scrollToBottom();
}

// ---- delegation cards (#82) ----

let delegations: DelegationView[] = [];

/**
 * A card's heading, from the live summary entry for its mission (#101) when
 * the host sent one, so the card and the summary strip cannot disagree. The
 * fallback is for a host that sends no summary.
 */
function cardHead(missionId: string, fallback: string): string {
  const w = linked.find((x) => x.missionId === missionId);
  return w ? linkedWorkText(w) : fallback;
}

function delegationFallbackHead(d: DelegationView): string {
  if (d.state === 'planning') return 'Delegated: planning';
  if (d.state === 'failed') return 'Delegated: could not be planned';
  return `Delegated: plan of ${d.tasks.length} to approve`;
}

/**
 * Work this conversation delegated (`aw delegate`) that the planner is
 * deciding on, could not plan, or planned as several tasks. Drawn like the
 * proposal card and settled the same way, by a click: nothing here takes
 * focus. One the planner keeps as one task becomes a proposal card instead.
 */
function delegationCard(d: DelegationView): HTMLElement {
  const el = document.createElement('div');
  el.className = 'blk ask proposal delegation st-pending';
  el.dataset.card = d.missionId;
  const head = document.createElement('div');
  head.className = 'askhead';
  setText(head, cardHead(d.missionId, delegationFallbackHead(d)));
  const title = document.createElement('div');
  title.className = 'qtext proptitle';
  setText(title, d.title);
  el.append(head, title);

  const details = document.createElement('details');
  details.className = 'propdetails';
  const summary = document.createElement('summary');
  setText(summary, d.acceptanceCriteria.length ? `What was delegated, and ${d.acceptanceCriteria.length} criteria` : 'What was delegated');
  const objective = document.createElement('div');
  objective.className = 'propobjective';
  setText(objective, d.objective);
  details.append(summary, objective);
  if (d.acceptanceCriteria.length) details.appendChild(bulletList(d.acceptanceCriteria));
  el.appendChild(details);

  const note = (text: string) => {
    const n = document.createElement('div');
    n.className = 'asknote';
    setText(n, text);
    el.appendChild(n);
  };
  if (d.state === 'planning') note('A read-only planner is reading the repository. Nothing runs until you approve what it proposes.');
  if (d.state === 'failed' && d.reason) note(d.reason);

  if (d.state === 'review') {
    const list = document.createElement('ol');
    list.className = 'delegtasks';
    for (const t of d.tasks) {
      const li = document.createElement('li');
      const item = document.createElement('details');
      item.className = 'propdetails';
      const s = document.createElement('summary');
      setText(s, `${t.key} · ${t.title}${t.after.length ? ` (after ${t.after.join(', ')})` : ''}`);
      const o = document.createElement('div');
      o.className = 'propobjective';
      setText(o, t.objective);
      item.append(s, o);
      if (t.acceptanceCriteria.length) item.appendChild(bulletList(t.acceptanceCriteria));
      li.appendChild(item);
      list.appendChild(li);
    }
    el.appendChild(list);
    if (d.risks.length) note(`Risks: ${d.risks.join(' · ')}`);
    for (const w of d.warnings) note(`Warning: ${w}`);
    for (const b of d.blockers) note(`Before it can start: ${b}`);
    note(
      `The tasks run one at a time on a mission branch${d.route ? `, on ${d.route} unless a task pins its own` : ''}. ` +
        'Edit the plan, or change a task’s route, in Missions.',
    );
  }

  const busy = proposalBusy.has(`d:${d.missionId}`);
  const row = document.createElement('div');
  row.className = 'askrow';
  const button = (label: string, action: DelegationAction, primary = false, enabled = true) => {
    const b = document.createElement('button');
    b.className = primary ? 'askbtn primary' : 'askbtn';
    setText(b, label);
    b.disabled = busy || !enabled;
    b.addEventListener('click', () => {
      // Opening Missions is not a decision: the card stays pressable.
      if (action !== 'open-mission') {
        proposalBusy.set(`d:${d.missionId}`, Date.now());
        renderProposals();
        setTimeout(renderProposals, BUSY_MS + 50);
      }
      post({ type: 'delegationAction', missionId: d.missionId, action });
    });
    row.appendChild(b);
  };
  if (d.state === 'review') {
    button('Approve and start', 'approve', true, d.canApprove);
    button('Edit in Missions', 'open-mission');
  }
  if (d.state === 'failed') {
    if (d.canRunAsTask) button('Run as one task', 'as-task', true);
    if (d.canPlanAgain) button('Plan again…', 'plan-again');
  }
  if (d.state === 'review' && d.canPlanAgain) button('Plan again…', 'plan-again');
  button('Cancel', 'cancel');
  el.appendChild(row);
  return el;
}

// ---- the live delegated-work summary (#101, status contract L3) ----

const delegatedEl = document.getElementById('delegated')!;
/** What this conversation delegated, one entry per mission id, as the store derived it. */
let linked: LinkedWork[] = [];
/** What the conversation's own row waits for (§3). */
let convWait: WaitInfo | undefined;
/** Whether the strip is folded to its one-line form. Per pane, not per conversation. */
let delegatedOpen = true;
/**
 * Whether this conversation is a durable agent's. Agents manage their work as
 * child conversations (#198), not missions, so their pane has no strip: a
 * backlog of old missions crowded out the conversation on a phone. Missions
 * stay reachable in #/missions.
 */
let isDurableAgent = false;

/**
 * The strip under the header: one line per mission this conversation
 * delegated, saying where that work is now (planning, awaiting approval,
 * running, awaiting results, verifying, or how it ended). It lives outside
 * `#scroll`, so it is never a message in the transcript, and it never edits
 * one: an old reply that says "waiting for your approval" stays as written,
 * and this is the current truth beside it (H1). Every word comes from the
 * derivation the table and Missions read; the pane computes nothing.
 */
function renderDelegated(): void {
  delegatedEl.replaceChildren();
  delegatedEl.hidden = linked.length === 0 || isDurableAgent;
  if (delegatedEl.hidden) return;
  const needs = linked.filter((w) => w.needsYou).length;
  const head = document.createElement('button');
  head.className = 'dwhead';
  head.setAttribute('aria-expanded', String(delegatedOpen));
  setText(head, `${delegatedOpen ? '▾' : '▸'} Delegated work · ${linked.length}${needs > 0 ? ` · ${needs} need${needs === 1 ? 's' : ''} you` : ''}`);
  head.title = delegatedOpen ? 'Fold the summary' : 'Show what this conversation delegated';
  head.addEventListener('click', () => {
    delegatedOpen = !delegatedOpen;
    renderDelegated();
  });
  delegatedEl.append(head);
  if (!delegatedOpen) return;
  const list = document.createElement('div');
  list.className = 'dwlist';
  for (const w of linked) list.append(delegatedEntry(w));
  delegatedEl.append(list);
}

function delegatedEntry(w: LinkedWork): HTMLElement {
  const el = document.createElement('div');
  el.className = `dw lt-${linkedTone(w)}${w.terminal ? ' terminal' : ''}`;
  el.dataset.mission = w.missionId;
  const certainty = w.certainty === 'unknown' ? 'unknown' : w.keyed && w.keyedEstimated ? 'inferred' : w.certainty;
  const mark = certaintyMark(certainty);

  const line = document.createElement('div');
  line.className = 'dwline';
  const phase = document.createElement('span');
  phase.className = 'dwphase';
  setText(phase, `${mark ? `${mark} ` : ''}${LINKED_PHASE_LABEL[w.phase]}`);
  phase.title = certaintyText(certainty, 'mission') + (w.keyed && w.keyedEstimated ? ' Which turn of this conversation it belongs to is estimated.' : '');
  const title = document.createElement('span');
  title.className = 'dwtitle';
  setText(title, w.title);
  title.title = w.title;
  const text = document.createElement('span');
  text.className = 'dwtext';
  setText(text, w.text);
  text.title = w.why;
  line.append(phase, title, text);
  el.append(line);

  // C1–C3 for a finished mission: three facts, never one "done".
  if (w.outcome) {
    const facts = document.createElement('div');
    facts.className = 'dwfacts';
    for (const f of outcomeFacts(w.outcome)) {
      const chip = document.createElement('span');
      chip.className = `dwfact ft-${f.tone}`;
      setText(chip, f.text);
      chip.title = f.title;
      facts.append(chip);
    }
    el.append(facts);
  }

  const acts = document.createElement('div');
  acts.className = 'dwacts';
  // §10: planning and approvals are answered on their card in this pane;
  // everything else drills into Missions.
  const cardFor = () => proposalsEl.querySelector<HTMLElement>(`[data-card="${CSS.escape(w.missionId)}"]`);
  if (drillsToConversation(w.phase) && cardFor()) {
    const show = document.createElement('button');
    show.className = 'dwbtn primary';
    setText(show, 'Show card');
    show.title = 'Scroll to its card in this conversation';
    show.addEventListener('click', () => cardFor()?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    acts.append(show);
  }
  const open = document.createElement('button');
  open.className = 'dwbtn';
  setText(open, 'Open in Missions');
  open.title = 'Show this mission in the Missions view';
  open.addEventListener('click', () => post({ type: 'delegationAction', missionId: w.missionId, action: 'open-mission' }));
  acts.append(open);
  el.append(acts);
  return el;
}

function setLinked(next: LinkedWork[] | undefined, wait: WaitInfo | undefined): void {
  linked = next ?? [];
  convWait = wait;
  // The cards' headings read the same entries; it redraws the strip too.
  renderProposals();
  setPillReason();
}

function bulletList(items: readonly string[]): HTMLElement {
  const list = document.createElement('ul');
  for (const c of items) {
    const li = document.createElement('li');
    setText(li, c);
    list.appendChild(li);
  }
  return list;
}

/**
 * "Why this route" (§9.5, #38): the rules that fired, the requirement, and the
 * candidates passed over, as the host assembled them from the stored decision.
 */
function routingPanel(r: NonNullable<TaskView['routing']>): HTMLElement {
  const box = document.createElement('div');
  box.className = 'tsroutewhy';
  const line = (cls: string, text: string) => {
    const el = document.createElement('div');
    el.className = cls;
    el.textContent = text;
    box.append(el);
    return el;
  };
  line('tsroutesum', `${r.decided}: ${r.headline}`);
  if (r.comparison) line('', r.comparison);
  if (r.requirement) line('', `Needs ${r.requirement}`);
  if (r.gates.length > 0) line('', `Gates: ${r.gates.join(', ')}`);
  if (r.note) line('', r.note);
  if (r.rules.length > 0) {
    line('tsroutehead', 'Rules');
    for (const rule of r.rules) {
      const row = line('tsrouterule', '');
      const id = document.createElement('span');
      id.className = 'tsrouteid';
      id.textContent = rule.ruleId;
      row.append(id, document.createTextNode(rule.text));
    }
  }
  if (r.fallbacks.length > 0) {
    line('tsroutehead', 'Fallbacks');
    for (const f of r.fallbacks) line('tsrouterule', f);
  }
  if (r.rejected.length > 0) {
    line('tsroutehead', 'Not chosen');
    for (const f of r.rejected) line('tsrouterule', f);
  }
  if (r.versions) line('tsroutefoot', r.versions);
  return box;
}

/**
 * The reviewer's verdict (#36): one row per acceptance criterion — its glyph,
 * the criterion as the user wrote it, and the reviewer's reason under it —
 * then any concerns. Always open: a verdict whose reasons are behind a click
 * is one the user takes on trust. DOM and `textContent` throughout, because
 * the reasons quote the code and the criteria are the user's own text.
 */
function reviewPanel(r: NonNullable<NonNullable<TaskView['verification']>['review']>): HTMLElement {
  const box = document.createElement('div');
  box.className = 'tsreview';
  const head = document.createElement('div');
  head.className = 'tsreview-head';
  head.textContent = reviewHeadText(r);
  box.append(head);
  for (const c of r.criteria) {
    const row = document.createElement('div');
    row.className = `tscrit v-${c.verdict}`;
    row.title = `${c.id}: ${c.verdict}`;
    const glyph = document.createElement('span');
    glyph.className = 'tscrit-glyph';
    glyph.textContent = CRITERION_GLYPH[c.verdict];
    const text = document.createElement('span');
    text.className = 'tscrit-text';
    text.textContent = c.text;
    row.append(glyph, text);
    if (c.why) {
      const why = document.createElement('span');
      why.className = 'tscrit-why';
      why.textContent = c.why;
      row.append(why);
    }
    box.append(row);
  }
  for (const concern of r.concerns) {
    const row = document.createElement('div');
    row.className = 'tsconcern';
    row.textContent = `⚠ ${concern}`;
    box.append(row);
  }
  return box;
}

/**
 * The assessment panel: one line per dimension, each saying its value, how
 * sure it is and who said so (§8.2). Built as DOM, like the rest of the strip,
 * because the evidence lines quote the user's own objective back at them.
 */
function assessmentPanel(a: NonNullable<TaskView['assessment']>): HTMLElement {
  const box = document.createElement('div');
  box.className = 'tsassess';
  for (const r of a.rows) {
    const row = document.createElement('div');
    row.className = r.emphasis ? 'tsassessrow loud' : 'tsassessrow';
    row.title = assessmentRowTitle(r);
    const label = document.createElement('span');
    label.className = 'tsassesslabel';
    label.textContent = r.label;
    const value = document.createElement('span');
    value.className = 'tsassessvalue';
    value.textContent = r.value;
    const meta = document.createElement('span');
    meta.className = 'tsassessmeta';
    meta.textContent = `${r.confidence} · ${r.fromLabel}`;
    row.append(label, value, meta);
    if (r.evidence) {
      const why = document.createElement('span');
      why.className = 'tsassesswhy';
      why.textContent = r.evidence;
      row.append(why);
    }
    box.append(row);
  }
  const foot: string[] = [];
  if (a.domains.length > 0) foot.push(a.domains.join(', '));
  if (a.requires.length > 0) foot.push(`needs ${a.requires.join(', ')}`);
  if (a.note) foot.push(a.note);
  if (foot.length > 0) {
    const f = document.createElement('div');
    f.className = 'tsassessfoot';
    f.textContent = foot.join(' · ');
    f.title = `assessor ${a.assessorVersion}`;
    box.append(f);
  }
  return box;
}

/**
 * The policy panel (#40): each value in force with the scope that set it, the
 * dimensions escalation will not move, and every change since the mission
 * started. The same wrapping list as the assessment, for the same 300px.
 */
function policyPanel(p: NonNullable<TaskView['policy']>): HTMLElement {
  const box = document.createElement('div');
  box.className = 'tsassess tspolicy';
  for (const l of p.lines) {
    const row = document.createElement('div');
    row.className = 'tsassessrow';
    const label = document.createElement('span');
    label.className = 'tsassesslabel';
    label.textContent = l.label;
    const value = document.createElement('span');
    value.className = 'tsassessvalue';
    value.textContent = l.value;
    const from = document.createElement('span');
    from.className = 'tsassessmeta';
    from.textContent = l.from;
    row.append(label, value, from);
    box.append(row);
  }
  const foot: string[] = [];
  if (p.frozen.length > 0) foot.push(`Pinned, so escalation will not change: ${p.frozen.join(', ')}`);
  if (p.lines.length === 0) foot.push('Nothing is pinned or capped.');
  for (const text of foot) {
    const f = document.createElement('div');
    f.className = 'tsassessfoot';
    f.textContent = text;
    box.append(f);
  }
  for (const c of p.changes) {
    const row = document.createElement('div');
    row.className = c.pending ? 'tsassessfoot tspolicychange pending' : 'tsassessfoot tspolicychange';
    row.textContent = `${new Date(c.at).toLocaleString()} — ${policyChangeLine(c)}`;
    box.append(row);
  }
  return box;
}

/**
 * The escalation ladder (#41): every step after every failed attempt, in the
 * order it was decided, skipped steps included with what stopped them.
 */
function ladderPanel(e: NonNullable<TaskView['escalation']>): HTMLElement {
  const box = document.createElement('div');
  box.className = 'tsassess tsladder';
  for (const s of e.steps) {
    const row = document.createElement('div');
    row.className = s.blockedBy ? 'tsassessfoot tsladderstep blocked' : s.pending ? 'tsassessfoot tsladderstep pending' : 'tsassessfoot tsladderstep';
    row.textContent = escalationStepLine(s);
    row.title = s.pending?.at ? `${new Date(s.at).toLocaleString()} · due ${new Date(s.pending.at).toLocaleTimeString()}` : new Date(s.at).toLocaleString();
    box.append(row);
  }
  return box;
}

/**
 * Draw the strip.
 *
 * Built as DOM rather than as HTML for the reason the rest of this pane is:
 * the objective and the branch are the user's own words and paths, and the
 * only way to be sure they are never parsed as markup is never to concatenate
 * them into any. Every string here goes in through `textContent`.
 *
 * What the strip says is decided in `shared/orchestration/taskView.ts`; this
 * function decides only where it goes on screen.
 */
function renderTask(): void {
  taskStrip.replaceChildren();
  if (!task) {
    taskStrip.hidden = true;
    return;
  }
  taskStrip.hidden = false;
  const t = task;

  const head = document.createElement('div');
  head.className = 'tshead';
  const title = document.createElement('span');
  title.className = 'tstitle';
  title.textContent = t.title;
  title.title = t.objective;
  const state = document.createElement('span');
  state.className = `tschip st-${t.state}`;
  state.textContent = taskStateLabel(t.state);
  if (t.stateReason) state.title = t.stateReason;
  head.append(title, state);

  if (t.route) {
    const route = document.createElement('span');
    route.className = routeIsLoud(t.route) ? 'tschip route loud' : 'tschip route';
    const marker = routeModeMarker(t.route.mode);
    route.textContent = marker ? `${routeChipText(t.route)} · ${marker}` : routeChipText(t.route);
    route.title = routeChipTitle(t.route);
    head.append(route);
  }
  if (t.assessment) {
    const a = document.createElement('span');
    a.className = t.assessment.rows.some((r) => r.emphasis) ? 'tschip assess loud' : 'tschip assess';
    a.textContent = t.assessment.summary;
    a.title = assessmentChipTitle(t.assessment);
    head.append(a);
  }
  if (t.attempt) {
    const n = document.createElement('span');
    n.className = 'tschip';
    n.textContent = `attempt ${t.attempt.n}/${t.attempt.of}`;
    head.append(n);
  }
  // Pins and caps (#40): the limits the next attempt runs under, visible
  // without opening anything, so "capped at standard" is never a surprise.
  if (t.policy?.chip) {
    const p = document.createElement('span');
    p.className = t.policy.conflicts.length > 0 ? 'tschip policy loud' : 'tschip policy';
    p.textContent = t.policy.chip;
    p.title = t.policy.lines.map((l) => `${l.label}: ${l.value} (${l.from})`).join('\n');
    head.append(p);
  }
  // Escalation (#41): how many automatic steps it has taken, loud once one changed the route.
  if (t.escalation) {
    const e = document.createElement('span');
    e.className = t.escalation.loud ? 'tschip ladder loud' : 'tschip ladder';
    e.textContent = t.escalation.chip;
    e.title = t.escalation.steps.map(escalationStepLine).join('\n');
    head.append(e);
  }
  // The verdict, last on the line: what the checks made of the result (#35).
  if (t.verification) {
    const v = document.createElement('span');
    v.className = `tschip verify v-${t.verification.verdict}`;
    v.textContent = `${t.verification.glyph} ${t.verification.text}`;
    v.title = t.verification.title;
    head.append(v);
  }
  taskStrip.append(head);

  // The second line: where the work is. A branch and a diff stat are what tell
  // the user whether there is anything to look at yet.
  const meta = document.createElement('div');
  meta.className = 'tsmeta';
  const bits: string[] = [];
  if (t.branch) bits.push(t.branch);
  if (t.worktreeState === 'missing') bits.push('worktree missing');
  const diff = diffStatText(t.diff);
  if (diff) bits.push(diff);
  if (bits.length > 0) {
    meta.textContent = bits.join(' · ');
    if (t.worktreePath) meta.title = t.worktreePath;
    taskStrip.append(meta);
  }

  // A policy change mid-mission is shown in the header (§10.2): the latest,
  // with the attempt it applies from; the panel lists them all. A conflict
  // left standing stops the next attempt, so it is said outright.
  if (t.policy) {
    for (const c of t.policy.conflicts) {
      const line = document.createElement('div');
      line.className = 'tsmeta policy-conflict';
      line.textContent = c;
      taskStrip.append(line);
    }
    const last = t.policy.changes.at(-1);
    if (last) {
      const line = document.createElement('div');
      line.className = last.pending ? 'tsmeta policy-changed pending' : 'tsmeta policy-changed';
      const more = t.policy.changes.length > 1 ? ` (${t.policy.changes.length} changes)` : '';
      line.textContent = `${policyChangeLine(last)}${more}`;
      line.title = new Date(last.at).toLocaleString();
      taskStrip.append(line);
    }
  }

  // The buttons come before the verdict's working: a review list can run to a
  // screen on a phone, and what can be done must not be below it.
  const actions = document.createElement('div');
  actions.className = 'tsactions';
  if (t.verification?.logPath) {
    const logPath = t.verification.logPath;
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'tsbtn';
    open.textContent = 'Open log';
    open.title = logPath;
    open.addEventListener('click', () => post({ type: 'openFile', path: logPath }));
    actions.append(open);
  }
  for (const a of TASK_STRIP_ACTIONS) {
    if (!t.actions.includes(a)) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = a === 'cancel' ? 'tsbtn danger' : 'tsbtn';
    b.textContent = TASK_ACTION_LABEL[a];
    b.addEventListener('click', () => post({ type: 'taskAction', missionId: t.missionId, taskId: t.taskId, action: a }));
    actions.append(b);
  }
  // More than one attempt is history worth reaching; one is the conversation
  // already on screen, and a disclosure that opens onto itself is noise.
  if (t.attempts.length > 1) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tsbtn link';
    toggle.setAttribute('aria-expanded', String(attemptsOpen));
    toggle.textContent = attemptsOpen ? 'Hide attempts' : `${t.attempts.length} attempts`;
    toggle.addEventListener('click', () => {
      attemptsOpen = !attemptsOpen;
      renderTask();
    });
    actions.append(toggle);
  }
  // The assessment is what the router will act on from #38, so it is reachable
  // rather than only a tooltip: a person has to be able to see a `critical`
  // risk and where it came from before they trust anything routed by it.
  if (t.assessment) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tsbtn link';
    toggle.setAttribute('aria-expanded', String(assessmentOpen));
    toggle.textContent = assessmentOpen ? 'Hide assessment' : 'Assessment';
    toggle.addEventListener('click', () => {
      assessmentOpen = !assessmentOpen;
      renderTask();
    });
    actions.append(toggle);
  }
  // Why this route: reachable from the strip as well as the chip's tooltip,
  // because a tooltip cannot be read at leisure or copied (#38).
  if (t.routing) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tsbtn link';
    toggle.setAttribute('aria-expanded', String(routingOpen));
    toggle.textContent = routingOpen ? 'Hide route' : 'Why this route';
    toggle.addEventListener('click', () => {
      routingOpen = !routingOpen;
      renderTask();
    });
    actions.append(toggle);
  }
  if (t.policy) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tsbtn link';
    toggle.setAttribute('aria-expanded', String(policyOpen));
    toggle.textContent = policyOpen ? 'Hide policy' : 'Pins & caps';
    toggle.addEventListener('click', () => {
      policyOpen = !policyOpen;
      renderTask();
    });
    actions.append(toggle);
  }
  if (t.escalation) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tsbtn link';
    toggle.setAttribute('aria-expanded', String(ladderOpen));
    toggle.textContent = ladderOpen ? 'Hide escalation' : 'Escalation';
    toggle.addEventListener('click', () => {
      ladderOpen = !ladderOpen;
      renderTask();
    });
    actions.append(toggle);
  }
  if (actions.childElementCount > 0) taskStrip.append(actions);

  if (ladderOpen && t.escalation) taskStrip.append(ladderPanel(t.escalation));
  if (policyOpen && t.policy) taskStrip.append(policyPanel(t.policy));
  if (routingOpen && t.routing) taskStrip.append(routingPanel(t.routing));
  if (assessmentOpen && t.assessment) taskStrip.append(assessmentPanel(t.assessment));

  if (attemptsOpen && t.attempts.length > 1) {
    const list = document.createElement('div');
    list.className = 'tsattempts';
    for (const a of t.attempts) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = a.current ? 'tsattempt current' : 'tsattempt';
      row.textContent = attemptLine(a, t.attempts.length, Date.now());
      // An attempt whose session is gone has nothing to open; it still shows,
      // because the fact that it happened is the point of the list.
      if (a.sessionKey) {
        const key = a.sessionKey;
        row.addEventListener('click', () => post({ type: 'openAttempt', sessionKey: key }));
      } else {
        row.disabled = true;
        row.title = 'This attempt’s session is no longer on this machine.';
      }
      list.append(row);
    }
    taskStrip.append(list);
  }

  // Why the verdict is what it is: one line per stage, plus the reason a
  // failure is not being blamed on the attempt when it is not (#35). A
  // verdict with no working shown is one the user has to take on trust.
  if (t.verification) {
    const v = t.verification;
    if (v.baseIsRed) {
      const note = document.createElement('div');
      note.className = 'tsmeta base-red';
      note.textContent = 'A check fails on the base commit too — the repository was already red.';
      taskStrip.append(note);
    }
    if (v.stages.length > 0) {
      const list = document.createElement('div');
      list.className = 'tsstages';
      for (const line of v.stages) {
        const row = document.createElement('div');
        row.className = 'tsstage';
        row.textContent = line;
        list.append(row);
      }
      taskStrip.append(list);
    }
    if (v.review) taskStrip.append(reviewPanel(v.review));
  }
}

function autoGrow(): void {
  msgEl.style.height = 'auto';
  // Shorter in the compact form: with a phone's keyboard up there is little
  // left above it, and the composer must not take the transcript's last line.
  // The compact form's ceiling scales with the pane (up to 40% of its height) so a long message stays readable.
  const max = narrow ? Math.min(MAX_COMPOSER_NARROW_MAX_PX, Math.max(MAX_COMPOSER_NARROW_PX, Math.round(app.clientHeight * 0.4))) : MAX_COMPOSER_PX;
  msgEl.style.height = `${Math.min(msgEl.scrollHeight, max)}px`;
}

// ---- @ mentions ----

/**
 * The `@token` the caret is sitting in, or nothing.
 *
 * Anchored to a word boundary so an email address or a decorator does not open
 * the picker, and stopped at whitespace so the token ends where the path does.
 * Exported shape: where it starts, and what has been typed so far.
 */
function mentionAt(value: string, caret: number): { start: number; query: string } | undefined {
  const upto = value.slice(0, caret);
  const at = upto.lastIndexOf('@');
  if (at < 0) return undefined;
  // Only after whitespace or at the very start: `foo@bar` is not a mention.
  if (at > 0 && !/\s/.test(upto[at - 1])) return undefined;
  const query = upto.slice(at + 1);
  if (/\s/.test(query)) return undefined;
  return { start: at, query };
}

let mentionFiles: string[] = [];
let mentionIndex = 0;
/** The token the current list belongs to, so a stale answer is ignored. */
let mentionQuery: string | undefined;

function mentionsOpen(): boolean {
  return !mentionsEl.hidden;
}

function closeMentions(): void {
  mentionsEl.hidden = true;
  mentionFiles = [];
  mentionQuery = undefined;
}

function renderMentions(): void {
  mentionsEl.textContent = '';
  if (mentionFiles.length === 0) {
    mentionsEl.hidden = true;
    return;
  }
  mentionFiles.forEach((file, i) => {
    const row = document.createElement('div');
    row.className = i === mentionIndex ? 'mrow on' : 'mrow';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(i === mentionIndex));

    // Basename bold, directory muted: the name is what is being looked for and
    // the path is how you tell two files of that name apart.
    const slash = file.lastIndexOf('/');
    const dir = document.createElement('span');
    dir.className = 'mdir';
    setText(dir, slash < 0 ? '' : file.slice(0, slash + 1));
    const name = document.createElement('span');
    name.className = 'mname';
    setText(name, slash < 0 ? file : file.slice(slash + 1));

    row.append(name, dir);
    row.addEventListener('mousedown', (e) => {
      // mousedown, not click: the textarea must not lose focus first.
      e.preventDefault();
      acceptMention(i);
    });
    mentionsEl.appendChild(row);
  });
  mentionsEl.hidden = false;
}

function acceptMention(i: number): void {
  const file = mentionFiles[i];
  const here = mentionAt(msgEl.value, msgEl.selectionStart ?? 0);
  if (!file || !here) return closeMentions();
  const before = msgEl.value.slice(0, here.start);
  const after = msgEl.value.slice((msgEl.selectionStart ?? 0));
  // A trailing space: a mention is nearly always followed by more sentence.
  msgEl.value = `${before}@${file} ${after}`;
  const caret = before.length + file.length + 2;
  msgEl.setSelectionRange(caret, caret);
  closeMentions();
  autoGrow();
  draftChanged();
  msgEl.focus();
}

function updateMentions(): void {
  const here = mentionAt(msgEl.value, msgEl.selectionStart ?? 0);
  if (!here) return closeMentions();
  mentionQuery = here.query;
  post({ type: 'fileSuggest', query: here.query });
}

msgEl.addEventListener('input', updateMentions);
// Moving the caret out of a token closes the picker; typing is handled above.
msgEl.addEventListener('click', () => {
  if (mentionsOpen()) updateMentions();
});

// ---- attachments ----

/** Pasted images waiting to go with the next message, newest last. */
let attachments: ImageAttachment[] = [];

/**
 * Uploaded files waiting to go with the next message: a tile each, like an image. The host path
 * becomes an `@` mention at send time, so the box holds only what the user typed.
 */
interface FileChip {
  /** On the host: where the upload was staged. */
  path: string;
  /** What the user picked, for the tile. */
  name: string;
}
let fileChips: FileChip[] = [];

function renderAttachments(): void {
  draftChanged(); // every change to what is attached is drawn here
  attachmentsEl.hidden = attachments.length === 0 && fileChips.length === 0;
  attachmentsEl.textContent = '';
  fileChips.forEach((f, i) => {
    const chip = document.createElement('div');
    chip.className = 'attach attachfile';
    chip.title = f.name;

    const ext = document.createElement('span');
    ext.className = 'attachext';
    const dot = f.name.lastIndexOf('.');
    ext.textContent = dot > 0 && dot < f.name.length - 1 ? f.name.slice(dot + 1, dot + 6).toUpperCase() : 'FILE';
    chip.appendChild(ext);

    const label = document.createElement('span');
    label.className = 'attachname';
    label.textContent = f.name;
    chip.appendChild(label);

    const x = document.createElement('button');
    x.className = 'attachx';
    x.textContent = '✕';
    x.title = `Remove ${f.name}`;
    x.setAttribute('aria-label', `Remove attached file ${f.name}`);
    x.addEventListener('click', () => {
      fileChips.splice(i, 1);
      renderAttachments();
      msgEl.focus();
    });
    chip.appendChild(x);

    attachmentsEl.appendChild(chip);
  });
  attachments.forEach((img, i) => {
    const chip = document.createElement('div');
    chip.className = 'attach';

    // `img-src` allows `data:`, so the thumbnail is the image itself rather
    // than a paperclip: what was pasted is worth seeing before it is sent.
    const thumb = document.createElement('img');
    thumb.src = `data:${img.mediaType};base64,${img.data}`;
    thumb.alt = `Attached image ${i + 1}`;
    chip.appendChild(thumb);

    const x = document.createElement('button');
    x.className = 'attachx';
    x.textContent = '✕';
    x.title = 'Remove this image';
    x.setAttribute('aria-label', `Remove attached image ${i + 1}`);
    x.addEventListener('click', () => {
      attachments.splice(i, 1);
      renderAttachments();
      msgEl.focus();
    });
    chip.appendChild(x);

    attachmentsEl.appendChild(chip);
  });
}

/**
 * The paperclip. Images could already be pasted or dropped; neither helps when
 * the thing you want is in a folder rather than on the clipboard.
 *
 * The real `<input type="file">` is hidden and clicked through, because a file
 * input cannot be styled into anything that belongs next to the mic — and the
 * value is cleared afterwards so picking the same file twice in a row still
 * fires a `change`.
 */
attachBtn.addEventListener('click', () => attachPick.click());
if (isRemoteHost) {
  // A remote browser can send any file: images stay inline, the rest go to the host (#139).
  attachPick.removeAttribute('accept');
  attachBtn.title = 'Attach a file';
  attachBtn.setAttribute('aria-label', 'Attach a file');
}
attachPick.addEventListener('change', () => {
  addFiles(Array.from(attachPick.files ?? []));
  attachPick.value = '';
  msgEl.focus();
});

const isImageFile = (f: File): boolean => IMAGE_MEDIA_TYPES.includes(f.type as (typeof IMAGE_MEDIA_TYPES)[number]);

/**
 * Files from a picker or a drop with no paths. Images are read here, as ever.
 * In a remote browser anything else is uploaded and then referred to by the
 * host path the upload was answered with, which `dropPaths` turns into a
 * mention like any other (the host refuses any other path from a remote
 * browser: what it names is on this device, not on the host).
 */
function addFiles(files: File[]): void {
  for (const f of files) {
    if (isImageFile(f) || !isRemoteHost) addImageFile(f);
    else void uploadAndMention(f);
  }
}

async function uploadAndMention(file: File): Promise<void> {
  try {
    const uploaded = await uploadFile(file, activeSession || 'none', (chunk) => post({ type: 'uploadChunk', ...chunk }));
    fileChips.push({ path: uploaded.path, name: uploaded.name || file.name });
    renderAttachments();
  } catch (err) {
    note(err instanceof Error ? err.message : `Could not upload ${file.name}.`);
  }
}

/** Read one clipboard/dropped file into the shape the wire wants. */
function addImageFile(file: File): void {
  if (!IMAGE_MEDIA_TYPES.includes(file.type as (typeof IMAGE_MEDIA_TYPES)[number])) {
    note(`Agent Wrangler cannot send ${file.type || 'that file'} — images only (PNG, JPEG, GIF, WebP).`);
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    // A data URL is `data:<type>;base64,<payload>`; the API wants the payload.
    const data = String(reader.result).split(',')[1] ?? '';
    if (decodedBytes(data) > MAX_IMAGE_BYTES) {
      // Refused here rather than by the API, which would reject it as a failed
      // turn long after the paste, when the image is no longer on the clipboard.
      note(`That image is too large to send (limit ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MB).`);
      return;
    }
    attachments.push({ mediaType: file.type, data });
    renderAttachments();
  };
  reader.readAsDataURL(file);
}

function note(text: string): void {
  appendBlocks([{ kind: 'note', id: `n${Date.now()}`, tone: 'warn', text }]);
}

msgEl.addEventListener('paste', (e: ClipboardEvent) => {
  const files = Array.from(e.clipboardData?.items ?? [])
    .filter((it) => it.kind === 'file')
    .map((it) => it.getAsFile())
    .filter((f): f is File => f !== null);
  if (files.length === 0) return; // ordinary text paste, leave it alone
  e.preventDefault();
  addFiles(files);
});

// ---- drag and drop ----

/**
 * Dropping files on the pane is the composer's other way in: an image becomes
 * an attachment, exactly as a paste does, and anything else — a source file, a
 * folder — is written into the box as an `@` mention, which is what dragging a
 * file into the TUI does.
 *
 * The *path* is what makes the second half possible, and a dropped `File` in a
 * webview does not have one, so the paths come from `text/uri-list` — the
 * Finder and VSCode's own explorer both set it. Only a drop with no path at
 * all (an image dragged straight out of another app) falls back to reading the
 * bytes here, which is why that path still only takes images.
 *
 * The whole pane is the target rather than the textarea: at 300px the box is a
 * couple of lines tall, and aiming at it is not the point of the gesture.
 */
function dropTypes(t: DataTransfer | null): boolean {
  if (!t || composerWrite.hidden) return false; // read-only: nothing to drop into
  return t.types.includes('Files') || t.types.includes('text/uri-list') || t.types.includes('resourceurls');
}

/** Paths named by a drop, best source first. Empty when it carries none. */
function droppedPaths(t: DataTransfer): string[] {
  const uris = fileUrisToPaths(t.getData('text/uri-list'));
  if (uris.length > 0) return uris;
  // VSCode's own drags also carry a JSON array of resource URIs, under a name
  // that has been spelled both ways.
  const raw = t.getData('resourceurls') || t.getData('ResourceURLs');
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((u): u is string => typeof u === 'string')
      .map(fileUriToPath)
      .filter((p): p is string => p !== undefined);
  } catch {
    return [];
  }
}

/**
 * `dragleave` fires on every element the pointer crosses on the way through, so
 * the highlight is counted in and out rather than turned off by the first one.
 */
let dragDepth = 0;

function endDrag(): void {
  dragDepth = 0;
  composerInput.classList.remove('dropping');
}

app.addEventListener('dragenter', (e: DragEvent) => {
  if (!dropTypes(e.dataTransfer)) return;
  e.preventDefault();
  dragDepth++;
  composerInput.classList.add('dropping');
});

app.addEventListener('dragover', (e: DragEvent) => {
  if (!dropTypes(e.dataTransfer)) return;
  e.preventDefault(); // without this the drop never arrives
  e.dataTransfer!.dropEffect = 'copy';
});

app.addEventListener('dragleave', () => {
  if (dragDepth > 0 && --dragDepth === 0) endDrag();
});

app.addEventListener('dragend', endDrag);

app.addEventListener('drop', (e: DragEvent) => {
  const t = e.dataTransfer;
  if (!dropTypes(t)) return;
  e.preventDefault();
  endDrag();

  // A remote browser's paths are on its own device, never the host's.
  const paths = isRemoteHost ? [] : droppedPaths(t!);
  if (paths.length > 0) {
    // The host says what each one turns into; it comes back as `dropped`.
    post({ type: 'dropPaths', paths });
    msgEl.focus();
    return;
  }

  // No path came with the drop, so there is nothing to mention and the bytes
  // are all we have — which only helps for an image.
  const files = Array.from(t!.files);
  if (isRemoteHost) {
    addFiles(files);
    msgEl.focus();
    return;
  }
  const images = files.filter((f) => IMAGE_MEDIA_TYPES.includes(f.type as (typeof IMAGE_MEDIA_TYPES)[number]));
  for (const f of images) addImageFile(f);
  const rest = files.length - images.length;
  if (rest > 0) {
    note(
      `${rest === 1 ? 'That file' : `${rest} of those files`} arrived without a path, so only an image could be taken from it.`,
    );
  }
  msgEl.focus();
});

/** Write dropped paths into the box as a run of mentions, at the caret. */
function insertMentions(mentions: string[]): void {
  if (mentions.length === 0) return;
  closeMentions();
  const text = mentions.join(' ');
  const start = msgEl.selectionStart ?? msgEl.value.length;
  const end = msgEl.selectionEnd ?? start;
  const before = msgEl.value.slice(0, start);
  const after = msgEl.value.slice(end);
  // A mention has to stay a word of its own, and a drop usually lands in the
  // middle of a half-typed sentence.
  const lead = before === '' || /\s$/.test(before) ? '' : ' ';
  const tail = after.startsWith(' ') || after === '' ? '' : ' ';
  msgEl.value = `${before}${lead}${text}${tail}${after}`;
  const caret = before.length + lead.length + text.length;
  msgEl.setSelectionRange(caret, caret);
  autoGrow();
  draftChanged();
  msgEl.focus();
}

let activeSession = '';
/** The durable agent holding the conversation on screen, as last announced (#240). */
let shownAgentId: string | undefined;
let activeProvider = 'claude';
const drafts = new Map<string, Draft<ImageAttachment, FileChip>>();
// Drafts outlive the page (#240): the map is this page's copy, the store is what a reload reads.
const draftStore = createDraftStore<ImageAttachment, FileChip>(pageStorage());
let draftTimer: ReturnType<typeof setTimeout> | undefined;

function pageStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined; // storage blocked: drafts last as long as the page
  }
}

/** A conversation with no session id yet shares its key with the next such one, so it is not stored. */
const storable = (key: string): boolean => key !== '' && !key.endsWith(':pending');

function setDraft(key: string, draft: Draft<ImageAttachment, FileChip>): void {
  drafts.set(key, draft);
  if (storable(key)) draftStore.save(key, draft);
}

function dropDraft(key: string): void {
  drafts.delete(key);
  draftStore.save(key, undefined);
}

const draftFor = (key: string): Draft<ImageAttachment, FileChip> | undefined => drafts.get(key) ?? (storable(key) ? draftStore.load(key) : undefined);

/** What the composer holds now, filed under the conversation it is for. */
function keepDraft(): void {
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = undefined;
  if (activeSession) setDraft(activeSession, { text: msgEl.value, images: [...attachments], files: [...fileChips] });
}

/** The composer changed: file it shortly, not on every keystroke. */
function draftChanged(): void {
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(keepDraft, DRAFT_SAVE_MS);
}

// A reload, a closed tab or a phone put to sleep inside that wait.
window.addEventListener('pagehide', keepDraft);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) keepDraft();
});
/** `quick`: a chip or an offered reply sent it, so the draft in the box is not the message and stays. */
let pendingSend: { id: string; text: string; session: string; quick?: true; whileBusy?: boolean } | undefined;

// One-click replies (#231): the agent's offers and the pinned chips.
const shortcuts = mountShortcuts(document.getElementById('offers')!, document.getElementById('replyChips')!, {
  canSend: () => !pendingSend && caps?.canSend === true,
  send: sendQuick,
  insert: (text) => {
    msgEl.value = msgEl.value.trim() ? `${msgEl.value.replace(/\s+$/, '')} ${text}` : text;
    autoGrow();
    draftChanged();
    msgEl.focus();
    msgEl.setSelectionRange(msgEl.value.length, msgEl.value.length);
  },
  openUrl: (url) => post({ type: 'openExternal', url }),
  runOffer: (offerId) => post({ type: 'runOffer', offerId }),
});

/** Send a chip's text as its own message, leaving whatever is in the box alone. */
function sendQuick(text: string): void {
  if (pendingSend || !caps?.canSend) return;
  const requestId = String(Date.now());
  pendingSend = { id: requestId, text, session: activeSession, quick: true, whileBusy: busy };
  post({ type: 'send', requestId, sessionKey: activeSession, text });
  sendBtn.textContent = 'Cancel queued send';
  msgEl.readOnly = true;
  shortcuts.refresh();
  syncTurn();
}

function sendMessage(): void {
  if (pendingSend) { post({ type: 'cancelSend' }); return; }
  // Uploaded files go as mentions after what was typed, as a dropped file would.
  const text = [msgEl.value.trim(), ...fileChips.map((f) => mentionForPath('', f.path))].filter((t) => t !== '').join(' ');
  // An image or a file on its own is a real message; only all being empty is a no-op.
  if (!text && attachments.length === 0) return;
  const requestId = String(Date.now());
  pendingSend = { id: requestId, text: msgEl.value, session: activeSession, whileBusy: busy };
  post({ type: 'send', requestId, sessionKey: activeSession, text, images: attachments.length > 0 ? attachments : undefined });
  sendBtn.textContent = 'Cancel queued send';
  msgEl.readOnly = true;
  shortcuts.refresh();
  syncTurn();
  return;
}

// ---- dictation ----

type MicState = 'idle' | 'recording' | 'transcribing';
let micState: MicState = 'idle';
// Set when Send is clicked mid-dictation: the recording stops like a normal
// mic-button stop, but once the transcript lands it goes straight out instead
// of just filling the box.
let sendAfterDictation = false;

const MIC_LABEL: Record<MicState, string> = {
  idle: 'Dictate a message',
  recording: 'Stop recording and put the text in the box (does not send)',
  transcribing: 'Finishing transcription…',
};

/**
 * What the strip above the text shows. The preview lives there and never in
 * the textarea: it is provisional, and putting it in the box would mean either
 * rewriting the user's draft on every revision or leaving stale words behind
 * when a revision shortened. The box only ever receives the final text, once.
 */
const dict = {
  /** Session the recording was started in; the final text goes to its draft. */
  session: '',
  livePreview: true,
  text: '',
  recordedMs: 0,
  coveredMs: 0,
  previewError: undefined as string | undefined,
  /** A result or problem to show once the recording is over. */
  flash: undefined as { tone: 'error' | 'info'; text: string } | undefined,
  flashTimer: undefined as number | undefined,
};

function setMicState(state: MicState, message?: string): void {
  micState = state;
  micBtn.classList.toggle('recording', state === 'recording');
  micBtn.classList.toggle('busy', state === 'transcribing');
  // Only `transcribing` disables it: while recording the button is the way to
  // stop, and disabling it there would trap the microphone open.
  micBtn.disabled = state === 'transcribing';
  micBtn.title = message ?? MIC_LABEL[state];
  micBtn.setAttribute('aria-label', message ?? MIC_LABEL[state]);
  renderDictation();
}

function flashDictation(tone: 'error' | 'info', text: string): void {
  if (dict.flashTimer !== undefined) window.clearTimeout(dict.flashTimer);
  dict.flash = { tone, text };
  // Errors stay long enough to read a sentence about System Settings; a
  // "nothing heard" is a glance.
  dict.flashTimer = window.setTimeout(clearDictationFlash, tone === 'error' ? 12000 : 4000);
  renderDictation();
}

function clearDictationFlash(): void {
  if (dict.flashTimer !== undefined) window.clearTimeout(dict.flashTimer);
  dict.flashTimer = undefined;
  dict.flash = undefined;
  renderDictation();
}

dictClose.addEventListener('click', clearDictationFlash);

function renderDictation(): void {
  dictEl.classList.remove('live', 'busy', 'warn', 'error', 'info');
  if (micState === 'idle') {
    if (!dict.flash) {
      dictEl.hidden = true;
      return;
    }
    dictEl.hidden = false;
    dictEl.classList.add(dict.flash.tone);
    dictLabel.textContent = dict.flash.text;
    dictDetail.hidden = true;
    dictText.hidden = true;
    dictClose.hidden = false;
    return;
  }
  const view = describeDictation({
    state: micState,
    livePreview: dict.livePreview,
    recordedMs: dict.recordedMs,
    coveredMs: dict.coveredMs,
    previewError: dict.previewError,
    elsewhere: dict.session !== '' && dict.session !== activeSession,
  });
  dictEl.hidden = false;
  dictEl.classList.add(view.tone);
  dictLabel.textContent = view.label;
  dictDetail.hidden = !view.detail;
  dictDetail.textContent = view.detail ?? '';
  dictClose.hidden = true;
  dictText.hidden = !dict.livePreview;
  dictText.classList.toggle('empty', dict.text === '');
  dictText.textContent =
    dict.text || (micState === 'recording' ? 'Speak — words appear here as they are recognised.' : '');
  // Newest words are the ones being checked, so keep them in view when a long
  // dictation outgrows the strip's few lines.
  dictText.scrollTop = dictText.scrollHeight;
}

function resetDictationPreview(): void {
  dict.text = '';
  dict.recordedMs = 0;
  dict.coveredMs = 0;
  dict.previewError = undefined;
}

/**
 * Put the final text in the composer of the conversation it was dictated in,
 * at the caret, without removing anything already typed. If the pane has moved
 * to another conversation meanwhile, it goes into that conversation's saved
 * draft instead, so it is waiting there on the way back.
 */
function deliverDictated(text: string): void {
  const target = dict.session;
  if (target && target !== activeSession) {
    const draft = draftFor(target) ?? { text: '', images: [], files: [] };
    setDraft(target, { ...draft, text: spliceDictation(draft.text, draft.text.length, text).value });
    note('Dictation finished after you switched conversations; the text is in the draft of the one you left.');
    return;
  }
  // The end of a selection, never the selection itself: see `spliceDictation`.
  const caret = msgEl.selectionEnd ?? msgEl.value.length;
  const next = spliceDictation(msgEl.value, caret, text);
  msgEl.value = next.value;
  msgEl.setSelectionRange(next.caret, next.caret);
  autoGrow();
  draftChanged();
  msgEl.focus();
}

function startDictation(): void {
  clearDictationFlash();
  resetDictationPreview();
  dict.session = activeSession;
  dict.livePreview = true;
  // Optimistic: the host confirms with a `dictation` message, and turns it
  // back if a tool is missing. Waiting for that first would make the button
  // feel dead for as long as it takes to find ffmpeg.
  setMicState('recording');
  if (browserMic) {
    // A browser records its own device's microphone (#141); no previews.
    dict.livePreview = false;
    browserMic.start().catch((e: unknown) => onDictationMessage({ type: 'dictation', state: 'idle', message: (e as Error).message }));
    return;
  }
  post({ type: 'dictate', action: 'start' });
}

/** Stop and transcribe. Only ever fills the box — sending stays a separate act. */
function stopDictation(): void {
  if (micState !== 'recording') return;
  setMicState('transcribing');
  if (browserMic) {
    browserMic.stop().then(
      // `undefined`: sent over the relay, the host answers with a `dictation` message.
      (text) => {
        if (text !== undefined) onDictationMessage({ type: 'dictation', state: 'idle', text });
      },
      (e: unknown) => onDictationMessage({ type: 'dictation', state: 'idle', message: (e as Error).message }),
    );
    return;
  }
  post({ type: 'dictate', action: 'stop' });
}

/** In a browser the microphone is the browser's; in the window the host's. */
const browserMic = isBrowserHost()
  ? createBrowserDictation({
      sendAudio: (audio) => post({ type: 'dictateAudio', ...audio }),
      onLimit: () => {
        if (micState === 'recording') {
          flashDictation('info', 'Recording reached its limit and stopped.');
          stopDictation();
        }
      },
    })
  : undefined;

function onDictationMessage(m: Extract<HostToConversation, { type: 'dictation' }>): void {
  // A quick second click has already moved this pane on to `transcribing`; the
  // host's late "recording" confirmation of the first click must not undo it.
  if (m.state === 'recording' && micState === 'transcribing') return;
  if (m.state === 'recording') dict.livePreview = m.livePreview !== false;
  if (m.state === 'idle') {
    if (m.text) deliverDictated(m.text);
    if (m.message) flashDictation('error', m.message);
    else if (m.notice) flashDictation('info', m.notice);
    else if (m.text === '') flashDictation('info', 'Nothing was heard, so nothing was added.');
    resetDictationPreview();
    dict.session = '';
  }
  setMicState(m.state, m.state === 'idle' ? undefined : m.message);
  // Do this after setMicState so sendMessage sees mic back at idle, not still
  // mid-transcription.
  if (m.state === 'idle' && sendAfterDictation) {
    sendAfterDictation = false;
    sendMessage();
  }
}

function onDictationPreview(m: Extract<HostToConversation, { type: 'dictationPreview' }>): void {
  if (micState !== 'recording') return; // a preview straggling in behind a stop
  dict.text = m.text;
  dict.recordedMs = m.recordedMs;
  dict.coveredMs = m.coveredMs;
  dict.previewError = m.previewError;
  renderDictation();
}

// Escape abandons a recording. Without it the only way out of a mistaken click
// is to stop and then delete whatever the room was transcribed as.
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && micState === 'recording') {
    sendAfterDictation = false;
    resetDictationPreview();
    dict.session = '';
    setMicState('idle');
    if (browserMic) browserMic.cancel();
    else post({ type: 'dictate', action: 'cancel' });
  }
});

micBtn.addEventListener('click', () => {
  if (micState === 'transcribing') return;
  if (micState === 'recording') stopDictation();
  else startDictation();
});

// ---- events ----

scroller.addEventListener('scroll', () => {
  recomputeStick();
  updateAskNav();
});

window.addEventListener('resize', updateAskNav);

jump.addEventListener('click', () => {
  stick = true;
  scrollToBottom();
  updateAskNav();
});

askNav.addEventListener('click', () => {
  const id = askNav.dataset.id;
  const node = id ? nodes.get(id) : undefined;
  if (node) showAsk(node);
});

adoptBtn.addEventListener('click', () => {
  // The host confirms before doing anything; disabling here only stops a
  // second click landing while that modal is up.
  adoptBtn.disabled = true;
  post({ type: caps?.canAdopt ? 'adopt' : 'resumeHere' });
});
sendBtn.addEventListener('click', () => {
  if (pendingSend) post({ type: 'cancelSend' });
  else if (busy) post({ type: 'interrupt' });
  else if (micState === 'recording') {
    // Stop like the mic button would, but send the transcript once it lands
    // instead of just dropping it in the box.
    sendAfterDictation = true;
    stopDictation();
  } else if (micState === 'transcribing') {
    // Already stopping from a mic-button click; ride that transcript out to a send.
    sendAfterDictation = true;
  } else sendMessage();
});
modeSel.addEventListener('change', () => post({ type: 'setPermissionMode', mode: modeSel.value as PermissionModeName }));
modelSel.addEventListener('change', () => post({ type: 'setModel', model: modelSel.value }));
effortSel.addEventListener('change', () => post({ type: 'setEffort', effort: effortSel.value }));

const slashList = document.getElementById('slashcommands')!;
msgEl.addEventListener('input', () => {
  autoGrow();
  draftChanged();
  slashList.replaceChildren();
  const value = msgEl.value;
  slashList.hidden = !/^\/[\w-]*$/.test(value);
  if (slashList.hidden) return;
  for (const command of slashCommands.filter((c) => c.startsWith(value.slice(1))).slice(0, 12)) {
    const button = document.createElement('button');
    button.textContent = '/' + command;
    button.addEventListener('click', () => { msgEl.value = '/' + command + ' '; draftChanged(); slashList.hidden = true; msgEl.focus(); });
    slashList.appendChild(button);
  }
});
msgEl.addEventListener('keydown', (e) => {
  if (!slashList.hidden && (e.key === 'Tab' || e.key === 'ArrowDown')) {
    e.preventDefault(); (slashList.querySelector('button') as HTMLButtonElement | null)?.focus(); return;
  }
  if (e.key === 'Escape') slashList.hidden = true;
  // The mention picker owns these keys while it is open, so Enter completes a
  // path instead of sending a half-typed message.
  if (mentionsOpen() && !e.isComposing) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      mentionIndex = (mentionIndex + step + mentionFiles.length) % mentionFiles.length;
      renderMentions();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      acceptMention(mentionIndex);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMentions();
      return;
    }
  }
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  // A phone's keyboard has no Shift+Enter: there Enter is a new line and the Send button sends.
  if (app.classList.contains('touch') && !e.metaKey && !e.ctrlKey) return;
  e.preventDefault();
  sendMessage();
});

// Links inside rendered markdown open in the browser, never inside the pane.
blocksEl.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest('a[href]') as HTMLAnchorElement | null;
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') ?? '';
  if (/^https?:\/\//i.test(href)) post({ type: 'openExternal', url: href });
  else if (href.startsWith('/')) post({ type: 'openFile', path: href });
});

// ---- opening another conversation (before the host's init arrives) ----

const openingEl = document.getElementById('opening')!;
/** Long enough for a slow relay; a click the host never answers (a cancelled picker) gives the old one back. */
const SWITCH_TIMEOUT_MS = 20_000;
let switching: { timer: ReturnType<typeof setTimeout>; ttl: string; meta: string; pillClass: string; pillText: string; readOnly: boolean } | undefined;

onSwitch((to) => {
  if (to.key !== undefined && to.key === activeSession) return;
  // A second click before the first answer keeps what the first one hid.
  if (switching) clearTimeout(switching.timer);
  const shown = switching ?? { ttl: ttl.textContent ?? '', meta: meta.textContent ?? '', pillClass: pill.className, pillText: pill.textContent ?? '', readOnly: msgEl.readOnly };
  switching = { ...shown, timer: setTimeout(() => endSwitch(true), SWITCH_TIMEOUT_MS) };
  ttl.textContent = to.title;
  meta.textContent = '';
  pill.className = 'pill';
  pill.textContent = 'Opening…';
  openingEl.textContent = `Opening ${to.title}…`;
  openingEl.hidden = false;
  app.classList.add('switching');
  msgEl.readOnly = true;
});

/** `restore`: no conversation came, so put the last one's header back. */
function endSwitch(restore: boolean): void {
  if (!switching) return;
  clearTimeout(switching.timer);
  if (restore) {
    ttl.textContent = switching.ttl;
    meta.textContent = switching.meta;
    pill.className = switching.pillClass;
    pill.textContent = switching.pillText;
  }
  msgEl.readOnly = switching.readOnly;
  switching = undefined;
  openingEl.hidden = true;
  app.classList.remove('switching');
}

vscodeApi.onMessage((body) => {
  const m = body as HostToConversation;
  switch (m.type) {
    case 'archive': {
      if (m.requestId !== archiveRequest) break;
      notch.textContent = 'Load earlier messages';
      if (m.error) { note(m.error); break; }
      if (m.query) {
        searchResults.replaceChildren();
        searchResults.hidden = false;
        const label = document.createElement('p');
        label.textContent = `${m.blocks.length} matching blocks${m.more ? ' (most recent 100)' : ''}`;
        searchResults.appendChild(label);
        searchNodes.clear(); searchBlocks.clear();
        for (const b of m.blocks) { const node = buildNode(b); searchNodes.set(b.id, node); searchBlocks.set(b.id, b); searchResults.appendChild(node); }
        scroller.scrollTop = 0;
      } else {
        const height = scroller.scrollHeight;
        for (const b of [...m.blocks].reverse()) {
          if (nodes.has(b.id)) continue;
          const node = buildNode(b); nodes.set(b.id, node); blockState.set(b.id, b); blocksEl.prepend(node);
        }
        notch.hidden = !m.more;
        scroller.scrollTop += scroller.scrollHeight - height;
        stick = false;
        workCards.place();
      }
      break;
    }
    case 'subagent': {
      const parent = nodes.get(m.id);
      if (!parent) break;
      if (m.error) { note(m.error); break; }
      const container = childContainer(parent);
      for (const b of [...m.blocks].reverse()) {
        if (nodes.has(b.id)) continue;
        const node = buildNode(b); nodes.set(b.id, node); blockState.set(b.id, b); container.prepend(node);
      }
      container.querySelector('.earlier-subagent')?.remove();
      if (m.more) {
        const btn = document.createElement('button'); btn.className = 'earlier-subagent'; btn.textContent = 'Earlier subagent work';
        const block = blockState.get(m.id);
        btn.addEventListener('click', () => { if (block?.kind === 'tool') post({ type: 'subagent', id: m.id, toolUseId: block.toolUseId, before: m.blocks[0]?.id }); });
        container.prepend(btn);
      }
      break;
    }
    case 'delegationOffer':
      renderDelegationOffer(document.getElementById('convDelegationOffer')!, m.offer, (offerId, outcome) => post({ type: 'delegationOfferDecision', offerId, outcome }));
      if (m.offer) scrollToBottom();
      break;
    case 'sendResult':
      if (pendingSend?.id !== m.requestId) break;
      const sentSession = pendingSend.session;
      const quick = pendingSend.quick === true;
      // Claude only: a Codex runner's count already includes it (#258).
      if (!m.error && pendingSend.whileBusy && busy && turnState && sentSession === activeSession && activeProvider === 'claude') sentWhileBusy++;
      pendingSend = undefined;
      syncTurn();
      msgEl.readOnly = false;
      shortcuts.refresh();
      if (sentSession !== activeSession) { if (!m.error && !quick) dropDraft(sentSession); break; }
      sendBtn.textContent = busy ? 'Stop' : 'Send';
      if (m.error) note(m.error);
      else {
        // A chip's message was its own: the draft in the box was not sent and stays.
        // Filed at once: a reload must not bring a sent message back.
        if (!quick) { msgEl.value = ''; attachments = []; fileChips = []; renderAttachments(); autoGrow(); keepDraft(); }
        if (m.adopted) {
          note('Session taken over here. Release hands it back to a terminal.');
          const undo = document.createElement('button'); undo.className = 'note-action'; undo.textContent = 'Undo takeover';
          undo.addEventListener('click', () => post({ type: 'release' }));
          blocksEl.lastElementChild?.appendChild(undo);
        }
      }
      break;
    case 'init':
      endSwitch(false);
      renderDelegationOffer(document.getElementById('convDelegationOffer')!, undefined, () => {});
      if (activeSession !== m.session.key) {
        keepDraft();
        if (pendingSend) post({ type: 'cancelSend' });
        activeSession = m.session.key;
        const draft = draftFor(activeSession);
        msgEl.value = draft?.text ?? ''; attachments = draft?.images ?? []; fileChips = draft?.files ?? []; msgEl.readOnly = false;
        renderAttachments(); autoGrow();
        // Moving to another conversation ends a recording rather than letting
        // it carry on into a composer it was not started in. The text is
        // finished and filed in the draft of the conversation it belongs to.
        stopDictation();
        renderDictation();
      }
      archiveRequest = ''; searchResults.hidden = true; searchResults.replaceChildren(); searchNodes.clear(); searchBlocks.clear();
      nodes.clear();
      blockState.clear();
      expanded.clear();
      workCards.reset();
      blocksEl.innerHTML = '';
      currentWork = undefined;
      notch.hidden = !m.truncated;
      turnState = undefined;
      sentWhileBusy = 0;
      rowStatus = m.session.status;
      setAgentHeader(m.agentHeader);
      setMeta(m.session);
      convWait = m.wait ?? m.session.wait;
      setStatus(m.session.status, m.caps.estimated, m.session.statusUncertain);
      setCaps(m.caps);
      if (m.composer) setComposer(m.composer);
      else clearComposer();
      setBanner(m.caps);
      // A different conversation is a different task (usually none at all), so
      // the attempts list and the assessment start closed rather than
      // inheriting the last one's.
      if (task?.missionId !== m.task?.missionId) attemptsOpen = assessmentOpen = routingOpen = policyOpen = false;
      task = m.task;
      renderTask();
      proposals = [];
      delegations = [];
      // A different conversation delegated different work: the strip starts open.
      delegatedOpen = true;
      linked = m.linked ?? [];
      setProposals(m.proposals, m.delegations);
      memoryStrip.set(m.agentMemory);
      stick = true;
      appendBlocks(m.blocks);
      // Opening a pane on a session that is already waiting lands on what it is
      // waiting for. `appendBlocks` has done that when there was an ask, so the
      // fallback to the end of the conversation is only for when there was not.
      if (pendingAsks().length === 0) scrollToBottom();
      updateAskNav();
      // So a window reload brings this pane back on the same conversation.
      vscodeApi.setState({ key: m.session.key });
      // And so the browser's URL names it (#133), or stays on its agent's project route (#240).
      shownAgentId = m.agentMemory?.agentId;
      announceConversation({ key: m.session.key, ...(shownAgentId ? { agentId: shownAgentId } : {}) });
      // "+ New" asked for the cursor to be ready to type the first prompt.
      if (takeComposerFocus()) {
        // The Skills view starts a conversation with the skill's command typed in.
        const draft = takeComposerDraft();
        if (draft && !msgEl.value) {
          msgEl.value = draft;
          msgEl.dispatchEvent(new Event('input'));
        }
        msgEl.focus();
        msgEl.setSelectionRange(msgEl.value.length, msgEl.value.length);
      }
      break;
    case 'append':
      appendBlocks(m.blocks);
      break;
    case 'patch':
      patchBlock(m.id, m.block);
      break;
    case 'session':
      // The same conversation can change key underneath the pane: a runner's
      // session id starts out `pending` and Claude Code issues a fresh one on
      // resume and after a compaction. Only a *switch* re-inits, so a `session`
      // update is always this same conversation and the draft rides along —
      // without this the composer kept sending the old key and the host
      // answered "Conversation changed; your draft was not sent."
      if (activeSession !== m.session.key) {
        const draft = draftFor(activeSession);
        if (draft) { dropDraft(activeSession); setDraft(m.session.key, draft); }
        if (dict.session === activeSession) dict.session = m.session.key;
        if (pendingSend) pendingSend = { ...pendingSend, session: m.session.key };
        const previous = activeSession;
        activeSession = m.session.key;
        vscodeApi.setState({ key: activeSession });
        announceConversation({ key: activeSession, previous });
      }
      rowStatus = m.session.status;
      setMeta(m.session);
      setStatus(m.session.status, m.caps.estimated, m.session.statusUncertain);
      setCaps(m.caps);
      setBanner(m.caps);
      syncTurn();
      break;
    case 'agentHeader':
      setAgentHeader(m.header);
      break;
    case 'workCards':
      workCards.set(m.data);
      break;
    case 'linked':
      // Beside the transcript, never into it (H1): nothing already drawn is touched.
      setLinked(m.linked, m.wait);
      break;
    case 'task':
      if (task?.missionId !== m.task?.missionId) attemptsOpen = assessmentOpen = routingOpen = policyOpen = false;
      task = m.task;
      renderTask();
      break;
    case 'proposals':
      setProposals(m.proposals, m.delegations);
      break;
    case 'agentMemory': {
      // A proposal arriving at the end of the conversation is followed there, as a task proposal is.
      const before = document.getElementById('memoryProposals')!.childElementCount;
      memoryStrip.set(m.memory);
      // Given to an agent, or taken off one, while it is on screen.
      if (activeSession && m.memory?.agentId !== shownAgentId) {
        shownAgentId = m.memory?.agentId;
        announceConversation({ key: activeSession, ...(shownAgentId ? { agentId: shownAgentId } : {}) });
      }
      if (stick && (m.memory?.proposals.length ?? 0) > before) scrollToBottom();
      break;
    }
    case 'agentMemoryResult':
      memoryStrip.result(m.requestId, m.error);
      break;
    case 'composer':
      setComposer(m.composer);
      break;
    case 'blockText': {
      const prev = searchBlocks.get(m.id) ?? blockState.get(m.id);
      const node = searchNodes.get(m.id) ?? nodes.get(m.id);
      if (!prev || !node) break;
      if (m.text === undefined) {
        // The host no longer holds it (evicted, or a reload since). Say so on
        // the button: silently leaving the short text there would read as the
        // whole thing.
        expanded.delete(m.id);
        const btn = node.querySelector('.showmore') as HTMLButtonElement | null;
        if (btn) {
          btn.disabled = true;
          btn.textContent = 'The rest is no longer held — reopen the conversation to read it in full';
        }
        // A copy was waiting on this. Copying the prefix anyway and saying so is
        // better than copying nothing, but it must say so — a partial reply that
        // claims to be whole is the one outcome worth avoiding.
        if (copyPending.delete(m.id)) {
          const copy = node.querySelector('.blockcopy') as HTMLButtonElement | null;
          const prefix = 'text' in prev ? (prev.text ?? '') : '';
          if (copy) writeCopy(copy, prefix, 'Copied only the part still held');
        }
        break;
      }
      const wantsCopy = copyPending.delete(m.id);
      // Expanding a block above the view would push everything below it down,
      // so the block is held still instead: whatever the reader was looking at
      // stays where it was.
      const before = node.getBoundingClientRect().top;
      if (searchNodes.has(m.id)) {
        const next = (prev.kind === 'tool' ? { ...prev, result: { ...prev.result, text: m.text, truncated: false } } : prev.kind === 'plan' ? { ...prev, plan: m.text, more: undefined } : { ...prev, text: m.text, more: undefined }) as ConvBlock;
        searchBlocks.set(m.id, next); fillNode(node, next);
        if (wantsCopy) finishPendingCopy(node, m.text);
        break;
      }
      patchBlock(m.id, (prev.kind === 'tool' ? { result: { ...prev.result, text: m.text, truncated: false } } : prev.kind === 'plan' ? { plan: m.text, more: undefined } : { text: m.text, more: undefined }) as Partial<ConvBlock>, false);
      scroller.scrollTop += node.getBoundingClientRect().top - before;
      // After the patch, not before: `fillNode` rebuilds the block, so the
      // button the click came from is already detached and a flash on it would
      // go nowhere.
      if (wantsCopy) finishPendingCopy(node, m.text);
      break;
    }
    case 'fileSuggestions':
      // Ignore an answer to a keystroke the user has already typed past.
      if (m.query !== mentionQuery) break;
      mentionFiles = m.files;
      mentionIndex = 0;
      renderMentions();
      break;
    case 'dropped':
      insertMentions(m.mentions);
      if (m.images.length > 0) {
        attachments.push(...m.images);
        renderAttachments();
      }
      for (const text of m.notes) note(text);
      break;
    case 'uploadAck':
      onUploadAck(m);
      break;
    case 'dictation':
      onDictationMessage(m);
      break;
    case 'dictationPreview':
      onDictationPreview(m);
      break;
    case 'shortcuts':
      shortcuts.set(m.quickReplies, m.offers);
      break;
    case 'offerResult':
      shortcuts.result(m.offerId, m.ok, m.message);
      // A failure is said where a phone can read it too, not only in a tooltip.
      if (!m.ok) note(m.message);
      break;
    case 'error':
      appendBlocks([{ kind: 'note', id: `e${Date.now()}`, tone: 'error', text: m.text }]);
      break;
  }
});

// With the conversation it last showed, so a host that has not been pointed
// anywhere (a browser's, after a reload or a dropped connection) shows it again (#128).
const ready = () => post({ type: 'ready', key: vscodeApi.getState()?.key });
ready();
vscodeApi.onReconnect(ready);
