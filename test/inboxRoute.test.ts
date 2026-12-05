/**
 * The Inbox's route and record (#205): `#/inbox`, the bare URL as the home route, the shell
 * following a change of home, and the `inbox.filter` record. Made-up ids only.
 */
import { describe, expect, it } from 'vitest';
import { formatRoute, initialRouterState, isBareHash, isTableRoute, parseRoute, routeTitle, routerStep, shellTableView } from '../src/shared/appRoutes';
import { parseAttentionReport, type AttentionRecord } from '../src/shared/attention';
import { AttentionRecorder } from '../src/core/telemetry/attentionRecorder';
import { AttentionTrace, routeOfHash } from '../src/webview/common/attentionTrace';
import { DEFAULT_CONFIG } from '../src/core/config';

describe('the Inbox route', () => {
  it('parses and formats #/inbox, a table route of its own', () => {
    expect(parseRoute('#/inbox')).toEqual({ kind: 'inbox' });
    expect(formatRoute({ kind: 'inbox' })).toBe('#/inbox');
    expect(isTableRoute({ kind: 'inbox' })).toBe(true);
    expect(shellTableView('inbox')).toBe('inbox');
    expect(routeTitle({ kind: 'inbox' })).toBe('Inbox');
    expect(routeTitle({ kind: 'sessions' })).toBe('All sessions');
  });

  it('the bare URL opens the home route; with the Inbox off, the session table as before', () => {
    for (const hash of ['', '#', '#/', '#//']) {
      expect(isBareHash(hash)).toBe(true);
      expect(parseRoute(hash, 'inbox')).toEqual({ kind: 'inbox' });
      expect(parseRoute(hash, 'sessions')).toEqual({ kind: 'sessions' });
      expect(parseRoute(hash)).toEqual({ kind: 'sessions' });
    }
    expect(isBareHash('#/sessions')).toBe(false);
    expect(parseRoute('#/sessions', 'inbox')).toEqual({ kind: 'sessions' });
  });

  it('a change of home on the bare URL shows the new one, without touching the URL or focus', () => {
    let step = routerStep(initialRouterState(), { type: 'start', route: { kind: 'inbox' } });
    expect(step.effects).toEqual([{ type: 'tableView', view: 'inbox' }]);
    step = routerStep(step.state, { type: 'home', route: { kind: 'sessions' } });
    expect(step.state.route).toEqual({ kind: 'sessions' });
    expect(step.effects).toEqual([{ type: 'tableView', view: 'sessions' }]);
  });

  it('the records name the route on screen', () => {
    expect(routeOfHash('#/inbox')).toBe('inbox');
    expect(routeOfHash('#/', 'inbox')).toBe('inbox');
    expect(routeOfHash('#/', 'sessions')).toBe('sessions');
    expect(routeOfHash('#/sessions', 'inbox')).toBe('sessions');
  });

  it('settings default to the Inbox on and two hours to park', () => {
    expect(DEFAULT_CONFIG.inboxEnabled).toBe(true);
    expect(DEFAULT_CONFIG.inboxParkAfterMinutes).toBe(120);
  });
});

describe('inbox.filter', () => {
  it('accepts all or project, nothing else, and never a project name', () => {
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'inbox.filter', filter: 'project' })).toEqual({ id: 'abcdef123456', kind: 'inbox.filter', filter: 'project' });
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'inbox.filter', filter: 'all', project: 'proj' })).toEqual({ id: 'abcdef123456', kind: 'inbox.filter', filter: 'all' });
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'inbox.filter', filter: 'proj' })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'inbox.filter' })).toBeUndefined();
  });

  it('the tab reports it with no session', () => {
    const reports: unknown[] = [];
    const trace = new AttentionTrace({ now: () => 0, report: (r) => reports.push(r), looking: () => true, scrolledToEnd: () => true, route: () => 'inbox', later: () => undefined, random: () => 0.3 });
    trace.inboxFilter('project');
    expect(reports).toEqual([{ id: expect.any(String), kind: 'inbox.filter', filter: 'project' }]);
  });

  it('the daemon writes exactly the §8.2 fields, and nothing while off', () => {
    const written: AttentionRecord[] = [];
    let on = true;
    const log = {
      get isEnabled() {
        return on;
      },
      append: (r: AttentionRecord) => {
        if (!on) return false;
        written.push(r);
        return true;
      },
    };
    const rec = new AttentionRecorder({ log, now: () => 1_800_000_000_000, random: () => 0.5 });
    rec.report({ id: 'abcdef12', kind: 'inbox.filter', filter: 'all' }, 'loopback');
    expect(written).toHaveLength(1);
    const { id, ...rest } = written[0];
    expect(id).toEqual(expect.any(String));
    expect(rest).toEqual({ v: 1, at: 1_800_000_000_000, client: 'loopback', kind: 'inbox.filter', filter: 'all' });
    on = false;
    rec.report({ id: 'abcdef13', kind: 'inbox.filter', filter: 'project' }, 'loopback');
    expect(written).toHaveLength(1);
  });
});
