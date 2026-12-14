/**
 * Feature usage (#214): the browser report, the tab's route tracking, the daemon's record, the
 * `aw` command names, and the report section. Made-up ids only.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs, type Command } from '../src/cli/args';
import { cliFeatureName, recordCliUse } from '../src/cli/featureUse';
import { ATTENTION_DIR, readAttentionRecords } from '../src/core/telemetry/attentionLog';
import { formatAttentionSummary, summarizeAttention } from '../src/core/telemetry/attentionReport';
import { parseAttentionReport, routeFeature, type AttentionRecord, type TabRoute } from '../src/shared/attention';
import { AttentionTrace } from '../src/webview/common/attentionTrace';

const DAY = 24 * 60 * 60 * 1000;

describe('feature.used report', () => {
  it('accepts a known route and drops anything else', () => {
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'feature.used', route: 'missions' })).toEqual({ id: 'abcdef123456', kind: 'feature.used', route: 'missions' });
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'feature.used', route: 'nope' })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'feature.used' })).toBeUndefined();
    expect(routeFeature('jobs')).toBe('route.jobs');
  });
});

describe('AttentionTrace.navigated', () => {
  function tabAt(first: TabRoute) {
    let route = first;
    const reports: unknown[] = [];
    const trace = new AttentionTrace({
      now: () => 0,
      report: (r) => reports.push(r),
      looking: () => true,
      scrolledToEnd: () => true,
      route: () => route,
      later: () => undefined,
      random: () => 0.2,
    });
    return { trace, reports, go: (r: TabRoute) => (route = r) };
  }

  it('reports each entry into a different route once', () => {
    const t = tabAt('sessions');
    t.trace.navigated();
    t.trace.navigated();
    t.go('missions');
    t.trace.navigated();
    t.go('conversation');
    t.trace.navigated();
    t.trace.navigated();
    expect(t.reports.map((r) => (r as { route: string }).route)).toEqual(['sessions', 'missions', 'conversation']);
    expect((t.reports[0] as { kind: string }).kind).toBe('feature.used');
  });
});

describe('cliFeatureName', () => {
  const name = (argv: string[]) => cliFeatureName(parseArgs(argv) as Command);

  it('names the command and its action, never an argument', () => {
    expect(name(['sessions', '--all'])).toBe('cli.sessions');
    expect(name(['web', 'open'])).toBe('cli.web.open');
    expect(name(['daemon', 'status'])).toBe('cli.daemon.status');
    expect(name(['job', 'add', 'nightly', '--at', '09:00', '--prompt', 'secret text'])).toBe('cli.jobAdd');
    // Read state (#203): one name per verb typed, never the session.
    expect(name(['review', 'abcd'])).toBe('cli.review');
    expect(name(['unread', 'abcd'])).toBe('cli.unread');
    expect(name(['snooze', 'abcd', 'tomorrow'])).toBe('cli.snooze');
  });

  it('skips help, version and metrics', () => {
    expect(name(['--help'])).toBeUndefined();
    expect(name(['--version'])).toBeUndefined();
    expect(name(['metrics', 'attention'])).toBeUndefined();
  });
});

describe('recordCliUse', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aw-feature-'));
  const read = (dir: string) => readAttentionRecords(path.join(dir, ATTENTION_DIR), 0);

  it('appends one record with the name only', () => {
    const dir = tmp();
    try {
      recordCliUse(parseArgs(['sessions']) as Command, dir, () => Date.now());
      const [r] = read(dir);
      expect(r).toMatchObject({ kind: 'feature.used', feature: 'cli.sessions', via: 'cli', client: 'cli' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes nothing while telemetry.attention is off, or for help', () => {
    const dir = tmp();
    try {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ 'telemetry.attention': false }));
      recordCliUse(parseArgs(['sessions']) as Command, dir);
      expect(read(dir)).toEqual([]);
      fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
      recordCliUse(parseArgs(['--help']) as Command, dir);
      expect(read(dir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('feature usage in the report', () => {
  const at = 10 * DAY;
  const use = (id: string, feature: string, when: number, via: 'route' | 'cli' = 'route'): AttentionRecord => ({ v: 1, id, at: when, kind: 'feature.used', feature, via });

  it('counts uses and keeps the latest, most used first', () => {
    const s = summarizeAttention(
      [use('a', 'route.missions', at - 3000), use('b', 'route.missions', at - 1000), use('c', 'cli.sessions', at - 2000, 'cli')],
      { since: 0, until: at },
    );
    expect(s.features['route.missions']).toEqual({ count: 2, lastUsed: at - 1000, via: 'route' });
    expect(s.features['cli.sessions']?.count).toBe(1);
    const text = formatAttentionSummary(s);
    expect(text).toContain('Feature usage');
    expect(text.indexOf('route.missions')).toBeLessThan(text.indexOf('cli.sessions'));
  });

  it('keeps a removed feature\'s history and notes the removal (#220)', () => {
    const s = summarizeAttention([use('a', 'route.analytics', at - 1000), use('b', 'route.jobs', at - 1000)], { since: 0, until: at });
    const text = formatAttentionSummary(s);
    expect(text).toMatch(/route\.analytics\s+1/);
    expect(text).toContain('route.analytics: the Analytics page was removed (#220)');
    // No history, no note: the report for a fleet that never used it is unchanged.
    expect(formatAttentionSummary(summarizeAttention([use('c', 'route.jobs', at - 1000)], { since: 0, until: at }))).not.toContain('Removed features');
  });

  it('says so when nothing was recorded', () => {
    const s = summarizeAttention([use('a', 'route.jobs', at - 1000)], { since: 0, until: at });
    expect(formatAttentionSummary({ ...s, features: {} })).toContain('none recorded');
  });
});
