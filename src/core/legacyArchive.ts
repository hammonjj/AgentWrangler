/**
 * Archive was removed (#222). What it persisted (the set of archived session keys, under
 * `agentWrangler.archivedKeys` in global state) is read once at startup, handed to the read
 * state as parked sessions (`ReadStateService.parkArchived`), and forgotten, so the migration
 * runs once and the stale key does not linger.
 */

import type { KeyValueStorage } from './keyValueStorage';

export const LEGACY_ARCHIVE_KEY = 'agentWrangler.archivedKeys';

/** The keys that were archived, or none; the stored set is cleared. Anything that is not a string is dropped. */
export function takeLegacyArchivedKeys(storage: KeyValueStorage): string[] {
  const raw = storage.get<unknown>(LEGACY_ARCHIVE_KEY, undefined);
  if (raw === undefined) return [];
  void storage.update(LEGACY_ARCHIVE_KEY, undefined);
  return Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && k.length > 0) : [];
}
