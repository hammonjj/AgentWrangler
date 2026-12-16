/** What the table pane needs from the app to list installed skills (the Skills view). */
import type { SkillView } from '../shared/skills';

export interface SkillDirectory {
  /** A fresh scan, every time the view is opened: skills are installed outside the app. */
  list(): Promise<SkillView[]>;
}
