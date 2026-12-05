/**
 * `aw metrics attention --compare <file>` (#202; `docs/plans/triage-inbox.md` §8.3): every figure
 * of this report next to the same figure from an earlier `--json` report (the baseline), with the
 * change. Pure: two summaries in, rows out.
 *
 * The baseline names projects (per-project counts), so it is never committed: it is read from a
 * path the person gives, by default `<data>/attention/snapshots/baseline.json`. Per-project
 * figures are left out of the comparison: the point is the overall before and after.
 */
import { formatDuration, localDay, V1_SUMMARY_KEYS, type AttentionSummary } from './attentionReport';

export type CompareUnit = 'ms' | 'count' | 'share';

export interface CompareRow {
  /** `v1` for #201's figures, `v2` for those added since. */
  generation: 'v1' | 'v2';
  /** Dotted path in the summary, e.g. `timeToFirstLook.overall.median`. */
  path: string;
  unit: CompareUnit;
  baseline?: number;
  current?: number;
  /** current − baseline, when both are there. */
  change?: number;
}

/** Leaves not worth comparing: the window's own times, per-project maps, the hour table. */
const SKIP = [/^window\.(since|until)$/, /^projects\./, /^leftSitting\.byProject\./, /^byHour\b/, /^presence\.records$/, /^features\.[^.]+\.lastUsed$/];
const DURATION_PARENTS = /^(timeToFirstLook|activeFirstLook|timeToReview|glances\.peekMs$|decisions\.[^.]+$|lifecycle\.(firstBusyToFirstDone|firstDoneToClosed|firstBusyToLastActivity))/;

function unitOf(path: string): CompareUnit {
  if (path === 'notifications.shareViaNotification' || path === 'glances.quickShare') return 'share';
  const cut = path.lastIndexOf('.');
  const leaf = path.slice(cut + 1);
  const parent = path.slice(0, cut);
  if (['median', 'p75', 'p90', 'max'].includes(leaf) && DURATION_PARENTS.test(parent)) return 'ms';
  return 'count';
}

/** Every numeric leaf of a summary, as dotted paths, in the summary's own order. */
function leaves(value: unknown, prefix = '', out = new Map<string, number>()): Map<string, number> {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (!SKIP.some((re) => re.test(prefix))) out.set(prefix, value);
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) leaves(v, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}

/** A baseline read from a file: an earlier `--json` report, or undefined when it is not one. */
export function asBaseline(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const w = (value as { window?: unknown }).window;
  if (!w || typeof w !== 'object' || typeof (w as { records?: unknown }).records !== 'number') return undefined;
  return value as Record<string, unknown>;
}

export function compareSummaries(current: AttentionSummary, baseline: Record<string, unknown>): CompareRow[] {
  const now = leaves(current);
  const before = leaves(baseline);
  const v1 = new Set<string>(V1_SUMMARY_KEYS);
  const paths = [...now.keys(), ...[...before.keys()].filter((p) => !now.has(p))];
  const rows = paths.map((path): CompareRow => {
    const c = now.get(path);
    const b = before.get(path);
    return {
      generation: v1.has(path.split('.')[0]!) ? 'v1' : 'v2',
      path,
      unit: unitOf(path),
      ...(b !== undefined ? { baseline: b } : {}),
      ...(c !== undefined ? { current: c } : {}),
      ...(b !== undefined && c !== undefined ? { change: c - b } : {}),
    };
  });
  // v1 first, as the report prints them.
  return [...rows.filter((r) => r.generation === 'v1'), ...rows.filter((r) => r.generation === 'v2')];
}

function show(unit: CompareUnit, v: number | undefined): string {
  if (v === undefined) return '–';
  if (unit === 'ms') return formatDuration(v);
  if (unit === 'share') return `${Math.round(v * 100)}%`;
  return String(Math.round(v * 10) / 10);
}

function showChange(row: CompareRow): string {
  if (row.change === undefined) return '';
  if (row.change === 0) return '(no change)';
  const sign = row.change > 0 ? '+' : '−';
  const mag = Math.abs(row.change);
  const pct = row.baseline ? ` ${sign}${Math.round((mag / Math.abs(row.baseline)) * 100)}%` : '';
  return `(${sign}${show(row.unit, mag)}${row.unit === 'share' ? ' pts' : ''}${pct})`;
}

/** The comparison as text: one line per figure, baseline → now, grouped by section. */
export function formatComparison(rows: readonly CompareRow[], baselineWindow?: { since?: unknown; until?: unknown }): string {
  const out: string[] = [];
  const day = (v: unknown) => (typeof v === 'number' ? localDay(v) : '?');
  out.push(`Compared with the baseline${baselineWindow ? ` (${day(baselineWindow.since)} to ${day(baselineWindow.until)})` : ''}: baseline → now`);
  let section = '';
  let generation = '';
  const width = Math.min(60, Math.max(...rows.map((r) => r.path.length - r.path.indexOf('.') - 1), 10));
  for (const r of rows) {
    if (r.generation !== generation) {
      generation = r.generation;
      out.push('', generation === 'v1' ? 'v1 figures (#201)' : 'Added since v1');
      section = '';
    }
    const top = r.path.split('.')[0]!;
    if (top !== section) {
      section = top;
      out.push(`  ${top}`);
    }
    const label = r.path.slice(top.length + 1) || top;
    out.push(`    ${label.padEnd(width)} ${show(r.unit, r.baseline).padStart(12)} → ${show(r.unit, r.current).padEnd(12)} ${showChange(r)}`.trimEnd());
  }
  return out.join('\n');
}
