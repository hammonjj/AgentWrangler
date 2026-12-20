/**
 * One-click replies in the conversation pane (#231).
 *
 * - The agent's offers (`aw offer`): a row of buttons at the top of the composer, for the turn
 *   that just ended. A reply sends its text, a link opens in this browser, and a command runs on
 *   the Mac when pressed (by id only; the command is shown so it never runs unseen). They show
 *   even when the composer is read-only, since opening something does not need typing.
 * - The pinned chips (Preferences → Conversations): a row above the box. A click sends the text
 *   as if typed; Alt-click (or a long press) puts it in the box to edit first.
 *
 * Both rows scroll sideways rather than wrap, so a narrow pane keeps its composer.
 */
import type { OfferView, QuickReplyView } from '../../shared/replyShortcuts';

export interface ShortcutDeps {
  /** Whether a click can send now: the composer accepts messages and none is pending. */
  canSend(): boolean;
  send(text: string): void;
  /** Put text in the box without sending. */
  insert(text: string): void;
  openUrl(url: string): void;
  runOffer(offerId: string): void;
}

const LONG_PRESS_MS = 500;
/** How long a run's outcome stays on its button before the label comes back. */
const RESULT_MS = 4000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function mountShortcuts(offersEl: HTMLElement, chipsEl: HTMLElement, deps: ShortcutDeps) {
  let chips: QuickReplyView[] = [];
  let offers: OfferView[] = [];
  /** `run` buttons pressed and not answered yet. */
  const running = new Set<string>();
  const outcome = new Map<string, { ok: boolean; message: string }>();
  const timers = new Map<string, number>();

  /** Send on click; Alt-click or a long press fills the box instead. */
  function textButton(b: HTMLButtonElement, text: string): void {
    let pressTimer: number | undefined;
    let longPressed = false;
    b.addEventListener('pointerdown', () => {
      longPressed = false;
      pressTimer = window.setTimeout(() => {
        longPressed = true;
        deps.insert(text);
      }, LONG_PRESS_MS);
    });
    const cancel = () => window.clearTimeout(pressTimer);
    b.addEventListener('pointerup', cancel);
    b.addEventListener('pointerleave', cancel);
    b.addEventListener('contextmenu', (e) => {
      if (longPressed) e.preventDefault();
    });
    b.addEventListener('click', (e) => {
      if (longPressed) return;
      if (e.altKey) {
        deps.insert(text);
        return;
      }
      if (deps.canSend()) deps.send(text);
    });
  }

  function drawOffers(): void {
    offersEl.textContent = '';
    offersEl.hidden = offers.length === 0;
    if (offers.length === 0) return;
    offersEl.appendChild(el('span', 'offers-label', 'Next'));
    const sendable = deps.canSend();
    for (const o of offers) {
      const b = el('button', `askbtn offer offer-${o.kind}`);
      b.type = 'button';
      if (o.kind === 'reply') {
        b.textContent = o.label;
        b.title = `Send: ${o.value}  (Alt-click to edit first)`;
        b.disabled = !sendable;
        textButton(b, o.value);
      } else if (o.kind === 'url') {
        b.textContent = `${o.label} ↗`;
        b.title = `Open ${o.value}`;
        b.addEventListener('click', () => deps.openUrl(o.value));
      } else {
        const result = outcome.get(o.id);
        const busy = running.has(o.id);
        b.textContent = busy ? `${o.label}…` : result ? `${o.label}: ${result.ok ? '✓' : '✗'}` : `▶ ${o.label}`;
        b.title = result ? `${result.message}\n\nRuns on the Mac: ${o.value}` : `Runs on the Mac, in the session's folder:\n${o.value}`;
        b.disabled = busy;
        if (result && !result.ok) b.classList.add('failed');
        b.addEventListener('click', () => {
          running.add(o.id);
          outcome.delete(o.id);
          deps.runOffer(o.id);
          drawOffers();
        });
      }
      offersEl.appendChild(b);
    }
  }

  function drawChips(): void {
    chipsEl.textContent = '';
    chipsEl.hidden = chips.length === 0;
    const sendable = deps.canSend();
    for (const c of chips) {
      const b = el('button', 'replychip', c.label);
      b.type = 'button';
      b.title = `Send: ${c.text}  (Alt-click to edit first)`;
      b.disabled = !sendable;
      textButton(b, c.text);
      chipsEl.appendChild(b);
    }
  }

  return {
    set(nextChips: QuickReplyView[], nextOffers: OfferView[]): void {
      chips = nextChips;
      // A replaced list starts clean: ids are never reused.
      const ids = new Set(nextOffers.map((o) => o.id));
      for (const id of [...outcome.keys()]) if (!ids.has(id)) outcome.delete(id);
      for (const id of [...running]) if (!ids.has(id)) running.delete(id);
      offers = nextOffers;
      drawOffers();
      drawChips();
    },
    result(offerId: string, ok: boolean, message: string): void {
      running.delete(offerId);
      outcome.set(offerId, { ok, message });
      window.clearTimeout(timers.get(offerId));
      // A failure stays until pressed again; a success fades back to the label.
      if (ok) {
        timers.set(
          offerId,
          window.setTimeout(() => {
            outcome.delete(offerId);
            drawOffers();
          }, RESULT_MS),
        );
      }
      drawOffers();
    },
    /** Whether a send is possible changed (a send started or ended, the composer opened or closed). */
    refresh(): void {
      drawOffers();
      drawChips();
    },
  };
}
