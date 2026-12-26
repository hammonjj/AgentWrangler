/**
 * Unsent composer drafts, kept in this browser so a reload or a closed tab does not lose them
 * (#240). One storage entry per conversation key, so two tabs writing different conversations never
 * overwrite each other. Nothing is sent anywhere.
 *
 * The storage is passed in: `localStorage` in the page, a map in tests.
 */

export const DRAFT_PREFIX = 'aw.draft:';
/** The most drafts kept; the longest untouched go first. */
export const MAX_DRAFTS = 50;

export interface Draft<Image = unknown, File = unknown> {
  text: string;
  images: Image[];
  files: File[];
}

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

export interface DraftStore<Image, File> {
  load(conversation: string): Draft<Image, File> | undefined;
  /** An empty draft (or none) removes the entry. */
  save(conversation: string, draft: Draft<Image, File> | undefined): void;
}

const isObject = (v: unknown): v is object => typeof v === 'object' && v !== null;

export function createDraftStore<Image, File>(storage: DraftStorage | undefined, now: () => number = Date.now): DraftStore<Image, File> {
  const read = (name: string): { at: number; draft: Draft<Image, File> } | undefined => {
    try {
      const raw = JSON.parse(storage?.getItem(name) ?? 'null') as { at?: unknown; text?: unknown; images?: unknown; files?: unknown } | null;
      if (!raw || typeof raw.text !== 'string') return undefined;
      const list = <T>(v: unknown) => (Array.isArray(v) ? (v.filter(isObject) as T[]) : []);
      return { at: typeof raw.at === 'number' ? raw.at : 0, draft: { text: raw.text, images: list<Image>(raw.images), files: list<File>(raw.files) } };
    } catch {
      return undefined;
    }
  };

  const names = (): string[] => {
    const out: string[] = [];
    for (let i = 0; i < (storage?.length ?? 0); i++) {
      const name = storage?.key(i);
      if (name?.startsWith(DRAFT_PREFIX)) out.push(name);
    }
    return out;
  };

  const prune = (): void => {
    const all = names();
    if (all.length <= MAX_DRAFTS) return;
    all
      .sort((a, b) => (read(b)?.at ?? 0) - (read(a)?.at ?? 0))
      .slice(MAX_DRAFTS)
      .forEach((name) => storage?.removeItem(name));
  };

  return {
    load: (conversation) => read(DRAFT_PREFIX + conversation)?.draft,
    save(conversation, draft) {
      if (!storage || !conversation) return;
      const name = DRAFT_PREFIX + conversation;
      try {
        if (!draft || (draft.text === '' && draft.images.length === 0 && draft.files.length === 0)) {
          storage.removeItem(name);
          return;
        }
        try {
          storage.setItem(name, JSON.stringify({ at: now(), ...draft }));
        } catch {
          // Over quota, almost always pictures: the words are what cannot be had back.
          storage.setItem(name, JSON.stringify({ at: now(), ...draft, images: [] }));
        }
        prune();
      } catch {
        // Private browsing or a full quota: the draft lasts as long as the page.
      }
    },
  };
}
