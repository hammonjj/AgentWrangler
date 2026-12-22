import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rotateLog, rotateLogIfOver } from '../src/core/logRotation';
import { LOG_FILE_NAME, startFileLog } from '../src/core/fileLog';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-logrot-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const read = (f: string) => fs.readFileSync(f, 'utf8');

describe('rotateLogIfOver', () => {
  it('leaves a file at or under the cap alone', () => {
    const f = path.join(dir, 'a.log');
    fs.writeFileSync(f, 'x'.repeat(10));
    expect(rotateLogIfOver(f, { maxBytes: 10 })).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['a.log']);
  });

  it('does nothing for a missing file', () => {
    expect(rotateLogIfOver(path.join(dir, 'none.log'), { maxBytes: 1 })).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('renames a file over the cap to .1', () => {
    const f = path.join(dir, 'a.log');
    fs.writeFileSync(f, 'x'.repeat(11));
    expect(rotateLogIfOver(f, { maxBytes: 10 })).toBe(true);
    expect(fs.existsSync(f)).toBe(false);
    expect(read(`${f}.1`)).toBe('x'.repeat(11));
  });

  it('shifts older generations and drops the oldest past keep', () => {
    const f = path.join(dir, 'a.log');
    for (const gen of ['g1', 'g2', 'g3', 'g4']) {
      fs.writeFileSync(f, gen);
      rotateLog(f, { keep: 3 });
    }
    expect(fs.readdirSync(dir).sort()).toEqual(['a.log.1', 'a.log.2', 'a.log.3']);
    expect([read(`${f}.1`), read(`${f}.2`), read(`${f}.3`)]).toEqual(['g4', 'g3', 'g2']);
  });
});

describe('startFileLog rotation', () => {
  it('rotates an oversized log when it opens', () => {
    const f = path.join(dir, LOG_FILE_NAME);
    fs.writeFileSync(f, 'x'.repeat(100));
    const log = startFileLog(dir, { echo: false, maxBytes: 50 });
    log.close();
    expect(read(`${f}.1`)).toBe('x'.repeat(100));
  });

  it('rotates once what it wrote passes the cap', async () => {
    const f = path.join(dir, LOG_FILE_NAME);
    const log = startFileLog(dir, { echo: false, maxBytes: 200, keep: 2 });
    for (let i = 0; i < 22; i++) log(`line ${i} ${'y'.repeat(20)}`);
    log.close();
    await vi.waitFor(() => {
      const names = fs.readdirSync(dir).sort();
      expect(names).toEqual([LOG_FILE_NAME, `${LOG_FILE_NAME}.1`, `${LOG_FILE_NAME}.2`]);
      // Every file stays near the cap, and the newest line is in the live file.
      for (const n of names) expect(fs.statSync(path.join(dir, n)).size).toBeLessThan(260);
      expect(read(f)).toContain('line 21 ');
    });
  });
});
