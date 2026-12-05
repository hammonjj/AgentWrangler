/**
 * What this browser opens at the bare URL (`#/`), remembered between loads (#205).
 *
 * The answer is the daemon's `inbox.enabled`, but the shell has to route before the first
 * snapshot arrives. So the last value the dashboard heard is kept in `localStorage`, and the
 * shell corrects itself if the snapshot says otherwise. The shim reads the same value so its
 * attention records name the route that is actually on screen.
 *
 * Browser-only.
 */
import type { HomeRoute } from '../../shared/appRoutes';

const KEY = 'aw.inbox.home';

/** The Inbox unless this browser last heard `inbox.enabled` was off. */
export function rememberedHome(): HomeRoute {
  try {
    return localStorage.getItem(KEY) === 'sessions' ? 'sessions' : 'inbox';
  } catch {
    return 'inbox'; // storage refused (a private window): the default
  }
}

export function rememberHome(home: HomeRoute): void {
  try {
    localStorage.setItem(KEY, home);
  } catch {
    // Not kept: the next load routes on the default and corrects itself on the snapshot.
  }
}
