import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bundledClaudeBinary, resolveClaudeBinary } from '../src/claude/binary';

const made: string[] = [];

function extensionsDir(versions: string[], opts: { withBinary?: boolean } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-ext-'));
  made.push(root);
  for (const v of versions) {
    const dir = path.join(root, `anthropic.claude-code-${v}-darwin-arm64`, 'resources', 'native-binary');
    fs.mkdirSync(dir, { recursive: true });
    if (opts.withBinary !== false) fs.writeFileSync(path.join(dir, 'claude'), '');
  }
  // Noise that must be ignored.
  fs.mkdirSync(path.join(root, 'some.other-extension-1.0.0'), { recursive: true });
  return root;
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('bundledClaudeBinary', () => {
  it('picks the newest installed Claude Code, by version and not by string', () => {
    // "2.1.9" sorts after "2.1.10" as a string, which would silently pin the
    // runner to an old binary.
    const dir = extensionsDir(['2.1.9', '2.1.10', '2.0.300']);
    expect(bundledClaudeBinary(dir)).toContain('claude-code-2.1.10-');
  });

  it('ignores an extension directory with no binary in it', () => {
    const dir = extensionsDir(['2.1.267'], { withBinary: false });
    expect(bundledClaudeBinary(dir)).toBeUndefined();
  });

  it('returns nothing when there is no extensions directory at all', () => {
    expect(bundledClaudeBinary(path.join(os.tmpdir(), 'aw-does-not-exist'))).toBeUndefined();
  });
});

describe('resolveClaudeBinary', () => {
  const missing = path.join(os.tmpdir(), 'aw-does-not-exist');
  const brew = '/opt/homebrew/bin/claude';
  /** Fake standalone installs: binary path → what `--version` reports. */
  const standalone = (versions: Record<string, string | undefined>) => ({
    standalone: () => Object.keys(versions),
    probe: (binary: string) => versions[binary],
  });

  it('runs a standalone install when it is newer than the bundled one', () => {
    const dir = extensionsDir(['2.1.327']);
    expect(resolveClaudeBinary('claude', { extensionsDir: dir, ...standalone({ [brew]: '2.1.352' }) })).toBe(brew);
  });

  it('runs the bundled binary when it is newer than any standalone install', () => {
    const dir = extensionsDir(['2.1.360']);
    expect(resolveClaudeBinary('claude', { extensionsDir: dir, ...standalone({ [brew]: '2.1.352' }) })).toContain(
      'claude-code-2.1.360-',
    );
  });

  it('prefers the bundled binary on a tie, since that is what the panel runs', () => {
    const dir = extensionsDir(['2.1.352']);
    expect(resolveClaudeBinary('claude', { extensionsDir: dir, ...standalone({ [brew]: '2.1.352' }) })).toContain(
      'claude-code-2.1.352-',
    );
  });

  it('compares standalone versions numerically and skips ones that fail to report', () => {
    const binary = resolveClaudeBinary('claude', {
      extensionsDir: missing,
      ...standalone({ '/a/claude': '2.1.9', '/b/claude': '2.1.10', '/c/claude': undefined }),
    });
    expect(binary).toBe('/b/claude');
  });

  it('an explicit setting wins outright', () => {
    const dir = extensionsDir(['2.1.999']);
    expect(resolveClaudeBinary(brew, { extensionsDir: dir })).toBe(brew);
  });

  it('falls back to bare `claude` when nothing is found', () => {
    expect(resolveClaudeBinary('claude', { extensionsDir: missing, ...standalone({}) })).toBe('claude');
    expect(resolveClaudeBinary('  ', { extensionsDir: missing, ...standalone({}) })).toBe('claude');
  });
});
