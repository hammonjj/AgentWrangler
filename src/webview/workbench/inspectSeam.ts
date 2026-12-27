/**
 * Opens one worker's inspector for a work card (#253), by pressing the work panel's own controls:
 * the panel stays the only thing that draws and reads workers. It relies on the ids and data
 * attributes the panel renders (`#wbWork`, `#awWork`, `.wp-strip`, `data-wp-inspect`).
 */
import { handleWorkInspect } from '../common/shellBus';

/** A panel just opened waits for the table's next snapshot before it lists anything. */
const WAIT_MS = 4_000;
const STEP_MS = 100;

export function installInspectSeam(): void {
  handleWorkInspect(async ({ workId, workerId }) => {
    const aside = document.getElementById('wbWork');
    if (!aside) return false;
    if (aside.hidden) {
      const opener = document.getElementById('awWork');
      // No panel on this route.
      if (!opener || opener.hidden) return false;
      opener.click();
    } else if (aside.classList.contains('wp-collapsed')) aside.querySelector<HTMLElement>('.wp-strip')?.click();
    const selector = `[data-wp-inspect="${CSS.escape(workerId)}"][data-work="${CSS.escape(workId)}"]`;
    for (let waited = 0; waited <= WAIT_MS; waited += STEP_MS) {
      // Already inspecting another worker: back to the list first.
      aside.querySelector<HTMLElement>('[data-wp="back"]')?.click();
      const button = aside.querySelector<HTMLElement>(selector);
      if (button) {
        button.click();
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, STEP_MS));
    }
    return false;
  });
}
