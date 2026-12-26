import { describe, expect, it } from 'vitest';
import { createDraftStore, DRAFT_PREFIX, MAX_DRAFTS, type DraftStorage } from '../src/webview/common/drafts';

function storage(quota = Infinity): DraftStorage {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      if (v.length > quota) throw new Error('quota');
      data.set(k, v);
    },
    removeItem: (k) => void data.delete(k),
    key: (i) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
  };
}

const draft = (text: string, images: object[] = []) => ({ text, images, files: [] });

describe('composer drafts kept across a reload (#240)', () => {
  it('is read back by a new page, per conversation', () => {
    const s = storage();
    createDraftStore(s).save('claude:a', draft('hello'));
    createDraftStore(s).save('agent:x', draft('other'));
    expect(createDraftStore(s).load('claude:a')).toEqual(draft('hello'));
    expect(createDraftStore(s).load('claude:b')).toBeUndefined();
  });

  it('forgets an empty one', () => {
    const s = storage();
    const store = createDraftStore(s);
    store.save('claude:a', draft('hello'));
    store.save('claude:a', draft(''));
    expect(s.length).toBe(0);
  });

  it('keeps the words when the pictures do not fit', () => {
    const store = createDraftStore(storage(200));
    store.save('claude:a', draft('keep me', [{ data: 'x'.repeat(500) }]));
    expect(store.load('claude:a')).toEqual(draft('keep me'));
  });

  it('drops the longest untouched past the cap, and survives a torn entry or no storage', () => {
    const s = storage();
    let now = 0;
    const store = createDraftStore(s, () => ++now);
    for (let i = 0; i <= MAX_DRAFTS; i++) store.save(`claude:${i}`, draft('t'));
    expect(s.length).toBe(MAX_DRAFTS);
    expect(store.load('claude:0')).toBeUndefined();
    s.setItem(`${DRAFT_PREFIX}claude:torn`, '{');
    expect(store.load('claude:torn')).toBeUndefined();
    expect(() => createDraftStore(undefined).save('claude:a', draft('t'))).not.toThrow();
  });
});
