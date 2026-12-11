import { describe, expect, it } from 'vitest';
import { SETTINGS } from '../src/shared/settings';

describe('the settings declaration', () => {
  const byKey = new Map(SETTINGS.map((s) => [s.key, s]));

  it('puts everything remote under Experimental', () => {
    const remote = SETTINGS.filter((s) => s.key.startsWith('remote.'));
    expect(remote.length).toBeGreaterThan(0);
    for (const s of remote) expect(s.group).toBe('Experimental');
  });

  it('ships remote control switched off', () => {
    expect(byKey.get('remote.relay.enabled')?.default).toBe(false);
  });

  it('declares nothing for Discord any more', () => {
    for (const s of SETTINGS) expect(s.key, s.key).not.toMatch(/discord/i);
    expect(byKey.has('remote.enabled')).toBe(false);
    expect(byKey.has('remote.notificationsEnabled')).toBe(false);
    expect(byKey.has('remote.notifyOnDone')).toBe(false);
  });

  it('has no setting for a credential', () => {
    // Credentials live in the keychain. A credential in settings.json is a credential
    // in a screenshot.
    for (const s of SETTINGS) expect(s.key).not.toMatch(/token|secret|password/i);
  });

  it('gives every setting a label and a description', () => {
    for (const s of SETTINGS) {
      expect(s.label, s.key).toBeTruthy();
      expect(s.description, s.key).toBeTruthy();
    }
  });

  it('has no duplicate keys', () => {
    expect(byKey.size).toBe(SETTINGS.length);
  });

  it('keeps each group contiguous, since the sidebar renders them in order', () => {
    const seen = new Set<string>();
    let previous = '';
    for (const s of SETTINGS) {
      if (s.group === previous) continue;
      expect(seen.has(s.group), `${s.group} appears in two places`).toBe(false);
      seen.add(s.group);
      previous = s.group;
    }
  });
});
