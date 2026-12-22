import { describe, expect, it, vi } from 'vitest';
import { CODEX_IDLE_STOP_MS, CodexIdleStop } from '../src/codex/codexIdleStop';

const NOW = 1_000_000_000;

function make(over: Partial<{ running: boolean; connected: boolean; active: number; lastActivity: number }> = {}) {
  const o = { running: true, connected: true, active: 0, lastActivity: NOW - CODEX_IDLE_STOP_MS, ...over };
  const order: string[] = [];
  const deps = {
    running: () => o.running,
    connected: () => o.connected,
    activeThreads: vi.fn(async () => o.active),
    lastActivity: () => o.lastActivity,
    park: vi.fn(() => void order.push('park')),
    stop: vi.fn(async () => (order.push('stop'), true)),
    log: () => undefined,
    now: () => NOW,
  };
  return { stopper: new CodexIdleStop(deps), deps, order };
}

describe('CodexIdleStop (#236)', () => {
  it('parks the connection, then stops a server idle for long enough with no active turn', async () => {
    const { stopper, order } = make();
    expect(await stopper.check()).toBe(true);
    expect(order).toEqual(['park', 'stop']);
  });

  it('leaves a server that is busy, recently used, not running, or not connected', async () => {
    for (const over of [{ active: 1 }, { lastActivity: NOW - 1000 }, { running: false }, { connected: false }]) {
      const { stopper, deps } = make(over);
      expect(await stopper.check()).toBe(false);
      expect(deps.stop).not.toHaveBeenCalled();
      expect(deps.park).not.toHaveBeenCalled();
    }
  });

  it('does not ask the server anything while it is not connected (a request would start it)', async () => {
    const { stopper, deps } = make({ connected: false });
    await stopper.check();
    expect(deps.activeThreads).not.toHaveBeenCalled();
  });
});
