/**
 * The Inbox's colours pass 4.5:1 in both themes (#205, triage-inbox.md §6): group headings,
 * project chips, the unread dot and the nav badge. Read straight from the stylesheets, so a
 * shade changed there is checked here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', 'src', 'webview');
const tokens = readFileSync(join(root, 'theme', 'vscodeTokens.css'), 'utf8');
const dashboard = readFileSync(join(root, 'dashboard', 'dashboard.css'), 'utf8');

function luminance(hex: string): number {
  const n = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The value of `name` in the first block of `css` after `marker`. */
function tokenAfter(marker: string, name: string): string {
  const from = tokens.indexOf(marker);
  expect(from).toBeGreaterThanOrEqual(0);
  const m = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(tokens.slice(from));
  expect(m, `${name} after ${marker}`).toBeTruthy();
  return m![1];
}

const THEMES = {
  dark: { marker: 'triage attention colours', editorMarker: ':root {' },
  light: { marker: ":root[data-aw-theme='light'] {\n  --aw-ask", editorMarker: ":root[data-aw-theme='light'] {" },
} as const;

describe('Inbox contrast', () => {
  for (const [theme, m] of Object.entries(THEMES)) {
    const bg = tokenAfter(m.editorMarker, '--vscode-editor-background');

    it(`${theme}: headings and the dot on the editor background`, () => {
      for (const name of ['--aw-ask', '--aw-unread']) {
        expect(contrast(tokenAfter(m.marker, name), bg), `${theme} ${name}`).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${theme}: ask text on the ask row background`, () => {
      expect(contrast(tokenAfter(m.marker, '--aw-ask'), tokenAfter(m.marker, '--aw-ask-bg'))).toBeGreaterThanOrEqual(4.5);
    });

    it(`${theme}: the nav badge`, () => {
      expect(contrast(tokenAfter(m.marker, '--aw-ask'), bg)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('every project chip, both themes', () => {
    const rules = [...dashboard.matchAll(/(:root\[data-aw-theme='light'\] )?#app \.pchip\.h(\d) \{ background: (#[0-9a-fA-F]{6}); color: (#[0-9a-fA-F]{6}); \}/g)];
    expect(rules.length).toBeGreaterThanOrEqual(12);
    for (const r of rules) expect(contrast(r[3], r[4]), r[0]).toBeGreaterThanOrEqual(4.5);
  });
});
