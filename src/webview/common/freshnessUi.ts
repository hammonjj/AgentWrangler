/**
 * What the page shows for freshness (#241): one small indicator for the whole
 * tab (both panes share one connection, and either may be narrow), and a class
 * per unconfirmed pane that greys its approval and destructive controls and
 * swallows clicks on them. The web shim refuses the same messages
 * (`shared/freshness.ts` `guardedScope`), which covers keys and gestures.
 *
 * Every function checks for a document: they are called from timers.
 */
import { freshnessLabel, type FreshScope, type FreshView } from '../../shared/freshness';

/** The controls each pane's guard covers; the greyed look is in `theme/vscodeTokens.css`. */
export const GUARDED_CONTROLS: Record<FreshScope, string> = {
  priority:
    '#app .pbtn[data-action], #app .pbtn[data-qnav="answer"], #app button[data-inbox-ask="allow"], ' +
    '#app button[data-inbox-ask="deny"], #app button[data-inbox-ask="always"], #app button.dismiss, ' +
    '#app button[data-row-action="close"], #app button[data-row-action="dismiss"], #app button[data-row-action="pause"], ' +
    '#app button[data-row-action="unpause"], #pauseall, #wbWork button[data-wp-decide], #wbWork button[data-wp-act]',
  sessions: '#app button[data-row-action="resume"], #app button[data-row-action="resumeHere"]',
  conversation: '#convApp button.askbtn:not(#send):not(#adopt), #convApp #send.stop, #convApp #adopt',
};

export const STALE_REFUSAL = 'Not sent: this view is not confirmed current yet. Try again when it says Live.';

const staleClass = (scope: FreshScope) => `aw-stale-${scope}`;
const SCOPES: readonly FreshScope[] = ['priority', 'sessions', 'conversation'];

export function renderFreshness(view: FreshView, stale: Record<FreshScope, boolean>, now: number): void {
  if (typeof document === 'undefined' || !document.body?.classList) return;
  for (const scope of SCOPES) document.body.classList.toggle(staleClass(scope), stale[scope]);
  let badge = document.getElementById('awFresh');
  if (!badge) {
    badge = document.createElement('div');
    badge.id = 'awFresh';
    badge.setAttribute('role', 'status');
    const dot = document.createElement('span');
    dot.className = 'aw-fresh-dot';
    const state = document.createElement('span');
    state.className = 'aw-fresh-state';
    const age = document.createElement('span');
    age.className = 'aw-fresh-age';
    badge.append(dot, state, age);
    document.body.appendChild(badge);
    document.body.classList.add('aw-has-fresh');
  }
  const words = freshnessLabel(view, now);
  if (badge.dataset.state !== view.state) badge.dataset.state = view.state;
  const set = (selector: string, text: string) => {
    const el = badge.querySelector(selector);
    if (el && el.textContent !== text) el.textContent = text;
  };
  set('.aw-fresh-state', words.state);
  set('.aw-fresh-age', words.age ? ` · ${words.age}` : '');
}

/** Swallow clicks on guarded controls of an unconfirmed pane, before any pane handler sees them. */
export function installStaleClickGuard(refused: () => void): void {
  if (typeof document === 'undefined') return;
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target as Element | null;
      if (!target?.closest || !document.body) return;
      for (const scope of SCOPES) {
        if (!document.body.classList.contains(staleClass(scope)) || !target.closest(GUARDED_CONTROLS[scope])) continue;
        e.preventDefault();
        e.stopImmediatePropagation();
        refused();
        return;
      }
    },
    true,
  );
}
