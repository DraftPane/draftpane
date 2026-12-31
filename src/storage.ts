import { decodeDraft, encodeDraft } from './draft-codec';
import type { MoveState } from './move';

export interface DraftMeta {
  readonly id: string;
  name: string;
  updatedAt: number;
  /** The name was chosen by the user (renamed or imported); headings never replace it. */
  userNamed: boolean;
  /** Set on drafts moved from the old address: which draft this was there, and what it said then. */
  source?: DraftSource;
}

interface DraftSource {
  id: string;
  /** `textHash` of the text as it was moved. Edit times can't tell: two tabs may overwrite each other's. */
  hash: string;
}

/** A draft on its way from the old address (see `move.ts`). */
export interface MovedDraft {
  id: string;
  name: string;
  updatedAt: number;
  userNamed: boolean;
  text: string;
}

export interface MoveResult {
  /** Drafts added now; the others were already here. */
  added: number;
  /** Where each moved draft lives here, by its id at the old address. */
  ids: Map<string, string>;
}

interface DraftIndex {
  activeId: string;
  drafts: DraftMeta[];
}

export type ThemePreference = 'system' | 'light' | 'dark';
export type Mode = 'read' | 'write';
export type DefaultModePreference = 'auto' | Mode;
export type View = 'formatted' | 'raw';
export type TextSize = 'small' | 'normal' | 'large';
export type TextWidth = 'narrow' | 'normal' | 'wide';
export type AppInstallState = 'installed' | 'denied_by_user';

export interface Settings {
  theme: ThemePreference;
  defaultMode: DefaultModePreference;
  defaultView: View;
  /** Reopen the last disk file on launch, prompting when permission lapsed. */
  reopenLastFile: boolean;
  /** Enter continues lists, Tab nests list items, a URL pasted over text makes a link. */
  smartLists: boolean;
  textSize: TextSize;
  textWidth: TextWidth;
  /** Images from other sites load with the document; off, each waits for a click. */
  remoteImages: boolean;
  /** Write mode dims everything but the paragraph being written. */
  focusMode: boolean;
  /** The outline panel is open (on screens wide enough to dock it). */
  outline: boolean;
}

/** Every DraftPane key starts with this; `index.html` reads the settings key before first paint. */
export const STORAGE_PREFIX = 'draftpane:';
const INDEX_KEY = `${STORAGE_PREFIX}drafts`;
const SETTINGS_KEY = `${STORAGE_PREFIX}settings`;
const APP_INSTALL_KEY = `${STORAGE_PREFIX}app_install`;
const REOPEN_DISMISSED_KEY = `${STORAGE_PREFIX}reopen_dismissed`;
const OFFLINE_READY_KEY = `${STORAGE_PREFIX}offline_ready`;
const PERSIST_ASKED_KEY = `${STORAGE_PREFIX}persist_asked`;
const MOVE_KEY = `${STORAGE_PREFIX}move`;
/** Encoded draft body (see `draft-codec.ts`). */
const contentKey = (id: string) => `${STORAGE_PREFIX}body:${id}`;
/** Plain-text draft body written before v0.4.3; migrated to `contentKey` on load. */
const legacyContentKey = (id: string) => `${STORAGE_PREFIX}draft:${id}`;

export const DEFAULT_DRAFT_NAME = 'untitled.md';

/** Tells versions of a draft apart: its length and a 53-bit hash (cyrb53). Not for anything adversarial. */
export function textHash(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    a = Math.imul(a ^ unit, 2654435761);
    b = Math.imul(b ^ unit, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${text.length}:${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

/** Names `newDraft` gives out: `untitled.md`, `untitled-2.md`, … */
export function isUntitledName(name: string): boolean {
  return /^untitled(-\d+)?\.md$/.test(name);
}

/** `name`, or the first free `stem-N.ext` (N ≥ 2) when `name` is taken. */
export function uniqueName(name: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  if (!names.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; ; n++) {
    const candidate = `${stem}-${n}${extension}`;
    if (!names.has(candidate)) return candidate;
  }
}

export function nextUntitledName(taken: Iterable<string>): string {
  return uniqueName(DEFAULT_DRAFT_NAME, taken);
}

const MAX_HEADING_NAME = 60;

/**
 * A draft name from the document's opening `# Heading` (any level), slugified: `# My Notes!`
 * → `my-notes.md`. Null when the first non-blank line is not a heading or has no letters or digits.
 */
export function headingName(text: string): string | null {
  const heading = /^(?:[ \t]*\r?\n)*[ \t]{0,3}#{1,6}[ \t]+([^\r\n]*)/.exec(text)?.[1];
  if (heading === undefined) return null;
  const slug = heading
    .replace(/[ \t]+#+[ \t]*$/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_HEADING_NAME)
    .replace(/-+$/, '');
  return slug === '' ? null : `${slug}.md`;
}

/**
 * Browser drafts in localStorage: one small index plus one key per draft body, so
 * autosave rewrites only the draft being edited. Bodies are stored compressed via
 * `encodeDraft`. Invariant: at least one draft exists and `activeId` points at one of them.
 */
export class DraftStore {
  private index: DraftIndex;

  constructor(private readonly storage: Storage) {
    this.index = this.readIndex() ?? { activeId: '', drafts: [] };
    this.migrateLegacyBodies();
    if (!this.find(this.index.activeId)) {
      const latest = this.list()[0];
      if (latest) {
        this.index.activeId = latest.id;
        this.persist();
      } else {
        this.create();
      }
    }
  }

  /** Most recently edited first. */
  list(): DraftMeta[] {
    return [...this.index.drafts].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get active(): DraftMeta {
    return this.require(this.index.activeId);
  }

  has(id: string): boolean {
    return this.find(id) !== undefined;
  }

  read(id: string): string {
    const stored = this.storage.getItem(contentKey(id));
    if (stored === null) return this.storage.getItem(legacyContentKey(id)) ?? '';
    try {
      return decodeDraft(stored);
    } catch {
      // Unreadable bodies read as empty, like missing ones.
      return '';
    }
  }

  /** Throws if the browser quota is exceeded. */
  write(id: string, text: string): void {
    const draft = this.require(id);
    this.putBody(id, encodeDraft(text));
    draft.updatedAt = Date.now();
    this.persist();
  }

  get(id: string): DraftMeta | undefined {
    return this.find(id);
  }

  /**
   * Creates a draft and makes it active. A given `name` counts as chosen by the user; without
   * one the draft gets the next free untitled name. Throws if the browser quota is exceeded.
   */
  create(name?: string, text = ''): DraftMeta {
    const draft: DraftMeta = {
      id: crypto.randomUUID(),
      name: name ?? nextUntitledName(this.index.drafts.map((d) => d.name)),
      updatedAt: Date.now(),
      userNamed: name !== undefined,
    };
    this.storage.setItem(contentKey(draft.id), encodeDraft(text));
    this.index.drafts.push(draft);
    this.index.activeId = draft.id;
    this.persist();
    return draft;
  }

  /**
   * Puts a removed draft back under its old id, name and recency (undo for `remove`). Does not
   * change the active draft. Throws if the browser quota is exceeded.
   */
  restore(meta: DraftMeta, text: string): void {
    if (this.find(meta.id)) return;
    this.putBody(meta.id, encodeDraft(text));
    this.index.drafts.push({ ...meta });
    this.persist();
  }

  activate(id: string): void {
    this.require(id);
    this.index.activeId = id;
    this.persist();
  }

  rename(id: string, name: string): void {
    const draft = this.require(id);
    draft.name = name;
    draft.userNamed = true;
    this.persist();
  }

  /**
   * Names a draft the user never named after its opening heading (`headingName`), kept unique
   * among the other drafts. Returns whether the name changed.
   */
  autoName(id: string, text: string): boolean {
    const draft = this.require(id);
    if (draft.userNamed) return false;
    const base = headingName(text);
    if (base === null) return false;
    const name = uniqueName(base, this.index.drafts.filter((d) => d.id !== id).map((d) => d.name));
    if (name === draft.name) return false;
    draft.name = name;
    this.persist();
    return true;
  }

  /** Removes a draft; if it was active, the most recent remaining (or a fresh) draft becomes active. */
  remove(id: string): DraftMeta {
    this.storage.removeItem(contentKey(id));
    this.storage.removeItem(legacyContentKey(id));
    this.index.drafts = this.index.drafts.filter((d) => d.id !== id);
    if (this.index.activeId === id) {
      const next = this.list()[0];
      if (!next) return this.create();
      this.index.activeId = next.id;
    }
    this.persist();
    return this.active;
  }

  /**
   * Picks up what another tab saved after this one read the index (new drafts, and newer names and
   * edit times), so this tab's next save keeps it. Entries without a body are skipped: those were
   * deleted here while the other tab still listed them.
   */
  adopt(): void {
    for (const draft of this.readIndex()?.drafts ?? []) {
      const mine = this.find(draft.id);
      if (mine) {
        if (draft.updatedAt > mine.updatedAt) Object.assign(mine, draft);
      } else if (this.hasBody(draft.id)) {
        this.index.drafts.push(draft);
      }
    }
  }

  /** A draft's text, telling apart what `read` returns as empty: null when its body is damaged, undefined when it has none (deleted in another tab). */
  readStrict(id: string): string | null | undefined {
    const stored = this.storage.getItem(contentKey(id));
    if (stored === null) return this.storage.getItem(legacyContentKey(id)) ?? undefined;
    try {
      return decodeDraft(stored);
    } catch {
      return null;
    }
  }

  /**
   * Saves drafts moved from the old address, and `settings` if given, all or nothing; throws when
   * they do not fit. Existing drafts are never changed: one already moved with the same text is
   * skipped, and one edited at the old address since then is added as another draft. The active
   * draft stays active.
   */
  importMoved(moved: readonly MovedDraft[], settings: Settings | null = null): MoveResult {
    this.adopt();
    const before = [...this.index.drafts];
    const taken = before.filter((d) => d.userNamed || this.read(d.id).trim() !== '').map((d) => d.name);
    const ids = new Map<string, string>();
    const written: string[] = [];
    const settingsBefore = this.storage.getItem(SETTINGS_KEY);
    try {
      if (settings) {
        const value = JSON.stringify(settings);
        this.storage.setItem(SETTINGS_KEY, value);
        if (this.storage.getItem(SETTINGS_KEY) !== value) throw new Error('The browser did not save the settings');
      }
      for (const { id, name, updatedAt, userNamed, text } of moved) {
        const hash = textHash(text);
        const present = this.index.drafts.find(
          (d) => (d.source?.id === id && d.source.hash === hash) || (d.id === id && this.read(id) === text),
        );
        if (present) {
          ids.set(id, present.id);
          continue;
        }
        // An unlisted body under this id is not ours to replace either.
        const newId = this.find(id) || this.hasBody(id) ? crypto.randomUUID() : id;
        written.push(newId);
        this.storage.setItem(contentKey(newId), encodeDraft(text));
        if (this.readStrict(newId) !== text) throw new Error('The browser did not save a draft correctly');
        this.index.drafts.push({ id: newId, name: uniqueName(name, taken), updatedAt, userNamed, source: { id, hash } });
        ids.set(id, newId);
      }
      if (written.length > 0) this.persist();
    } catch (error) {
      for (const id of written) this.storage.removeItem(contentKey(id));
      this.index.drafts = before;
      // Fits again: it was there before, and everything added since is gone.
      if (settingsBefore === null) this.storage.removeItem(SETTINGS_KEY);
      else this.storage.setItem(SETTINGS_KEY, settingsBefore);
      throw error;
    }
    return { added: written.length, ids };
  }

  /** Saves another version of a draft under a name of its own, without opening it. Throws if it does not fit. */
  addCopy(name: string, text: string): DraftMeta {
    const copy: DraftMeta = {
      id: crypto.randomUUID(),
      name: uniqueName(name, this.index.drafts.map((d) => d.name)),
      updatedAt: Date.now(),
      userNamed: true,
    };
    this.restore(copy, text);
    return copy;
  }

  private hasBody(id: string): boolean {
    return this.storage.getItem(contentKey(id)) !== null || this.storage.getItem(legacyContentKey(id)) !== null;
  }

  private find(id: string): DraftMeta | undefined {
    return this.index.drafts.find((d) => d.id === id);
  }

  private require(id: string): DraftMeta {
    const draft = this.find(id);
    if (!draft) throw new Error(`Unknown draft ${id}`);
    return draft;
  }

  private persist(): void {
    this.storage.setItem(INDEX_KEY, JSON.stringify(this.index));
  }

  /** Re-encodes plain-text bodies from older versions; a body that does not fit stays readable as-is. */
  private migrateLegacyBodies(): void {
    for (const { id } of this.index.drafts) {
      const legacy = this.storage.getItem(legacyContentKey(id));
      if (legacy === null) continue;
      try {
        this.putBody(id, encodeDraft(legacy));
      } catch {
        // Quota exceeded: `read` falls back to the legacy key until the next successful write.
      }
    }
  }

  /**
   * Stores an encoded body, replacing any legacy plain-text body. The legacy key is removed
   * first so its space counts toward the new body near the quota; if the write still fails,
   * the legacy body (which fits in the space it just freed) is put back and the error rethrown.
   */
  private putBody(id: string, encoded: string): void {
    const legacy = this.storage.getItem(legacyContentKey(id));
    if (legacy !== null) this.storage.removeItem(legacyContentKey(id));
    try {
      this.storage.setItem(contentKey(id), encoded);
    } catch (error) {
      if (legacy !== null) this.storage.setItem(legacyContentKey(id), legacy);
      throw error;
    }
  }

  private readIndex(): DraftIndex | null {
    const raw = this.storage.getItem(INDEX_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<DraftIndex>;
      if (!Array.isArray(parsed.drafts)) return null;
      const drafts = parsed.drafts
        .filter((d): d is DraftMeta => typeof d?.id === 'string' && typeof d.name === 'string')
        // Indexes from before `userNamed` existed: only the default untitled names were never chosen.
        .map((d) => ({
          id: d.id,
          name: d.name,
          updatedAt: Number(d.updatedAt) || 0,
          userNamed: typeof d.userNamed === 'boolean' ? d.userNamed : !isUntitledName(d.name),
          ...(typeof d.source?.id === 'string' && typeof d.source.hash === 'string'
            ? { source: { id: d.source.id, hash: d.source.hash } }
            : {}),
        }));
      return { activeId: typeof parsed.activeId === 'string' ? parsed.activeId : '', drafts };
    } catch {
      return null;
    }
  }
}

const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  defaultMode: 'auto',
  defaultView: 'formatted',
  reopenLastFile: true,
  smartLists: true,
  textSize: 'normal',
  textWidth: 'normal',
  remoteImages: true,
  focusMode: false,
  outline: false,
};

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

export function loadSettings(storage: Storage): Settings {
  try {
    return parseSettings(JSON.parse(storage.getItem(SETTINGS_KEY) ?? '{}'));
  } catch {
    // Corrupt settings fall back to defaults.
    return parseSettings({});
  }
}

/** Whether every setting is still what a new visitor starts with. */
export function isDefaultSettings(settings: Settings): boolean {
  return (Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]).every((key) => settings[key] === DEFAULT_SETTINGS[key]);
}

/** Settings from an untrusted value; anything missing or invalid takes its default. */
export function parseSettings(value: unknown): Settings {
  const stored = (typeof value === 'object' && value !== null ? value : {}) as Partial<Settings>;
  const flag = (key: 'reopenLastFile' | 'smartLists' | 'remoteImages' | 'focusMode' | 'outline'): boolean => {
    const value: unknown = stored[key];
    return typeof value === 'boolean' ? value : DEFAULT_SETTINGS[key];
  };
  return {
    theme: oneOf(stored.theme, ['system', 'light', 'dark'], DEFAULT_SETTINGS.theme),
    defaultMode: oneOf(stored.defaultMode, ['auto', 'read', 'write'], DEFAULT_SETTINGS.defaultMode),
    defaultView: oneOf(
      stored.defaultView ?? (stored as Record<string, unknown>).view,
      ['formatted', 'raw'],
      DEFAULT_SETTINGS.defaultView,
    ),
    reopenLastFile: flag('reopenLastFile'),
    smartLists: flag('smartLists'),
    textSize: oneOf(stored.textSize, ['small', 'normal', 'large'], DEFAULT_SETTINGS.textSize),
    textWidth: oneOf(stored.textWidth, ['narrow', 'normal', 'wide'], DEFAULT_SETTINGS.textWidth),
    remoteImages: flag('remoteImages'),
    focusMode: flag('focusMode'),
    outline: flag('outline'),
  };
}

export function saveSettings(storage: Storage, settings: Settings): void {
  try {
    storage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Settings are a convenience; a full quota must not break the editor.
  }
}

export function resolveModeForContent(text: string, preference: DefaultModePreference): Mode {
  if (preference === 'auto') {
    return text.trim() === '' ? 'write' : 'read';
  }
  return preference;
}

export function loadAppInstallState(storage: Storage): AppInstallState | null {
  const value = storage.getItem(APP_INSTALL_KEY);
  return value === 'installed' || value === 'denied_by_user' ? value : null;
}

export function saveAppInstallState(storage: Storage, state: AppInstallState): void {
  try {
    storage.setItem(APP_INSTALL_KEY, state);
  } catch {
    // App install state is a convenience; a full quota must not break the editor.
  }
}

/** Whether the one-time "Ready to work offline" notice was already shown. */
export function loadOfflineReadyShown(storage: Storage): boolean {
  return storage.getItem(OFFLINE_READY_KEY) === '1';
}

export function saveOfflineReadyShown(storage: Storage): void {
  try {
    storage.setItem(OFFLINE_READY_KEY, '1');
  } catch {
    // The notice is a convenience; a full quota must not break the editor.
  }
}

/** Whether this browser held DraftPane data before; read it before creating a `DraftStore`. */
export function hasVisited(storage: Storage): boolean {
  return storage.getItem(INDEX_KEY) !== null;
}

/** When the browser was last asked to protect the drafts from being cleared, or null. */
export function loadPersistAsked(storage: Storage): number | null {
  const asked = Number(storage.getItem(PERSIST_ASKED_KEY));
  return asked > 0 ? asked : null;
}

export function savePersistAsked(storage: Storage, when: number): void {
  try {
    storage.setItem(PERSIST_ASKED_KEY, String(when));
  } catch {
    // Remembering is a convenience; a full quota must not break the editor.
  }
}

/** Whether the user dismissed the launch prompt for the remembered disk file. */
export function loadReopenDismissed(storage: Storage): boolean {
  return storage.getItem(REOPEN_DISMISSED_KEY) === '1';
}

export function saveReopenDismissed(storage: Storage, dismissed: boolean): void {
  try {
    if (dismissed) storage.setItem(REOPEN_DISMISSED_KEY, '1');
    else storage.removeItem(REOPEN_DISMISSED_KEY);
  } catch {
    // Prompt dismissals are a convenience; a full quota must not break the editor.
  }
}

/** What the old address remembers about moving to the new one. */
export function loadMoveState(storage: Storage): MoveState {
  let stored: { movedAt?: unknown; snoozedUntil?: unknown } = {};
  try {
    stored = (JSON.parse(storage.getItem(MOVE_KEY) ?? '{}') ?? {}) as typeof stored;
  } catch {
    // Unreadable: ask again.
  }
  const time = (value: unknown): number | null => (typeof value === 'number' && value > 0 ? value : null);
  return { movedAt: time(stored.movedAt), snoozedUntil: time(stored.snoozedUntil) };
}

export function saveMoveState(storage: Storage, state: MoveState): void {
  try {
    storage.setItem(MOVE_KEY, JSON.stringify(state));
  } catch {
    // Remembering is a convenience; moving twice adds nothing twice.
  }
}

/** Whether a `storage` event is about the draft list. */
export function isIndexKey(key: string | null): boolean {
  return key === INDEX_KEY;
}

/** Whether a `storage` event is about the text of draft `id`. */
export function isBodyKey(key: string | null, id: string): boolean {
  return key === contentKey(id);
}

export function isMoveKey(key: string | null): boolean {
  return key === MOVE_KEY;
}

function ownKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(STORAGE_PREFIX)) keys.push(key);
  }
  return keys;
}

/** Removes every DraftPane key; other keys on the origin are left alone. */
export function clearBrowserData(storage: Storage): void {
  for (const key of ownKeys(storage)) storage.removeItem(key);
}

/** Approximate bytes used by DraftPane (localStorage stores UTF-16). */
export function storageBytes(storage: Storage): number {
  return ownKeys(storage).reduce((total, key) => total + (key.length + (storage.getItem(key)?.length ?? 0)) * 2, 0);
}
