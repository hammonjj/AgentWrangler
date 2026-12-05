/**
 * Regression tests for the read-only review of the merged triage inbox epic (#202–#211): the
 * findings not covered next to their own module's tests (#1 and #2 are in
 * `readStateService.test.ts` and `notifyCenter.test.ts`, #5 in `inbox.test.ts`, #8 in
 * `attentionGroundwork.test.ts`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentSession } from '../src/shared/model';
import { attentionParts, attentionTotal, attentionV1, isUnreadTurn } from '../src/shared/tabAttention';
import { buildInbox, inboxCountsText, inboxGroupOfSession } from '../src/shared/inbox';
import { keyActionApplies, keySkip } from '../src/shared/inboxNext';
import { handoffRenderKey, handoffView } from '../src/shared/handoff';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const settings = { parkAfterMinutes: 120 };

function s(id: string, over: Partial<AgentSession> = {}): AgentSession {
  return {
    provider: 'claude',
    sessionId: id,
    key: `claude:${id}`,
    title: 'Test session',
    cwd: '/Users/test/proj',
    projectName: 'proj',
    status: 'done',
    lastActivityAt: NOW - 5 * MIN,
    read: 'unread',
    ...over,
  };
}

describe('review #4: a paused session with an unread turn', () => {
  it('is in Running, and the count agrees: 0, not 1 beside All caught up', () => {
    const paused = s('a', { paused: true });
    expect(inboxGroupOfSession(paused, NOW, settings)).toBe('running');
    expect(isUnreadTurn(paused, NOW)).toBe(false);
    expect(attentionTotal([paused], 0, NOW)).toBe(0);
    expect(inboxCountsText(buildInbox([paused], NOW, settings))).toBe('1 running');
    // Unpaused, it counts again.
    expect(attentionParts([s('a')], 0, NOW).turns).toBe(1);
  });

  it('leaves the v1 count exactly as it was', () => {
    expect(attentionV1([s('a', { status: 'waiting', paused: true })])).toBe(1);
  });
});

describe('review #6: R and X skip only a row they acted on', () => {
  it('R with nothing to mark (a permission row) skips nothing; R that marked skips the row', () => {
    const perm = s('p', { status: 'blocked', permissionRequestId: 'r1', read: 'reviewed' });
    expect(keyActionApplies('review', perm)).toBe(false);
    expect(keySkip('review', keyActionApplies('review', perm))).toBe('never');
    expect(keySkip('review', keyActionApplies('review', s('t')))).toBe('now');
  });

  it('X that closes waits for the confirm; X that archives skips at once', () => {
    expect(keySkip('close', true, 'dismiss')).toBe('on-confirm');
    expect(keySkip('close', true, 'dismissHide')).toBe('on-confirm');
    expect(keySkip('close', true, 'archive')).toBe('now');
    expect(keySkip('close', false, 'dismiss')).toBe('never');
  });

  it('the dashboard skips an X\'d row only on the host\'s dismissResult ok', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'webview', 'dashboard', 'inboxKeys.ts'), 'utf8');
    const close = src.slice(src.indexOf("case 'close': {"), src.indexOf('function move('));
    expect(close).toContain("keySkip('close', true, how)");
    expect(close.indexOf('closing.add(')).toBeGreaterThan(-1);
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'webview', 'dashboard', 'main.ts'), 'utf8');
    expect(main).toContain('inboxKeys.closed(m.key, m.ok)');
  });
});

describe('review #7: the handoff card keeps its DOM (and focus) when only the clock moved', () => {
  it('the render key ignores the headline\'s age and changes with anything drawn', () => {
    const session = s('a', { turnDigest: { leadSentence: 'Did it.', endedAt: NOW - 3 * MIN } });
    const ui = { turn: 'claude:a@1', folded: false, menuOpen: false, parked: false };
    const a = handoffView(session, NOW)!;
    const b = handoffView(session, NOW + 30_000 * 4)!;
    expect(a.headline).not.toBe(b.headline);
    expect(handoffRenderKey(a, ui)).toBe(handoffRenderKey(b, ui));
    expect(handoffRenderKey(a, { ...ui, menuOpen: true })).not.toBe(handoffRenderKey(a, ui));
    expect(handoffRenderKey(a, { ...ui, folded: true })).not.toBe(handoffRenderKey(a, ui));
    const reviewed = handoffView({ ...session, read: 'reviewed' }, NOW)!;
    expect(handoffRenderKey(reviewed, ui)).not.toBe(handoffRenderKey(a, ui));
  });
});

describe('review #3: ?awMute=1 never mutes by itself', () => {
  it('the address asks in the page (no window.confirm) and only Mute sends the mute', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'webview', 'dashboard', 'main.ts'), 'utf8');
    const block = main.slice(main.indexOf('const param = muteParamOf(location.search);'));
    const handled = block.slice(0, block.indexOf('\n}\n'));
    expect(handled).toContain('history.replaceState');
    expect(handled).toContain('confirmMuteFromLink()');
    expect(handled).not.toContain('muteFromNotice()');
    const confirm = main.slice(main.indexOf('function confirmMuteFromLink'), main.indexOf('const param = muteParamOf'));
    expect(confirm).toContain('Mute notifications for 1 hour?');
    expect(confirm).not.toMatch(/window\.confirm|\bconfirm\(/);
    // The mute (and its notify.muted record) is behind the Mute button only.
    expect(confirm.match(/muteFromNotice\(\)/g)).toHaveLength(1);
    expect(confirm.indexOf('muteFromNotice()')).toBeGreaterThan(confirm.indexOf("mute.addEventListener('click'"));
  });
});
