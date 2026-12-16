/** What the table pane needs from the app to list installed skills (the Skills view). */
import type { SkillView } from '../shared/skills';

export interface SkillDirectory {
  /** A fresh scan, every time the view is opened: skills are installed outside the app. */
  list(): Promise<SkillView[]>;
  /** A skill's SKILL.md. The id is looked up in a fresh scan: a client never names a path. */
  read(id: string): Promise<string>;
  /** Replace a skill's SKILL.md. Rejects with a message the person should read. */
  write(id: string, text: string): Promise<void>;
}
