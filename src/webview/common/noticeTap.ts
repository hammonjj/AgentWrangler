/**
 * A tapped Web Push notice (#202), told to the attention tracker. The service worker shows the
 * notice and the relay loader hears the tap, but the tracker is in the shim, a different bundle
 * on the same page: so the tap travels as a DOM event on the window, like `attentionCause`.
 *
 * A tap that opens a new window has no page to post to yet: the service worker puts the tag in
 * the address (`?awNotice=<tag>`), and the shim reads it once at start (`takeNoticeParam`).
 */
export const NOTICE_TAP_EVENT = 'aw:notice-tapped';
export const NOTICE_PARAM = 'awNotice';

export interface NoticeTap {
  tag?: string;
  key?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= 300 ? v : undefined);

export function noteNoticeTap(tap: NoticeTap): void {
  window.dispatchEvent(new CustomEvent(NOTICE_TAP_EVENT, { detail: tap }));
}

/**
 * A tap that opened this window (`?awNotice=`), read by the shim before the shell has started:
 * kept on the window for the shell to land on (#212). Both bundles share the window, not modules.
 */
const STARTUP_TAP = '__awStartupNoticeTap';

export function holdStartupTap(tap: NoticeTap): void {
  (window as unknown as Record<string, unknown>)[STARTUP_TAP] = { ...tap };
}

/** The tap that opened this window, once; undefined after the first call or when there was none. */
export function takeStartupTap(): NoticeTap | undefined {
  const w = window as unknown as Record<string, unknown>;
  const tap = w[STARTUP_TAP] as NoticeTap | undefined;
  delete w[STARTUP_TAP];
  return tap && typeof tap === 'object' ? tap : undefined;
}

export function onNoticeTap(listener: (tap: NoticeTap) => void): void {
  window.addEventListener(NOTICE_TAP_EVENT, (e) => {
    const d = (e as CustomEvent<unknown>).detail as Record<string, unknown> | null;
    if (!d || typeof d !== 'object') return;
    const tag = str(d.tag);
    const key = str(d.key);
    listener({ ...(tag ? { tag } : {}), ...(key ? { key } : {}) });
  });
}

/**
 * *Mute 1h* pressed on a Web Push notice (#211). The service worker cannot reach the Mac, so
 * it tells an open page (the relay loader turns that into this event), or opens one with
 * `?awMute=1` in the address. The dashboard pane sends the mute, as its own bell does; for the
 * address it asks in the page first (any link can carry the parameter) and strips it either way.
 */
export const NOTICE_MUTE_EVENT = 'aw:notice-mute';
export const MUTE_PARAM = 'awMute';

export function noteNoticeMute(): void {
  window.dispatchEvent(new CustomEvent(NOTICE_MUTE_EVENT));
}

export function onNoticeMute(listener: () => void): void {
  window.addEventListener(NOTICE_MUTE_EVENT, () => listener());
}

/** Whether the address asks for a mute, and the address without it (for `replaceState`). */
export function muteParamOf(search: string): { rest: string } | undefined {
  const params = new URLSearchParams(search);
  if (!params.has(MUTE_PARAM)) return undefined;
  params.delete(MUTE_PARAM);
  const rest = params.toString();
  return { rest: rest ? `?${rest}` : '' };
}

/**
 * The tag a service worker put in the address of a window it opened, or undefined; and the
 * address without it, for `history.replaceState`, so a reload is not a second tap.
 */
export function noticeParamOf(search: string): { tag: string; rest: string } | undefined {
  const params = new URLSearchParams(search);
  const tag = str(params.get(NOTICE_PARAM));
  if (!tag) return undefined;
  params.delete(NOTICE_PARAM);
  const rest = params.toString();
  return { tag, rest: rest ? `?${rest}` : '' };
}
