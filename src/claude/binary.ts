/**
 * Which `claude` to run.
 *
 * Candidates are routinely different versions: whatever the user configured,
 * the copy bundled inside the installed Claude Code VSCode extension, and any
 * standalone install (Homebrew, the native installer, npm) on `PATH` or in a
 * well-known location. The extension and the standalone CLI update on separate
 * schedules, so either one can be ahead; a stale one hides newly released
 * models. Run whichever is newest. An explicit setting still wins outright.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Version-sorted so "10" beats "9", which a plain string sort gets wrong. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const EXT_DIR_RE = /^anthropic\.claude-code-(\d+(?:\.\d+)*)-/;

interface Candidate {
  version: string;
  binary: string;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function newestBundled(extensionsDir: string): Candidate | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(extensionsDir);
  } catch {
    return undefined;
  }
  const candidates: Candidate[] = [];
  for (const name of names) {
    const m = EXT_DIR_RE.exec(name);
    if (!m) continue;
    const binary = path.join(extensionsDir, name, 'resources', 'native-binary', 'claude');
    // A partially installed or pruned extension directory has no binary; skip it.
    if (isFile(binary)) candidates.push({ version: m[1], binary });
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0];
}

/** The newest `claude` bundled with an installed Claude Code extension, if any. */
export function bundledClaudeBinary(extensionsDir = defaultExtensionsDir()): string | undefined {
  return newestBundled(extensionsDir)?.binary;
}

function defaultExtensionsDir(): string {
  return path.join(os.homedir(), '.vscode', 'extensions');
}

/**
 * Standalone `claude` installs worth checking. The extension host's `PATH` often
 * lacks Homebrew and `~/.local/bin`, so the usual locations are listed too.
 */
export function standaloneClaudeCandidates(envPath = process.env.PATH ?? ''): string[] {
  const home = os.homedir();
  const dirs = [
    ...envPath.split(path.delimiter).filter(Boolean),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    const binary = path.join(dir, 'claude');
    let real: string;
    try {
      real = fs.realpathSync(binary);
    } catch {
      continue;
    }
    if (seen.has(real) || !isFile(real)) continue;
    seen.add(real);
    out.push(binary);
  }
  return out;
}

const VERSION_RE = /(\d+\.\d+\.\d+)/;
const versionCache = new Map<string, { mtimeMs: number; version: string | undefined }>();

/** `claude --version`, cached per binary until the file changes. */
export function probeVersion(binary: string): string | undefined {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(binary).mtimeMs;
  } catch {
    return undefined;
  }
  const cached = versionCache.get(binary);
  if (cached && cached.mtimeMs === mtimeMs) return cached.version;
  let version: string | undefined;
  try {
    const out = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    version = VERSION_RE.exec(out)?.[1];
  } catch {
    version = undefined;
  }
  versionCache.set(binary, { mtimeMs, version });
  return version;
}

export interface ResolveOptions {
  extensionsDir?: string;
  standalone?: () => string[];
  probe?: (binary: string) => string | undefined;
}

/**
 * @param configured `agentWrangler.claudeBinaryPath`. Anything other than the
 *   default `'claude'` is an explicit choice and wins outright.
 */
export function resolveClaudeBinary(configured: string, o: ResolveOptions = {}): string {
  const trimmed = configured.trim();
  if (trimmed && trimmed !== 'claude') return trimmed;

  const candidates: Candidate[] = [];
  const bundled = newestBundled(o.extensionsDir ?? defaultExtensionsDir());
  if (bundled) candidates.push(bundled);
  const probe = o.probe ?? probeVersion;
  for (const binary of (o.standalone ?? standaloneClaudeCandidates)()) {
    const version = probe(binary);
    if (version) candidates.push({ version, binary });
  }
  if (candidates.length === 0) return 'claude';
  // Stable sort: on a tie the bundled binary (pushed first) wins, since it is
  // what the Claude Code panel itself runs.
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0].binary;
}
