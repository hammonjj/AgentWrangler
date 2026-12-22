import { describe, expect, it, vi } from 'vitest';
import {
  DAEMON_NEVER_STARTED_MS,
  HostHousekeeping,
  UNADOPTABLE_GRACE_MS,
  unadoptable,
} from '../src/core/session/hostHousekeeping';
import type { ScanResult } from '../src/core/session/hostSupervisor';
import type { HostManifest } from '../src/shared/sessionProtocol';

const NOW = 10_000_000_000;

function manifest(over: Partial<HostManifest>): HostManifest {
  return {
    v: 1,
    hostId: 'abcdefgh',
    provider: 'claude',
    sessionId: 's1',
    cwd: '/Users/test/proj',
    hostPid: 4321,
    socketPath: '/tmp/x.sock',
    startedAt: NOW,
    ...over,
  } as HostManifest;
}

function setup(scan: ScanResult, live: string[] = []) {
  const supervisor = {
    scan: vi.fn(() => scan),
    collect: vi.fn(),
    stopHost: vi.fn(async () => 'ended' as const),
  };
  const reapNeverStarted = vi.fn(async () => []);
  const hk = new HostHousekeeping({
    supervisor: supervisor as never,
    reapNeverStarted,
    isLiveSession: (id) => live.includes(id),
    log: () => undefined,
    now: () => NOW,
  });
  return { hk, supervisor, reapNeverStarted };
}

describe('HostHousekeeping (#232, #233)', () => {
  it('ends never-started sessions past the host rule, then collects', async () => {
    const scan = { alive: [], dead: [], foreign: [] };
    const { hk, supervisor, reapNeverStarted } = setup(scan);
    await hk.run();
    expect(reapNeverStarted).toHaveBeenCalledWith(DAEMON_NEVER_STARTED_MS);
    expect(supervisor.collect).toHaveBeenCalledWith(scan, NOW, expect.any(Function));
  });

  it('spares the files of a dead host whose session the registry still has live', async () => {
    const scan = { alive: [], dead: [], foreign: [] };
    const { hk, supervisor } = setup(scan, ['live-1']);
    await hk.run();
    const keep = supervisor.collect.mock.calls[0][2] as (m: HostManifest) => boolean;
    expect(keep(manifest({ sessionId: 'live-1' }))).toBe(true);
    expect(keep(manifest({ sessionId: 'gone-1' }))).toBe(false);
    expect(keep(manifest({ sessionId: undefined }))).toBe(false);
  });

  it('stops live hosts that never reported a session id, after the grace period only', async () => {
    const old = manifest({ hostId: 'oldnoids', sessionId: undefined, startedAt: NOW - UNADOPTABLE_GRACE_MS });
    const fresh = manifest({ hostId: 'newnoids', sessionId: undefined, startedAt: NOW - 1000 });
    const owned = manifest({ hostId: 'ownedabc', startedAt: 0 });
    expect(unadoptable([old, fresh, owned], NOW)).toEqual([old]);
    const { hk, supervisor } = setup({ alive: [old, fresh, owned], dead: [], foreign: [] });
    await hk.run();
    expect(supervisor.stopHost).toHaveBeenCalledTimes(1);
    expect(supervisor.stopHost).toHaveBeenCalledWith(old);
  });

  it('a failing reap does not stop the collect, and concurrent runs share one sweep', async () => {
    const scan = { alive: [], dead: [], foreign: [] };
    const { hk, supervisor, reapNeverStarted } = setup(scan);
    reapNeverStarted.mockRejectedValueOnce(new Error('boom'));
    await Promise.all([hk.run(), hk.run()]);
    expect(reapNeverStarted).toHaveBeenCalledTimes(1);
    expect(supervisor.collect).toHaveBeenCalledTimes(1);
  });

  it('does nothing once disposed', async () => {
    const { hk, supervisor } = setup({ alive: [], dead: [], foreign: [] });
    hk.dispose();
    await hk.run();
    expect(supervisor.scan).not.toHaveBeenCalled();
  });
});
