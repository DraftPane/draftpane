import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DRAFT_NAME,
  DraftStore,
  clearBrowserData,
  isDefaultSettings,
  loadAppInstallState,
  loadMoveState,
  loadReopenDismissed,
  loadSettings,
  headingName,
  isUntitledName,
  nextUntitledName,
  resolveModeForContent,
  parseSettings,
  saveAppInstallState,
  saveMoveState,
  saveReopenDismissed,
  saveSettings,
  storageBytes,
  uniqueName,
  type MovedDraft,
} from '../src/storage';

function freshStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
    clear: () => map.clear(),
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

/** `freshStorage` that throws QuotaExceededError once keys plus values exceed `limit` characters. */
function limitedStorage(limit: number): Storage {
  const storage = freshStorage();
  const used = (): number => {
    let total = 0;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)!;
      total += key.length + storage.getItem(key)!.length;
    }
    return total;
  };
  const setItem = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    const previous = storage.getItem(key);
    const next = used() - (previous === null ? 0 : key.length + previous.length) + key.length + value.length;
    if (next > limit) throw new DOMException('full', 'QuotaExceededError');
    setItem(key, value);
  };
  return storage;
}

/** Text deflate cannot shrink, so its encoded body is as large as the legacy one. */
function incompressible(length: number): string {
  let state = 7;
  let text = '';
  while (text.length < length) {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    text += String.fromCharCode(0x4e00 + (state % 0x5000));
  }
  return text;
}

const LEGACY_INDEX = JSON.stringify({ activeId: 'old', drafts: [{ id: 'old', name: 'old.md', updatedAt: 1 }] });

/** Near-full storage holding a legacy body that has room for one copy only. */
function tightLegacyStorage(text: string): Storage {
  const tight = limitedStorage(LEGACY_INDEX.length + 'draftpane:drafts'.length + text.length + 200);
  tight.setItem('draftpane:drafts', LEGACY_INDEX);
  tight.setItem('draftpane:draft:old', text);
  return tight;
}

/** A store whose startup migration was refused, leaving the legacy body in place. */
function strandedLegacyStore(tight: Storage): DraftStore {
  const setItem = tight.setItem;
  tight.setItem = (key, value) => {
    if (key.startsWith('draftpane:body:')) throw new DOMException('full', 'QuotaExceededError');
    setItem(key, value);
  };
  const store = new DraftStore(tight);
  tight.setItem = setItem;
  return store;
}

describe('DraftStore', () => {
  let storage: Storage;
  let store: DraftStore;

  beforeEach(() => {
    storage = freshStorage();
    store = new DraftStore(storage);
  });

  it('creates at least one draft on empty storage', () => {
    expect(store.list().length).toBeGreaterThanOrEqual(1);
    expect(store.list()[0]!.name).toBe(DEFAULT_DRAFT_NAME);
  });

  it('writes and reads draft content, updating recency order', () => {
    vi.useFakeTimers();
    try {
      const first = store.active;
      store.write(first.id, 'hello world');
      vi.setSystemTime(Date.now() + 1000);
      const second = store.create();
      vi.setSystemTime(Date.now() + 1000);
      store.write(second.id, 'newer');
      expect(store.read(second.id)).toBe('newer');
      expect(store.list()[0]!.id).toBe(second.id);
      expect(store.read(first.id)).toBe('hello world');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps activeId pointing at an existing draft after removal', () => {
    const a = store.active;
    const b = store.create();
    store.write(b.id, 'keep me');
    store.remove(a.id);
    expect(store.active.id).toBe(b.id);
  });

  it('keeps the active draft when a different draft is removed', () => {
    const a = store.active;
    store.write(a.id, 'stay');
    const b = store.create();
    store.activate(a.id);
    store.remove(b.id);
    expect(store.active.id).toBe(a.id);
    expect(store.read(a.id)).toBe('stay');
    expect(store.has(b.id)).toBe(false);
    expect(store.has(a.id)).toBe(true);
    expect(store.list().map((d) => d.id)).toEqual([a.id]);
  });

  it('falls back to a fresh draft when the last draft is removed', () => {
    const only = store.active;
    store.remove(only.id);
    expect(store.list().length).toBe(1);
    expect(store.active.id).not.toBe(only.id);
  });

  it('switches the active draft via activate', () => {
    const a = store.active;
    const b = store.create();
    store.activate(a.id);
    expect(store.active.id).toBe(a.id);
    expect(() => store.activate('missing')).toThrow();
    expect(store.active.id).not.toBe(b.id);
  });

  it('renames a draft', () => {
    const a = store.active;
    store.rename(a.id, 'chapter-1.md');
    expect(store.active.name).toBe('chapter-1.md');
  });

  it('rebuilds a valid index from corrupted JSON', () => {
    storage.setItem('draftpane:drafts', '{not json');
    const recovered = new DraftStore(storage);
    expect(recovered.list().length).toBeGreaterThanOrEqual(1);
  });

  it('recovers drafts when activeId points at a missing entry', () => {
    const a = store.active;
    const b = store.create();
    store.write(b.id, 'second');
    const raw = JSON.parse(storage.getItem('draftpane:drafts')!);
    raw.activeId = 'ghost';
    storage.setItem('draftpane:drafts', JSON.stringify(raw));
    const recovered = new DraftStore(storage);
    expect(recovered.active.id).not.toBe('ghost');
    expect(recovered.list().length).toBe(2);
  });

  it('stores bodies compressed and reads them back from a fresh store', () => {
    const text = '# Notes\n\n' + '- a repeated list item with *emphasis* 😀\n'.repeat(300);
    store.write(store.active.id, text);
    const stored = storage.getItem(`draftpane:body:${store.active.id}`)!;
    expect(stored.length).toBeLessThan(text.length / 4);
    expect(new DraftStore(storage).read(store.active.id)).toBe(text);
  });

  it('migrates plain-text bodies from older versions', () => {
    const legacy = freshStorage();
    const text = 'legacy draft body\n'.repeat(100);
    legacy.setItem('draftpane:drafts', JSON.stringify({ activeId: 'old', drafts: [{ id: 'old', name: 'old.md', updatedAt: 1 }] }));
    legacy.setItem('draftpane:draft:old', text);
    const migrated = new DraftStore(legacy);
    expect(legacy.getItem('draftpane:draft:old')).toBeNull();
    expect(legacy.getItem('draftpane:body:old')!.length).toBeLessThan(text.length);
    expect(migrated.read('old')).toBe(text);
  });

  it('keeps a plain-text body readable when migrating it exceeds the quota', () => {
    const full = freshStorage();
    full.setItem('draftpane:drafts', JSON.stringify({ activeId: 'old', drafts: [{ id: 'old', name: 'old.md', updatedAt: 1 }] }));
    full.setItem('draftpane:draft:old', 'still here');
    const setItem = full.setItem.bind(full);
    full.setItem = (key, value) => {
      if (key.startsWith('draftpane:body:')) throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    };
    expect(new DraftStore(full).read('old')).toBe('still here');
  });

  it('removes both current and legacy bodies when a draft is deleted', () => {
    const a = store.active;
    store.write(a.id, 'body');
    storage.setItem(`draftpane:draft:${a.id}`, 'stale');
    store.create();
    store.remove(a.id);
    expect(storage.getItem(`draftpane:body:${a.id}`)).toBeNull();
    expect(storage.getItem(`draftpane:draft:${a.id}`)).toBeNull();
  });

  it('migrates a legacy body that only fits by replacing it', () => {
    const text = incompressible(2000);
    const tight = tightLegacyStorage(text);
    const migrated = new DraftStore(tight);
    expect(tight.getItem('draftpane:draft:old')).toBeNull();
    expect(migrated.read('old')).toBe(text);
  });

  it('lets an autosave replace a legacy body that could not be migrated', () => {
    const tight = tightLegacyStorage(incompressible(2000));
    const store = strandedLegacyStore(tight);
    expect(tight.getItem('draftpane:draft:old')).not.toBeNull();
    const edited = incompressible(2010);
    store.write('old', edited);
    expect(tight.getItem('draftpane:draft:old')).toBeNull();
    expect(new DraftStore(tight).read('old')).toBe(edited);
  });

  it('restores the legacy body when even the replacing write does not fit', () => {
    const text = incompressible(2000);
    const tight = tightLegacyStorage(text);
    const store = strandedLegacyStore(tight);
    expect(() => store.write('old', incompressible(4000))).toThrow();
    expect(tight.getItem('draftpane:draft:old')).toBe(text);
    expect(store.read('old')).toBe(text);
  });

  it('restores a removed draft under its id, name, text and recency without activating it', () => {
    vi.useFakeTimers();
    try {
      const older = store.active;
      store.rename(older.id, 'older.md');
      store.write(older.id, 'older text');
      vi.setSystemTime(Date.now() + 1000);
      const newer = store.create('newer.md', 'newer text');
      vi.setSystemTime(Date.now() + 1000);
      store.write(newer.id, 'newer text');
      const removed = { ...older };
      store.remove(older.id);
      store.restore(removed, 'older text');
      const reloaded = new DraftStore(storage);
      expect(reloaded.get(older.id)).toEqual(removed);
      expect(reloaded.read(older.id)).toBe('older text');
      expect(reloaded.list().map((d) => d.id)).toEqual([newer.id, older.id]);
      expect(reloaded.active.id).toBe(newer.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores restoring a draft that still exists', () => {
    const draft = store.active;
    store.write(draft.id, 'current');
    store.restore({ ...draft }, 'stale');
    expect(store.read(draft.id)).toBe('current');
    expect(store.list()).toHaveLength(1);
  });

  it('marks drafts named by the user, but not untitled ones', () => {
    expect(store.active.userNamed).toBe(false);
    expect(store.create().userNamed).toBe(false);
    expect(store.create('import.md', 'text').userNamed).toBe(true);
    const renamed = store.create();
    store.rename(renamed.id, 'chosen.md');
    expect(new DraftStore(storage).get(renamed.id)?.userNamed).toBe(true);
  });

  it('treats indexes from before userNamed as named unless the name is untitled', () => {
    const legacy = freshStorage();
    legacy.setItem(
      'draftpane:drafts',
      JSON.stringify({
        activeId: 'a',
        drafts: [
          { id: 'a', name: 'untitled-3.md', updatedAt: 1 },
          { id: 'b', name: 'chapter.md', updatedAt: 2 },
          { id: 'c', name: 'untitled.md', updatedAt: 3, userNamed: true },
        ],
      }),
    );
    const migrated = new DraftStore(legacy);
    expect(migrated.get('a')?.userNamed).toBe(false);
    expect(migrated.get('b')?.userNamed).toBe(true);
    expect(migrated.get('c')?.userNamed).toBe(true);
  });

  it('names an untitled draft after its heading, uniquely, but never a user-named one', () => {
    store.create('my-notes.md');
    const draft = store.create();
    expect(store.autoName(draft.id, '# My Notes\n\nbody')).toBe(true);
    expect(store.get(draft.id)?.name).toBe('my-notes-2.md');
    expect(store.autoName(draft.id, '# My Notes\n\nmore')).toBe(false);
    expect(store.autoName(draft.id, 'no heading')).toBe(false);
    expect(store.get(draft.id)?.name).toBe('my-notes-2.md');
    store.rename(draft.id, 'kept.md');
    expect(store.autoName(draft.id, '# Something Else')).toBe(false);
    expect(store.get(draft.id)?.name).toBe('kept.md');
  });
});

describe('nextUntitledName', () => {
  it('returns the default name when it is free', () => {
    expect(nextUntitledName(['other.md'])).toBe(DEFAULT_DRAFT_NAME);
  });

  it('increments when untitled names are taken', () => {
    expect(nextUntitledName([DEFAULT_DRAFT_NAME, 'untitled-2.md'])).toBe('untitled-3.md');
  });
});

describe('draft naming helpers', () => {
  it('recognises the untitled names newDraft hands out', () => {
    expect(isUntitledName('untitled.md')).toBe(true);
    expect(isUntitledName('untitled-12.md')).toBe(true);
    expect(isUntitledName('untitled notes.md')).toBe(false);
    expect(isUntitledName('Untitled.md')).toBe(false);
  });

  it('numbers a taken name before its extension', () => {
    expect(uniqueName('notes.md', [])).toBe('notes.md');
    expect(uniqueName('notes.md', ['notes.md', 'notes-2.md'])).toBe('notes-3.md');
    expect(uniqueName('README', ['README'])).toBe('README-2');
    expect(uniqueName('.env', ['.env'])).toBe('.env-2');
  });

  it('slugifies the opening heading', () => {
    expect(headingName('# My Notes!')).toBe('my-notes.md');
    expect(headingName('\n\n## Café & Crème ##\ntext')).toBe('café-crème.md');
    expect(headingName('   # Indented')).toBe('indented.md');
    expect(headingName('# 2026: Plans')).toBe('2026-plans.md');
  });

  it('finds no name without an opening heading', () => {
    expect(headingName('')).toBeNull();
    expect(headingName('Intro\n# Later heading')).toBeNull();
    expect(headingName('#hashtag')).toBeNull();
    expect(headingName('    # code block')).toBeNull();
    expect(headingName('# !!!')).toBeNull();
  });

  it('keeps long heading names short', () => {
    const name = headingName(`# ${'word '.repeat(40)}`);
    expect(name).not.toBeNull();
    expect(name!.length).toBeLessThanOrEqual(63);
    expect(name).toMatch(/^word(-word)*\.md$/);
  });
});

describe('settings', () => {
  it('round-trips through storage', () => {
    const storage = freshStorage();
    saveSettings(storage, { theme: 'dark', defaultMode: 'read', defaultView: 'raw', reopenLastFile: false, smartLists: false, textSize: 'large', textWidth: 'wide', remoteImages: false, focusMode: true, outline: true });
    expect(loadSettings(storage)).toEqual({
      theme: 'dark',
      defaultMode: 'read',
      defaultView: 'raw',
      reopenLastFile: false,
      smartLists: false,
      textSize: 'large',
      textWidth: 'wide',
      remoteImages: false,
      focusMode: true,
      outline: true,
    });
  });

  it('defaults reopenLastFile to true', () => {
    const storage = freshStorage();
    expect(loadSettings(storage).reopenLastFile).toBe(true);
    storage.setItem('draftpane:settings', JSON.stringify({ reopenLastFile: 'yes' }));
    expect(loadSettings(storage).reopenLastFile).toBe(true);
  });

  it('defaults smartLists to on, for older settings too', () => {
    const storage = freshStorage();
    expect(loadSettings(storage).smartLists).toBe(true);
    storage.setItem('draftpane:settings', JSON.stringify({ theme: 'dark', smartLists: 0 }));
    expect(loadSettings(storage).smartLists).toBe(true);
    storage.setItem('draftpane:settings', JSON.stringify({ smartLists: false }));
    expect(loadSettings(storage).smartLists).toBe(false);
  });

  it('falls back to defaults on invalid values, keeping valid ones', () => {
    const storage = freshStorage();
    storage.setItem(
      'draftpane:settings',
      JSON.stringify({ theme: 'blue', defaultMode: 'split', defaultView: 'raw', textSize: 'huge', textWidth: 3, remoteImages: 'no' }),
    );
    expect(loadSettings(storage)).toEqual({
      theme: 'system',
      defaultMode: 'auto',
      defaultView: 'raw',
      reopenLastFile: true,
      smartLists: true,
      textSize: 'normal',
      textWidth: 'normal',
      remoteImages: true,
      focusMode: false,
      outline: false,
    });
  });

  it('migrates legacy view key without migrating legacy mode key', () => {
    const storage = freshStorage();
    storage.setItem('draftpane:settings', JSON.stringify({ theme: 'light', mode: 'write', view: 'raw' }));
    expect(loadSettings(storage)).toEqual({
      theme: 'light',
      defaultMode: 'auto',
      defaultView: 'raw',
      reopenLastFile: true,
      smartLists: true,
      textSize: 'normal',
      textWidth: 'normal',
      remoteImages: true,
      focusMode: false,
      outline: false,
    });
  });
});

describe('resolveModeForContent', () => {
  it('returns write for empty or whitespace-only content when preference is auto', () => {
    expect(resolveModeForContent('', 'auto')).toBe('write');
    expect(resolveModeForContent('   \n\t  ', 'auto')).toBe('write');
  });

  it('returns read for non-empty content when preference is auto', () => {
    expect(resolveModeForContent('# Hello', 'auto')).toBe('read');
  });

  it('respects explicit read or write overrides regardless of content', () => {
    expect(resolveModeForContent('', 'read')).toBe('read');
    expect(resolveModeForContent('# Hello', 'write')).toBe('write');
  });
});

describe('appInstallState', () => {
  it('returns null when absent or invalid', () => {
    const storage = freshStorage();
    expect(loadAppInstallState(storage)).toBeNull();
    storage.setItem('draftpane:app_install', 'unknown');
    expect(loadAppInstallState(storage)).toBeNull();
  });

  it('round-trips installed and denied_by_user', () => {
    const storage = freshStorage();
    saveAppInstallState(storage, 'installed');
    expect(loadAppInstallState(storage)).toBe('installed');
    saveAppInstallState(storage, 'denied_by_user');
    expect(loadAppInstallState(storage)).toBe('denied_by_user');
  });
});

describe('reopen prompt dismissal', () => {
  it('round-trips the dismissed flag', () => {
    const storage = freshStorage();
    expect(loadReopenDismissed(storage)).toBe(false);
    saveReopenDismissed(storage, true);
    expect(loadReopenDismissed(storage)).toBe(true);
    saveReopenDismissed(storage, false);
    expect(loadReopenDismissed(storage)).toBe(false);
  });
});

describe('clearBrowserData / storageBytes', () => {
  it('removes only draftpane keys', () => {
    const storage = freshStorage();
    const store = new DraftStore(storage);
    store.write(store.active.id, 'content');
    storage.setItem('other-app:data', 'keep');
    saveAppInstallState(storage, 'installed');
    saveReopenDismissed(storage, true);
    clearBrowserData(storage);
    expect(storage.getItem('other-app:data')).toBe('keep');
    expect(storage.getItem('draftpane:drafts')).toBeNull();
    expect(storage.getItem('draftpane:app_install')).toBeNull();
    expect(storage.getItem('draftpane:reopen_dismissed')).toBeNull();
    expect(storageBytes(storage)).toBe(0);
  });

  it('counts UTF-16 bytes of draftpane keys and values', () => {
    const storage = freshStorage();
    new DraftStore(storage);
    expect(storageBytes(storage)).toBeGreaterThan(0);
  });
});

describe('importMoved', () => {
  const moved = (id: string, text: string, over: Partial<MovedDraft> = {}): MovedDraft => ({
    id,
    name: `${id}.md`,
    updatedAt: 1000,
    userNamed: true,
    text,
    ...over,
  });

  it('adds drafts with their names and dates, leaving the active draft alone', () => {
    const storage = freshStorage();
    const store = new DraftStore(storage);
    const active = store.active.id;
    const result = store.importMoved([moved('a', 'one'), moved('b', 'two \ud800', { userNamed: false, updatedAt: 7 })]);
    expect(result).toEqual({ added: 2, ids: new Map([['a', 'a'], ['b', 'b']]) });
    const reloaded = new DraftStore(storage);
    expect(reloaded.active.id).toBe(active);
    expect(reloaded.read('a')).toBe('one');
    expect(reloaded.read('b')).toBe('two \ud800');
    expect(reloaded.get('b')).toMatchObject({ name: 'b.md', updatedAt: 7, userNamed: false });
  });

  it('adds nothing the second time, even after the moved draft was edited here', () => {
    const storage = freshStorage();
    const store = new DraftStore(storage);
    store.importMoved([moved('a', 'one')]);
    store.write('a', 'edited here');
    const again = new DraftStore(storage).importMoved([moved('a', 'one')]);
    expect(again.added).toBe(0);
    expect(again.ids.get('a')).toBe('a');
    expect(new DraftStore(storage).read('a')).toBe('edited here');
  });

  it('adds a newer version from the old address beside the one here, once', () => {
    const store = new DraftStore(freshStorage());
    store.importMoved([moved('a', 'one')]);
    const newer = moved('a', 'two', { updatedAt: 2000 });
    const id = store.importMoved([newer]).ids.get('a')!;
    expect(id).not.toBe('a');
    expect(store.read('a')).toBe('one');
    expect(store.read(id)).toBe('two');
    expect(store.get(id)?.name).toBe('a-2.md');
    expect(store.importMoved([newer]).added).toBe(0);
  });

  it('tells versions apart by their text, not their edit time', () => {
    const store = new DraftStore(freshStorage());
    store.importMoved([moved('a', 'one')]);
    expect(store.importMoved([moved('a', 'one', { updatedAt: 9000 })]).added).toBe(0);
    expect(store.importMoved([moved('a', 'edited in another tab')]).added).toBe(1);
  });

  it('saves settings with the drafts, or neither', () => {
    const dark = parseSettings({ theme: 'dark' });
    const roomy = freshStorage();
    new DraftStore(roomy).importMoved([], dark);
    expect(loadSettings(roomy)).toEqual(dark);

    const tight = limitedStorage(1500);
    const store = new DraftStore(tight);
    saveSettings(tight, parseSettings({}));
    expect(() => store.importMoved([moved('b', incompressible(3000))], dark)).toThrow('full');
    expect(loadSettings(tight).theme).toBe('system');

    const full = limitedStorage(250);
    const packed = new DraftStore(full);
    expect(() => packed.importMoved([], dark)).toThrow('full');
    expect(full.getItem('draftpane:settings')).toBeNull();
  });

  it('brings back a moved draft that was deleted here', () => {
    const store = new DraftStore(freshStorage());
    store.importMoved([moved('a', 'one')]);
    store.remove('a');
    expect(store.importMoved([moved('a', 'one')]).added).toBe(1);
    expect(store.read('a')).toBe('one');
  });

  it('keeps a name clear of drafts here, but not of the blank first draft', () => {
    const store = new DraftStore(freshStorage());
    store.create('notes.md', 'mine');
    const { ids } = store.importMoved([moved('a', 'x', { name: DEFAULT_DRAFT_NAME }), moved('b', 'y', { name: 'notes.md' })]);
    expect(store.get(ids.get('a')!)?.name).toBe(DEFAULT_DRAFT_NAME);
    expect(store.get(ids.get('b')!)?.name).toBe('notes-2.md');
  });

  it('saves nothing at all when the drafts do not fit', () => {
    const storage = limitedStorage(1500);
    const store = new DraftStore(storage);
    const keys = (): string[] => Array.from({ length: storage.length }, (_, i) => `${storage.key(i)}=${storage.getItem(storage.key(i)!)}`).sort();
    const before = keys();
    expect(() => store.importMoved([moved('a', 'small'), moved('b', incompressible(3000))])).toThrow('full');
    expect(keys()).toEqual(before);
    expect(store.list()).toHaveLength(1);
  });
});

describe('adopt', () => {
  it('keeps drafts another tab saved, except ones deleted here', () => {
    const storage = freshStorage();
    const here = new DraftStore(storage);
    const doomed = here.create('doomed.md', 'x');
    const there = new DraftStore(storage);
    const added = there.create('added.md', 'y');
    here.remove(doomed.id);
    there.rename(added.id, 'added.md');
    here.adopt();
    expect(here.has(added.id)).toBe(true);
    expect(here.has(doomed.id)).toBe(false);
  });

  it('takes newer names and edit times, never older ones', () => {
    const storage = freshStorage();
    const here = new DraftStore(storage);
    const id = here.create('a.md', 'x').id;
    vi.useFakeTimers({ now: Date.now() + 1000 });
    const there = new DraftStore(storage);
    there.write(id, 'newer');
    there.rename(id, 'renamed.md');
    const { updatedAt } = there.get(id)!;
    here.adopt();
    expect(here.get(id)).toMatchObject({ name: 'renamed.md', updatedAt });
    vi.advanceTimersByTime(1000);
    here.write(id, 'newest');
    there.rename(id, 'stale.md');
    here.adopt();
    expect(here.get(id)!.updatedAt).toBeGreaterThan(updatedAt);
    vi.useRealTimers();
  });
});

describe('addCopy', () => {
  it('saves a version under a free name without opening it', () => {
    const storage = freshStorage();
    const store = new DraftStore(storage);
    const active = store.active.id;
    store.addCopy('a.md', 'one');
    const copy = store.addCopy('a.md', 'two');
    expect(copy.name).toBe('a-2.md');
    expect(new DraftStore(storage).read(copy.id)).toBe('two');
    expect(store.active.id).toBe(active);
  });
});

describe('readStrict', () => {
  it('tells damaged and missing drafts apart', () => {
    const storage = freshStorage();
    const store = new DraftStore(storage);
    storage.setItem('draftpane:body:bad', '?junk');
    expect(store.readStrict('bad')).toBeNull();
    expect(store.readStrict('gone')).toBeUndefined();
    expect(store.readStrict(store.active.id)).toBe('');
  });
});

describe('moving settings and state', () => {
  it('recognises untouched settings and validates untrusted ones', () => {
    expect(isDefaultSettings(loadSettings(freshStorage()))).toBe(true);
    const parsed = parseSettings({ theme: 'dark', textSize: 'giant', remoteImages: false });
    expect(parsed).toMatchObject({ theme: 'dark', textSize: 'normal', remoteImages: false });
    expect(isDefaultSettings(parsed)).toBe(false);
    for (const junk of [null, undefined, 'x', 3]) expect(isDefaultSettings(parseSettings(junk))).toBe(true);
  });

  it('remembers the move and shrugs off junk', () => {
    const storage = freshStorage();
    saveMoveState(storage, { movedAt: 5, snoozedUntil: null });
    expect(loadMoveState(storage)).toEqual({ movedAt: 5, snoozedUntil: null });
    for (const junk of ['null', '{', '"x"', '{"movedAt":"5"}']) {
      storage.setItem('draftpane:move', junk);
      expect(loadMoveState(storage)).toEqual({ movedAt: null, snoozedUntil: null });
    }
  });
});
