import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEVICE_TTL_MS, WebDeviceStore } from '../src/core/web/devices';
import { newRelayKey } from '../src/shared/relay';

const dirs: string[] = [];
function store(now: () => number = () => 1_000_000): { s: WebDeviceStore; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-relay-devices-'));
  dirs.push(dir);
  const file = path.join(dir, 'web-devices.json');
  return { s: new WebDeviceStore(file, now), file };
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('relay devices (#174)', () => {
  it('keeps a relay device\'s key, lists it, and survives a reload', () => {
    const { s, file } = store();
    const key = newRelayKey();
    const d = s.issueRelay('Remote device', key);
    expect(d.scope).toBe('relay');
    expect(s.relayKeyOf(d.id)).toBe(key);
    expect(s.list().map((x) => x.scope)).toEqual(['relay']);
    // The file is private: it holds the key.
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(new WebDeviceStore(file, () => 1_000_000).relayKeyOf(d.id)).toBe(key);
  });

  it('gives no key once revoked or expired, and never for a listener device', () => {
    let now = 1_000_000;
    const { s } = store(() => now);
    const d = s.issueRelay('Remote device', newRelayKey());
    const lan = s.issue('Phone', undefined, 'lan');
    expect(s.relayKeyOf(lan.device.id)).toBeUndefined();
    const revoked: string[] = [];
    s.onDidRevoke((id) => revoked.push(id));
    s.revoke(d.id);
    expect(s.relayKeyOf(d.id)).toBeUndefined();
    expect(revoked).toEqual([d.id]);

    const e = s.issueRelay('Remote device', newRelayKey());
    now += DEVICE_TTL_MS + 1;
    expect(s.relayKeyOf(e.id)).toBeUndefined();
  });

  it('a relay device cannot sign in to a listener', () => {
    const { s } = store();
    s.issueRelay('Remote device', newRelayKey());
    // Its stand-in credential hash matches nothing anyone holds; and the scope never matches.
    expect(s.verify('anything', 'lan')).toBeUndefined();
    expect(s.verify('anything', 'loopback')).toBeUndefined();
  });
});

describe('push subscriptions per browser', () => {
  const sub = (n: number) => ({ endpoint: `https://web.push.apple.com/${n}`, p256dh: `p${n}`, auth: `a${n}` });
  const endpoints = (s: WebDeviceStore) => s.relayPushTargets().map((t) => t.push.endpoint);

  it('keeps one per browser on a shared device, newest first, and survives a reload', () => {
    let now = 1_000_000;
    const { s, file } = store(() => now);
    const d = s.issueRelay('Signed-in browsers (password)', newRelayKey());
    s.addRelayPush(d.id, sub(1));
    now += 10;
    s.addRelayPush(d.id, sub(2));
    expect(endpoints(s)).toEqual([sub(2).endpoint, sub(1).endpoint]);
    // The same browser again moves nothing and writes nothing new.
    s.addRelayPush(d.id, sub(1));
    expect(endpoints(s)).toEqual([sub(2).endpoint, sub(1).endpoint]);
    // New keys for a known endpoint: refreshed, keeps its first date, moves to the front.
    now += 10;
    s.addRelayPush(d.id, { ...sub(1), p256dh: 'p1b' });
    const first = s.relayPushTargets()[0];
    expect(first.push).toEqual({ ...sub(1), p256dh: 'p1b', addedAt: 1_000_000 });
    expect(first.name).toBe('Signed-in browsers (password)');
    expect(new WebDeviceStore(file, () => now).relayPushTargets().map((t) => t.push.endpoint)).toEqual([sub(1).endpoint, sub(2).endpoint]);
  });

  it('keeps at most five, dropping the oldest', () => {
    const { s } = store();
    const d = s.issueRelay('Remote device', newRelayKey());
    for (let n = 1; n <= 7; n++) s.addRelayPush(d.id, sub(n));
    expect(endpoints(s)).toEqual([7, 6, 5, 4, 3].map((n) => sub(n).endpoint));
  });

  it('forgets one endpoint, or all of them', () => {
    const { s } = store();
    const d = s.issueRelay('Remote device', newRelayKey());
    s.addRelayPush(d.id, sub(1));
    s.addRelayPush(d.id, sub(2));
    s.dropRelayPush(d.id, sub(1).endpoint);
    expect(endpoints(s)).toEqual([sub(2).endpoint]);
    s.dropRelayPush(d.id, 'https://web.push.apple.com/unknown');
    expect(endpoints(s)).toEqual([sub(2).endpoint]);
    s.addRelayPush(d.id, sub(3));
    s.clearRelayPush(d.id);
    expect(endpoints(s)).toEqual([]);
  });

  it('ignores push for a device that is not a relay device', () => {
    const { s } = store();
    const lan = s.issue('Phone', undefined, 'lan');
    s.addRelayPush(lan.device.id, sub(1));
    expect(endpoints(s)).toEqual([]);
  });

  it('reads a file from before, where a device held one subscription', () => {
    const { s, file } = store();
    const d = s.issueRelay('Remote device', newRelayKey());
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { devices: Record<string, unknown>[] };
    raw.devices[0].push = sub(9);
    fs.writeFileSync(file, JSON.stringify(raw));
    const reloaded = new WebDeviceStore(file, () => 1_000_000);
    expect(reloaded.relayPushTargets()).toEqual([{ id: d.id, name: 'Remote device', push: { ...sub(9), addedAt: 1_000_000 } }]);
  });
});
