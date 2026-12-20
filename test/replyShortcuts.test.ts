import { describe, expect, it } from 'vitest';
import {
  applicableQuickReplies,
  DEFAULT_QUICK_REPLIES,
  MAX_OFFERS,
  offerSpecsOf,
  parseOfferArg,
  quickRepliesChange,
  quickRepliesOf,
  quickReplyProbes,
} from '../src/shared/replyShortcuts';
import { OfferStore } from '../src/core/offers';
import { parseArgs, parseOffer } from '../src/cli/args';

describe('quick replies (#231)', () => {
  it('nothing stored means the defaults; a stored empty list means no chips', () => {
    expect(quickRepliesOf(undefined)).toEqual(DEFAULT_QUICK_REPLIES);
    expect(quickRepliesOf([])).toEqual([]);
  });

  it('a stored list keeps its valid entries only', () => {
    expect(
      quickRepliesOf([
        { label: 'Ship', text: 'ship it' },
        { label: '', text: 'no label' },
        { label: 'Escape', text: 'x', when: { projectHas: ['../outside'] } },
        { label: 'Abs', text: 'x', when: { projectHas: ['/etc/passwd'] } },
        'junk',
      ]),
    ).toEqual([{ label: 'Ship', text: 'ship it' }]);
  });

  it('a write is all or nothing', () => {
    expect(quickRepliesChange([{ label: 'A', text: 'a' }, { label: 'B', text: '' }])).toBeUndefined();
    expect(quickRepliesChange([{ label: 'A', text: 'a', when: { git: true } }])).toEqual([{ label: 'A', text: 'a', when: { git: true } }]);
    expect(quickRepliesChange('nope')).toBeUndefined();
  });

  it('a chip shows only where its conditions hold', () => {
    const list = [
      { label: 'Yes', text: 'yes' },
      { label: 'Unity', text: 'open unity to this', when: { projectHas: ['ProjectSettings/ProjectVersion.txt'] } },
      { label: 'Merge', text: 'merge', when: { git: true } },
    ];
    expect(quickReplyProbes(list).sort()).toEqual(['.git', 'ProjectSettings/ProjectVersion.txt']);
    const gitOnly = (p: string) => p === '.git';
    expect(applicableQuickReplies(list, '/Users/test/proj', gitOnly).map((c) => c.label)).toEqual(['Yes', 'Merge']);
    expect(applicableQuickReplies(list, '/Users/test/proj', () => true).map((c) => c.label)).toEqual(['Yes', 'Unity', 'Merge']);
    // No folder: only the unconditional ones.
    expect(applicableQuickReplies(list, undefined, () => true).map((c) => c.label)).toEqual(['Yes']);
  });
});

describe('offers (#231)', () => {
  it('Label=value splits at the first =', () => {
    expect(parseOfferArg('Open=open -a X --args a=b')).toEqual({ label: 'Open', value: 'open -a X --args a=b' });
    expect(parseOfferArg('=x')).toBeUndefined();
    expect(parseOfferArg('Label=')).toBeUndefined();
    expect(parseOfferArg('no equals')).toBeUndefined();
  });

  it('checks kind, label, url shape and count', () => {
    expect(offerSpecsOf([{ kind: 'url', label: 'PR', value: 'javascript:alert(1)' }]).ok).toBe(false);
    expect(offerSpecsOf([{ kind: 'url', label: 'PR', value: 'https://example.com/pull/1' }]).ok).toBe(true);
    expect(offerSpecsOf([{ kind: 'exec', label: 'X', value: 'y' }]).ok).toBe(false);
    expect(offerSpecsOf([{ kind: 'run', label: 'x'.repeat(41), value: 'y' }]).ok).toBe(false);
    const many = Array.from({ length: MAX_OFFERS + 1 }, (_, i) => ({ kind: 'reply', label: `R${i}`, value: 'r' }));
    expect(offerSpecsOf(many).ok).toBe(false);
  });

  it('aw offer parses repeated options in order', () => {
    expect(parseOffer(['--reply', 'Merge=merge to main', '--url', 'PR=https://example.com/1', '--run', 'Open=open .'])).toEqual({
      kind: 'offer',
      json: false,
      offers: [
        { kind: 'reply', label: 'Merge', value: 'merge to main' },
        { kind: 'url', label: 'PR', value: 'https://example.com/1' },
        { kind: 'run', label: 'Open', value: 'open .' },
      ],
    });
    expect(parseArgs(['offer', '--clear'])).toEqual({ kind: 'offer', offers: [], json: false });
    expect(parseOffer([])).toHaveProperty('error');
    expect(parseOffer(['--run'])).toHaveProperty('error');
    expect(parseOffer(['--run', 'nolabel'])).toHaveProperty('error');
    expect(parseOffer(['--clear', '--reply', 'A=a'])).toHaveProperty('error');
    expect(parseOffer(['stray'])).toHaveProperty('error');
  });

  it('the store replaces, finds under any key, and clears', () => {
    const store = new OfferStore();
    const fired: string[] = [];
    store.onDidChange((k) => fired.push(k));
    const [a] = store.set('claude:new', [{ kind: 'run', label: 'Open', value: 'true' }]);
    expect(store.get(['claude:old', 'claude:new'])).toHaveLength(1);
    expect(store.find(['claude:old', 'claude:new'], a.id)?.value).toBe('true');
    const [b] = store.set('claude:new', [{ kind: 'reply', label: 'Yes', value: 'yes' }]);
    expect(b.id).not.toBe(a.id);
    expect(store.find(['claude:new'], a.id)).toBeUndefined();
    store.clear('claude:new');
    store.clear('claude:new');
    expect(store.get(['claude:new'])).toEqual([]);
    expect(fired).toEqual(['claude:new', 'claude:new', 'claude:new']);
  });
});
