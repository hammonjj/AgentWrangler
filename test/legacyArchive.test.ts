import { describe, expect, it } from 'vitest';
import { LEGACY_ARCHIVE_KEY, takeLegacyArchivedKeys } from '../src/core/legacyArchive';

function memory(initial?: unknown) {
  const data = new Map<string, unknown>();
  if (initial !== undefined) data.set(LEGACY_ARCHIVE_KEY, initial);
  return {
    data,
    get: <T,>(key: string, d: T) => (data.has(key) ? (data.get(key) as T) : d),
    update: (key: string, value: unknown) => {
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    },
  };
}

describe('takeLegacyArchivedKeys (Archive removal, #222)', () => {
  it('returns the keys that were archived and forgets them, so the migration runs once', () => {
    const s = memory(['claude:a', 'codex:b']);
    expect(takeLegacyArchivedKeys(s)).toEqual(['claude:a', 'codex:b']);
    expect(s.data.has(LEGACY_ARCHIVE_KEY)).toBe(false);
    expect(takeLegacyArchivedKeys(s)).toEqual([]);
  });

  it('drops anything that is not a key, and tolerates a damaged value', () => {
    expect(takeLegacyArchivedKeys(memory(['claude:a', 3, '', null]))).toEqual(['claude:a']);
    const bad = memory({ not: 'a list' });
    expect(takeLegacyArchivedKeys(bad)).toEqual([]);
    expect(bad.data.has(LEGACY_ARCHIVE_KEY)).toBe(false);
  });

  it('does nothing when there is no stored set', () => {
    expect(takeLegacyArchivedKeys(memory())).toEqual([]);
  });
});
