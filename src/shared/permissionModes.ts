/**
 * How much a Claude permission mode lets through without asking (#247). Used
 * where nobody is at the keyboard, so a mode is never widened by accident.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { PermissionModeName } from './conversation';

const PERMISSIVENESS: Record<PermissionModeName, number> = {
  plan: 0,
  dontAsk: 1,
  default: 2,
  acceptEdits: 3,
  auto: 4,
  bypassPermissions: 5,
};

/** What an unknown mode counts as. */
export const STRICTEST_MODE: PermissionModeName = 'plan';

const known = (mode: string | undefined): PermissionModeName => (mode !== undefined && Object.prototype.hasOwnProperty.call(PERMISSIVENESS, mode) ? (mode as PermissionModeName) : STRICTEST_MODE);

/** Whether `a` asks more often than `b`, or refuses more. */
export const isStricter = (a: string | undefined, b: string | undefined): boolean => PERMISSIVENESS[known(a)] < PERMISSIVENESS[known(b)];

export const strictest = (first: string | undefined, ...rest: (string | undefined)[]): PermissionModeName =>
  rest.reduce<PermissionModeName>((a, b) => (isStricter(b, a) ? known(b) : a), known(first));
