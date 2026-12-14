import { describe, expect, it } from 'vitest';
import type { SessionDTO } from '../src/shared/model';
import { canDismissAhead, MAX_AGE_MS, PendingDismissals } from '../src/shared/pendingDismissals';

function session(over: Partial<SessionDTO> = {}): SessionDTO {
  return {
    provider: 'claude',
    sessionId: 'sess-1',
    key: 'claude:sess-1',
    title: 'proj',
    status: 'waiting',
    lastActivityAt: 1_000,
    cwd: '/Users/test/proj',
    pid: 4242,
    ...over,
  };
}

describe('canDismissAhead', () => {
  it('moves an idle row at once, and waits on one that is working', () => {
    expect(canDismissAhead(session({ status: 'waiting' }))).toBe(true);
    for (const status of ['busy', 'stuck', 'blocked'] as const) {
      expect(canDismissAhead(session({ status }))).toBe(false);
    }
  });
});

describe('PendingDismissals', () => {
  it('draws a dismissed row as ended before the host says so', () => {
    const d = new PendingDismissals();
    const a = session({ key: 'a' });
    const c = session({ key: 'c' });
    d.begin('a', 0);
    const [ra, rc] = d.apply([a, c]);
    expect(ra.status).toBe('ended');
    expect(rc).toBe(c);
  });

  it('puts the row back when the host says the close failed', () => {
    const d = new PendingDismissals();
    const a = session({ key: 'a' });
    d.begin('a', 0);
    expect(d.fail('a')).toBe(true);
    expect(d.apply([a])[0]).toBe(a);
    expect(d.fail('a')).toBe(false);
  });

  it('ends once the snapshot shows the session ended', () => {
    const d = new PendingDismissals();
    d.begin('a', 0);
    d.settle([session({ key: 'a', status: 'waiting' })], 10);
    expect(d.size).toBe(1);
    d.settle([session({ key: 'a', status: 'ended' })], 20);
    expect(d.size).toBe(0);
  });

  it('forgets a row that left the snapshot, and one the host never answered for', () => {
    const d = new PendingDismissals();
    d.begin('gone', 0);
    d.begin('slow', 0);
    d.settle([session({ key: 'slow' })], MAX_AGE_MS);
    expect(d.size).toBe(1);
    d.settle([session({ key: 'slow' })], MAX_AGE_MS + 1);
    expect(d.size).toBe(0);
  });
});
