/**
 * Deterministic ids for the project/work contracts (#238): the same facts give
 * the same id on every client, after every restart, so replaying a signal is a
 * duplicate and not a second thing. A name, not a secret or a digest to trust.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */

const OFFSET = 0xcbf29ce484222325n;
const PRIME = 0x100000001b3n;

/** `<prefix>-<16 hex>`: FNV-1a 64 over the parts, which are kept apart ("a","bc" differs from "ab","c"). */
export function stableId(prefix: string, ...parts: readonly (string | number)[]): string {
  const text = JSON.stringify(parts);
  let h = OFFSET;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = BigInt.asUintN(64, h * PRIME);
  }
  return `${prefix}-${h.toString(16).padStart(16, '0')}`;
}
