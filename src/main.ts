import 'katex/dist/katex.min.css';
import './styles.css';

import { MarkdownEditor } from './editor';
import { anchorTarget, documentHeadings, renderMarkdown, renderMarkdownNow, taskTick, type Heading } from './render';
import { previewSelectionLine, previewTopLine, previewVisibleLines, scrollPreviewTo, scrollPreviewToLine } from './scroll-sync';
import { countWords, readingLabel, wordsLabel } from './stats';
import { debounce } from './debounce';
import {
  DEFAULT_DRAFT_NAME,
  DraftStore,
  clearBrowserData,
  hasVisited,
  isBodyKey,
  isDefaultSettings,
  isIndexKey,
  isMoveKey,
  loadMoveState,
  loadReopenDismissed,
  loadSettings,
  parseSettings,
  resolveModeForContent,
  saveMoveState,
  saveReopenDismissed,
  saveSettings,
  storageBytes,
  uniqueName,
  type DefaultModePreference,
  type DraftMeta,
  type Mode,
  type MovedDraft,
  type Settings,
  type TextSize,
  type TextWidth,
  type ThemePreference,
  type View,
} from './storage';
import {
  MAX_FOLDER_FILES,
  chooseFileFallback,
  createUntitledFile,
  downloadBlob,
  downloadText,
  ensureWritePermission,
  filenameProblem,
  forgetFile,
  forgetFolder,
  isDirectoryHandle,
  isFileHandle,
  isMarkdownName,
  keepExtension,
  listMarkdownFiles,
  pickFileToOpen,
  pickFolder,
  pickSaveTarget,
  recallFile,
  recallFolder,
  rememberFile,
  rememberFolder,
  setupLaunchQueue,
  supportsFileAccess,
  supportsFolderAccess,
  writeText,
  type FolderEntry,
  type RememberedFile,
} from './files';
import { ancestorFolders, filterFolder, folderRows, matchesQuery, type FolderRow } from './folder-tree';
import { createInstallController } from './pwa';
import { createToolbar } from './toolbar';
import { FORMAT_COMMANDS, shortcutLabel } from './format';
import { findShortcut } from './find-panel';
import { PreviewFind, previewPlaceholder, skipInFind } from './preview-find';
import { decoratePreview, markScrollableTables } from './preview-decor';
import { LOCAL_SRC_ATTR, LocalImages, type ImageBase } from './images';
import { Outline } from './outline';
import { zipDrafts } from './export';
import { protectStorage, storageProtected } from './protect';
import { LoadingIndicator } from './loading';
import { MoveSender, NEW_ORIGIN, OLD_ORIGIN, closingNotice, moveOffer, receiveMove, snoozeEnd, type MoveFailure, type MoveOffer, type MovePayload } from './move';
import { IS_MAC, byId, chooseDialog, announce, confirmDialog, dismissLatestToast, focusQuietly, formatBytes, notify, radioGroup, timeAgo } from './ui';

interface DraftDoc {
  kind: 'draft';
  id: string;
}
interface FileDoc {
  kind: 'file';
  handle: FileSystemFileHandle;
  /** DraftPane name; the on-disk name stays whatever `handle.name` is. */
  name: string;
  lastModified: number;
  /** On-disk content at the last write or read; drives the dirty check. */
  savedText: string;
}
type Doc = DraftDoc | FileDoc;
type SaveState = 'saved' | 'dirty' | 'saving' | 'error';
interface OpenFolder {
  handle: FileSystemDirectoryHandle;
  /** Null until the first listing finishes. */
  files: FolderEntry[] | null;
  truncated: boolean;
  /** Path of the open disk file within the folder, when it lies inside it. */
  currentPath: string | null;
  /** Paths of expanded subfolders; folders start collapsed except around the open file. */
  expanded: Set<string>;
  /** Access lapsed since the last session; listing waits for the user to allow it again. */
  needsPermission: boolean;
}

const DRAFT_AUTOSAVE_MS = 400;
const DISK_AUTOSAVE_MS = 1000;
const STATS_DEBOUNCE_MS = 150;
/** How long "Saved ✓" confirms an explicit save. */
const SAVED_FLASH_MS = 1500;
const OUTLINE_REFRESH_MS = 300;
/** After choosing a heading, how long scrolling to it may not mark another one. */
const OUTLINE_HOLD_MS = 250;
/** Width of the text column at the normal text size, in px, including its side insets. */
const COLUMN_WIDTHS: Record<TextWidth, number> = { narrow: 540, normal: 640, wide: 820 };
const TEXT_SCALES: Record<TextSize, number> = { small: 0.9, normal: 1, large: 1.2 };
const MAX_MATH_FIT_STEPS = 8;
/** Bisection steps when fitting a table's math: precision is the widest formula / 2^n. */
const TABLE_FIT_STEPS = 10;
/** Sub-pixel slack before a formula counts as overflowing its container. */
const MATH_FIT_TOLERANCE_PX = 0.5;
/** Scale slightly below the exact fit so rounding never clips the last glyph. */
const MATH_FIT_MARGIN = 0.995;

/** Read before the store creates its first draft. */
const returningVisitor = hasVisited(localStorage);
const store = new DraftStore(localStorage);
const settings: Settings = loadSettings(localStorage);
const editor = new MarkdownEditor(byId('editor'), onDocChange, byId('find-host'));
editor.setSmartLists(settings.smartLists);
editor.setFocusMode(settings.focusMode);
const toolbar = createToolbar(byId('format-toolbar'), () => editor.view);
editor.onUpdate = (update) => {
  if (update.docChanged || update.selectionSet || update.focusChanged) toolbar.refresh();
  // A selection shows its own word count, so selecting (or clearing a selection) refreshes the stats.
  const selecting = (state: typeof update.state): boolean => state.selection.ranges.some((r) => !r.empty);
  if (update.selectionSet && !update.docChanged && (selecting(update.state) || selecting(update.startState))) statsSoon.schedule();
};

let doc: Doc = { kind: 'draft', id: store.active.id };
/** The open draft as this tab last read or saved it; another tab may have saved something newer since. */
let draftBase = { stored: '', shown: '' };
let currentMode: Mode = 'write';
let currentView: View = settings.defaultView;
let saveState: SaveState = 'saved';
let saveError: string | null = null;
/** When the open document last matched its stored copy; shown in the save status tooltip. */
let lastSavedAt: number | null = null;
/** A failed save shows one toast; set until a save succeeds or the user saves explicitly. */
let saveErrorReported = false;
/** "Saved ✓" briefly confirms an explicit save. */
let savedFlash = false;
let savedFlashTimer: number | undefined;
/** Mode and view the user picked this session; later documents keep them (Auto mode still picks by content). */
let chosenMode: Mode | null = null;
let chosenView: View | null = null;
/** Whole-document word count, recounted only after the text changes. */
let docWords: number | null = null;
let diskWrite: Promise<void> = Promise.resolve();
/** True from the moment a disk write is queued until its chain settles. */
let diskWritePending = false;
let watcher: FileSystemObserver | null = null;
let watcherActive = false;
let resolvingExternal = false;
let clearingBrowser = false;
let launchedFromFile = false;
let folder: OpenFolder | null = null;
let folderScan = 0;
/** The remembered file from last session, while reopening it waits for the user to allow access. */
let pendingReopen: RememberedFile | null = null;
/** The document whose name is being edited in the top bar. */
let titleEdit: Doc | null = null;
/** The document the user let load images from other sites while the setting is off. */
let remoteImagesFor: Doc | null = null;
/** Something was written and saved in this session. */
let wroteSomething = false;
/** The browser was asked, this session, to keep the drafts (it now holds one worth keeping). */
let askedForProtection = false;
const saveDraftSoon = debounce(() => saveDraft(), DRAFT_AUTOSAVE_MS);
const saveDiskSoon = debounce(() => {
  void saveDisk();
}, DISK_AUTOSAVE_MS);
const statsSoon = debounce(() => updateStats(), STATS_DEBOUNCE_MS);
const outlineSoon = debounce(() => refreshOutline(), OUTLINE_REFRESH_MS);

const popover = byId<HTMLDivElement>('file-popover');
const settingsButton = byId<HTMLButtonElement>('settings-button');
const settingsPopover = byId<HTMLDivElement>('settings-popover');
const installBanner = byId('install-banner');
const preview = byId('preview');
/** Find in the rendered preview; shares the query with the editor's find. */
const previewFind = new PreviewFind(preview, byId('preview-find-host'), editor.sharedFindMemory);
const outlinePanel = byId('outline');
const outline = new Outline(byId('outline-list'), byId('outline-empty'), (heading) => chooseHeading(heading));
let outlineHeldUntil = 0;
const localImages = new LocalImages(locateDocument, localImageProblem, skipInFind);
const canvas = byId('canvas');
const loadingOverlay = byId('loading-overlay');
const loadingStatus = byId('loading-status');
/** Everything that can change the open document; made inert while the loading overlay shows. */
const loadingInert = [byId('editor'), preview, byId('find-dock'), byId('format-toolbar')];
let refocusAfterLoading = false;
/** Covers the text area while a document load runs past `LOADING_DELAY_MS`. */
const loading = new LoadingIndicator({
  show: (name) => {
    const active = document.activeElement;
    refocusAfterLoading = active !== null && loadingInert.some((region) => region.contains(active));
    for (const region of loadingInert) region.inert = true;
    canvas.setAttribute('aria-busy', 'true');
    loadingOverlay.hidden = false;
    labelLoading(name);
  },
  relabel: (name) => labelLoading(name),
  hide: () => {
    for (const region of loadingInert) region.inert = false;
    canvas.removeAttribute('aria-busy');
    loadingOverlay.hidden = true;
    loadingStatus.textContent = '';
    // Going inert dropped focus to the page; give it back unless the user has moved on.
    const active = document.activeElement;
    const lost = active === null || active === document.body || loadingOverlay.contains(active);
    if (refocusAfterLoading && lost && currentMode === 'write') editor.focus();
    refocusAfterLoading = false;
  },
});

function labelLoading(name: string | undefined): void {
  const label = name === undefined ? 'Loading document…' : `Opening “${name}”…`;
  byId('loading-text').textContent = label;
  loadingStatus.textContent = label;
}

const installController = createInstallController({
  storage: localStorage,
  offerOnLoad: returningVisitor,
  onAvailabilityChange: () => refreshSettingsPopover(),
  onPromptOnLoad: () => {
    // No use installing an app that is moving away.
    if (location.origin === OLD_ORIGIN) return;
    installBanner.hidden = false;
  },
  onInstalled: () => {
    installBanner.hidden = true;
    refreshSettingsPopover();
    notify('DraftPane installed');
  },
  onUpdate: () => {
    notify('DraftPane was updated', {
      label: 'Reload',
      run: () => {
        // Disk files keep going through the beforeunload save prompt.
        if (doc.kind === 'draft') flushDraft();
        location.reload();
      },
    });
  },
  onOfflineReady: () => notify('Ready to work offline'),
});
// ── Chrome: filename, status, footer ──────────────────────────────────────────

function statusText(state: SaveState): string {
  switch (state) {
    case 'saved':
      return savedFlash ? 'Saved ✓' : doc.kind === 'draft' ? 'Saved to Browser' : 'Synced to Disk';
    // "Edited" while autosave is about to run; "Unsaved changes" when nothing will save it on its own.
    case 'dirty':
      return saveDraftSoon.pending || saveDiskSoon.pending ? 'Edited' : 'Unsaved changes';
    case 'saving':
      return 'Saving…';
    case 'error':
      return 'Save failed';
  }
}

function setSaveState(state: SaveState, error?: string | null): void {
  saveState = state;
  saveError = state === 'error' ? (error ?? 'Something went wrong') : null;
  if (state === 'saved') saveErrorReported = false;
  else {
    savedFlash = false;
    clearTimeout(savedFlashTimer);
  }
  byId('status-text').textContent = saveError ?? statusText(state);
  byId('status-dot').dataset.state = state;
  byId('file-status').dataset.state = state;
  const name = displayName();
  byId('file-name').textContent = name;
  const title = byId('title-button');
  title.title = 'Rename';
  title.setAttribute('aria-label', `${name}, rename`);
  updatePageHeading();
  const unsaved = state === 'dirty' || state === 'error';
  document.title = `${unsaved ? '• ' : ''}${displayName()} · DraftPane`;
  if (popover.matches(':popover-open')) renderSaveError();
}

/** The save status tooltip, e.g. "Saved to Browser · last saved 5 minutes ago"; built on hover so the time is current. */
function statusTooltip(): string {
  const status = saveError ?? statusText(saveState);
  return lastSavedAt === null ? status : `${status} · last saved ${timeAgo(lastSavedAt)}`;
}

/** Briefly shows "Saved ✓" to confirm an explicit save. */
function flashSaved(): void {
  clearTimeout(savedFlashTimer);
  savedFlash = true;
  setSaveState('saved');
  savedFlashTimer = window.setTimeout(() => {
    savedFlash = false;
    if (saveState === 'saved') setSaveState('saved');
  }, SAVED_FLASH_MS);
}

/** Offers a retry the first time saving fails; later failures only update the status until a save succeeds. */
function reportSaveFailure(): void {
  if (saveErrorReported || saveError === null) return;
  saveErrorReported = true;
  notify(`Save failed: ${saveError}`, { label: 'Retry', run: saveNow });
}

function displayName(): string {
  return doc.kind === 'draft' ? store.active.name : doc.name;
}

/** The page's main heading for screen readers; the rendered document's own takes over when it has one. */
function updatePageHeading(): void {
  const heading = byId('page-heading');
  heading.textContent = displayName();
  heading.hidden = !preview.hidden && preview.querySelector('h1') !== null;
}

/** An empty draft says where drafts are kept and offers a file to open instead. */
function updateEmptyHint(): void {
  byId('empty-hint').hidden = doc.kind !== 'draft' || currentMode !== 'write' || editor.view.state.doc.length > 0;
}

function updateStats(): void {
  docWords ??= countWords(editor.text);
  const { state } = editor.view;
  // A selection counts only where it can be seen: the editor, not the rendered preview.
  const ranges = preview.hidden ? state.selection.ranges.filter((r) => !r.empty) : [];
  const selected = ranges.length > 0 ? countWords(ranges.map((r) => state.sliceDoc(r.from, r.to)).join('\n')) : null;
  byId('stat-words').textContent = wordsLabel(docWords, selected);
  const reading = readingLabel(docWords);
  const time = byId('stat-time');
  time.textContent = reading ?? '';
  time.hidden = reading === null;
}

function afterLoad(): void {
  // Auto picks the mode from each document's content; otherwise a mode or view the user chose carries over.
  currentMode = chosenMode !== null && settings.defaultMode !== 'auto' ? chosenMode : resolveModeForContent(editor.text, settings.defaultMode);
  currentView = chosenView ?? settings.defaultView;
  lastSavedAt = (doc.kind === 'draft' ? store.active.updatedAt : doc.lastModified) || null;
  // applyMode() refreshes the stats, so the new document's words are counted there.
  docWords = null;
  endTitleEdit();
  applyMode();
  preview.scrollTop = 0;
  setSaveState(doc.kind === 'file' ? (fileDirty() ? 'dirty' : 'saved') : 'saved');
  if (popover.matches(':popover-open')) refreshPopover();
  refreshOutline();
  offerInstall();
}

/** The install banner waits for a return visit, or for a pause after the first saved writing. */
function offerInstall(): void {
  if (returningVisitor || wroteSomething) installController.offerInstall();
}

function fileDirty(): boolean {
  return doc.kind === 'file' && editor.text !== doc.savedText;
}

// ── Saving ────────────────────────────────────────────────────────────────────

function onDocChange(): void {
  if (doc.kind === 'file') {
    if (fileDirty()) saveDiskSoon.schedule();
    setSaveState(fileDirty() ? 'dirty' : 'saved');
  } else {
    saveDraftSoon.schedule();
    setSaveState('dirty');
  }
  docWords = null;
  updateEmptyHint();
  statsSoon.schedule();
  if (!outlinePanel.hidden) outlineSoon.schedule();
}

function saveDraft(): void {
  if (doc.kind !== 'draft') return;
  try {
    keepOtherVersion(doc.id);
    store.write(doc.id, editor.text);
    draftBase = { stored: editor.text, shown: editor.text };
    // Until the user names it, a draft takes its name from its opening heading.
    store.autoName(doc.id, editor.text);
    lastSavedAt = Date.now();
    setSaveState('saved');
    if (!askedForProtection && editor.text.trim() !== '') {
      wroteSomething = true;
      askedForProtection = true;
      void protectStorage(localStorage);
    }
    refreshMoveBanner();
  } catch (error) {
    setSaveState('error', describeError(error));
    reportSaveFailure();
  }
}

/** Saves a dirty draft immediately; returns false when the write failed. */
function flushDraft(): boolean {
  saveDraftSoon.cancel();
  if (doc.kind !== 'draft' || !isDraftDirty()) return true;
  saveDraft();
  return saveState !== 'error';
}

/**
 * Whether the open draft has edits made in this tab, or was deleted in another one. A draft that
 * only changed in another tab is not dirty: saving it here would overwrite the newer text.
 */
function isDraftDirty(): boolean {
  if (doc.kind !== 'draft') return false;
  return editor.text !== draftBase.shown || (editor.text !== '' && store.readStrict(doc.id) === undefined);
}

/** Loads a draft's saved text into the editor. */
function loadDraft(id: string, keepCursor = false): void {
  const stored = store.read(id);
  editor.load(stored, keepCursor);
  // The editor may normalise line endings, which is not an edit.
  draftBase = { stored, shown: editor.text };
}

/** The open draft's text as another tab saved it since this one last read or saved it, or null. */
function otherVersion(id: string): string | null {
  const stored = store.readStrict(id);
  return typeof stored === 'string' && stored !== draftBase.stored && stored !== editor.text ? stored : null;
}

/** Before a save overwrites text another tab saved meanwhile, keeps that text as a draft of its own. */
function keepOtherVersion(id: string): void {
  const other = otherVersion(id);
  if (other === null) return;
  if (other.trim() !== '') {
    const copy = store.addCopy(versionName(store.get(id)?.name ?? DEFAULT_DRAFT_NAME, 'other tab'), other);
    notify(`Another tab changed this draft too. Its version is saved as “${copy.name}”`);
  }
  // Kept: if saving fails and is retried, don't copy it again.
  draftBase.stored = other;
}

/** Shows what another tab saved to the open draft, unless this tab has edits of its own. */
function followOpenDraft(): void {
  if (doc.kind !== 'draft' || isDraftDirty() || otherVersion(doc.id) === null) return;
  loadDraft(doc.id, true);
  redrawText();
}

async function saveDisk(): Promise<void> {
  const target = doc;
  if (target.kind !== 'file') return;
  const text = editor.text;
  if (text === target.savedText) return;
  setSaveState('saving');
  diskWritePending = true;
  diskWrite = diskWrite.then(() => writeDisk(target, text)).finally(() => {
    diskWritePending = false;
  });
  await diskWrite;
}

async function writeDisk(target: FileDoc, text: string): Promise<void> {
  try {
    const lastModified = await writeText(target.handle, text);
    target.savedText = text;
    target.lastModified = lastModified;
    if (doc !== target) return;
    lastSavedAt = Date.now();
    wroteSomething = true;
    setSaveState(fileDirty() ? 'dirty' : 'saved');
  } catch (error) {
    if (doc !== target) return;
    setSaveState('error', describeError(error));
    if (isPermissionError(error)) {
      notify(`DraftPane needs permission to save “${target.name}”`, {
        label: 'Allow writing',
        run: () => grantAndSave(),
      });
    } else {
      reportSaveFailure();
    }
  }
}

async function grantAndSave(): Promise<void> {
  if (doc.kind !== 'file') return;
  if (!(await ensureWritePermission(doc.handle))) {
    notify('Write access was not granted');
    return;
  }
  void saveDisk();
}

const PERMISSION_DENIED = 'Permission to save was denied';

function describeError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return PERMISSION_DENIED;
    if (error.name === 'NotFoundError') return 'The file is no longer on disk';
    if (error.name === 'QuotaExceededError') return 'Browser storage is full';
  }
  return error instanceof Error ? error.message : 'Something went wrong';
}

function isPermissionError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotAllowedError';
}

function saveNow(): void {
  // An explicit save always reports how it went.
  saveErrorReported = false;
  if (doc.kind === 'draft') {
    if (flushDraft()) flashSaved();
  } else {
    const target = doc;
    saveDiskSoon.cancel();
    void saveDisk().then(() => {
      if (doc === target && saveState === 'saved') flashSaved();
    });
  }
}

// ── Opening / switching documents ─────────────────────────────────────────────

/**
 * Flushes the current document and stops watching its file. Returns false when
 * the user declined to discard unsaved work. An empty draft the user never named is
 * removed on the way out, so trying "New Draft" never piles up blank `untitled-N.md`s.
 */
async function leaveCurrent(): Promise<boolean> {
  if (doc.kind === 'draft') {
    if (!flushDraft()) {
      return confirmDialog({
        title: 'Discard unsaved changes?',
        body: 'Browser storage is full, so your last edits could not be saved. Discard them and continue?',
        confirmLabel: 'Discard changes',
        danger: true,
      });
    }
    if (isBlankDraft(doc.id) && store.list().length > 1) store.remove(doc.id);
    return true;
  }
  saveDiskSoon.cancel();
  if (fileDirty()) await saveDisk();
  if (fileDirty()) {
    const discard = await confirmDialog({
      title: 'Discard unsaved changes?',
      body: `“${doc.name}” has changes that could not be written to disk. Discard them and continue?`,
      confirmLabel: 'Discard changes',
      danger: true,
    });
    if (!discard) return false;
  }
  unwatch();
  await forgetFile();
  return true;
}

/** A draft with no text whose name the user never chose (still untitled or heading-named). */
function isBlankDraft(id: string): boolean {
  const draft = store.get(id);
  if (!draft || draft.userNamed) return false;
  const text = doc.kind === 'draft' && doc.id === id ? editor.text : store.read(id);
  return text.trim() === '';
}

/**
 * Bumped by every document load and by every switch the user makes to a draft, so a
 * slower, older load never replaces what the user chose after it.
 */
let openGeneration = 0;

/** Abandons any document load in progress (and its loading overlay). */
function supersedeLoads(): void {
  openGeneration++;
  loading.cancel();
}

async function openHandle(handle: FileSystemFileHandle, customName?: string): Promise<boolean> {
  if (!isMarkdownName(handle.name)) {
    notify(`“${handle.name}” isn’t a Markdown or text file`);
    return false;
  }
  const generation = ++openGeneration;
  const loaded = loading.begin(customName ?? handle.name);
  try {
    let file: File;
    try {
      file = await handle.getFile();
    } catch (error) {
      if (generation === openGeneration) notify(describeError(error));
      return false;
    }
    // Read before leaving the current document, so a failed read leaves it untouched.
    let text: string;
    try {
      text = await file.text();
    } catch (error) {
      if (generation === openGeneration) notify(`Could not read “${handle.name}”: ${describeError(error)}`);
      return false;
    }
    if (generation !== openGeneration) return false;
    if (!(await leaveCurrent()) || generation !== openGeneration) return false;
    const name = customName ?? handle.name;
    doc = { kind: 'file', handle, name, lastModified: file.lastModified, savedText: text };
    editor.load(text);
    // The text is in; remembering the file for next launch must not keep the editor blocked.
    // afterLoad() sets the new mode and focuses the editor itself, so skip the overlay's
    // refocus (it would use the old mode). This load is current: the check above passed and
    // every newer load or supersede bumps openGeneration.
    refocusAfterLoading = false;
    loaded();
    watch(handle);
    await rememberFile({ handle, name });
    saveReopenDismissed(localStorage, false);
    pendingReopen = null;
    if (generation !== openGeneration) return false;
    afterLoad();
    return true;
  } finally {
    loaded();
  }
}

function showDraft(id: string): void {
  doc = { kind: 'draft', id };
  store.activate(id);
  loadDraft(id);
  afterLoad();
}

async function switchDraft(id: string): Promise<void> {
  // Choosing a draft, even the one already shown, abandons a document still loading.
  supersedeLoads();
  if (doc.kind === 'draft' && doc.id === id) return;
  if (!(await leaveCurrent())) return;
  showDraft(id);
}

/**
 * Shows a fresh draft, ready to write in; it names itself after its first heading. An empty, never-named draft (the one open, or
 * the last one used when a disk file is open) is reused instead of adding another.
 */
async function newDraft(): Promise<void> {
  supersedeLoads();
  if (doc.kind !== 'draft' || !isBlankDraft(doc.id)) {
    if (!(await leaveCurrent())) return;
    if (doc.kind === 'file' && isBlankDraft(store.active.id)) {
      showDraft(store.active.id);
    } else {
      try {
        showDraft(store.create().id);
      } catch (error) {
        notify(`Could not create a draft: ${describeError(error)}`);
        return;
      }
    }
  }
  setMode('write');
  editor.focus();
}

/**
 * Imports files as browser drafts (each keeps its file name) and shows the first. `skipped`
 * counts dropped items that were never files (folders); with more than one item, a toast
 * sums up what was imported and what was left out.
 */
async function importAsDrafts(files: readonly File[], skipped = 0): Promise<void> {
  const markdown = files.filter((file) => isMarkdownName(file.name));
  const first = markdown[0];
  if (!first) {
    const only = files[0];
    notify(
      files.length === 1 && skipped === 0 && only
        ? `“${only.name}” isn’t a Markdown or text file`
        : 'Nothing to open — only .md, .markdown and .txt files can be opened',
    );
    return;
  }
  const generation = ++openGeneration;
  const loaded = loading.begin(first.name);
  try {
    // Read everything before leaving the current document, so failed reads leave it untouched.
    const results = await Promise.allSettled(markdown.map((file) => file.text()));
    if (generation !== openGeneration) return;
    const readable = markdown.flatMap((file, i) => {
      const result = results[i]!;
      return result.status === 'fulfilled' ? [{ name: file.name, text: result.value }] : [];
    });
    if (readable.length === 0) {
      const failure = results[0];
      notify(`Could not read “${first.name}”: ${describeError(failure?.status === 'rejected' ? failure.reason : null)}`);
      return;
    }
    if (!(await leaveCurrent()) || generation !== openGeneration) return;
    const created: DraftMeta[] = [];
    let storageError: unknown = null;
    for (const { name, text } of readable) {
      try {
        created.push(store.create(name, text));
      } catch (error) {
        storageError = error;
        break;
      }
    }
    const shown = created[0];
    if (!shown) {
      notify(describeError(storageError));
      return;
    }
    showDraft(shown.id);
    const total = files.length + skipped;
    if (total > 1 || created.length < readable.length) notify(importSummary(created, total, storageError));
  } finally {
    loaded();
  }
}

function importSummary(created: readonly DraftMeta[], total: number, storageError: unknown): string {
  const first = created[0]?.name ?? '';
  const imported = created.length === 1 ? `Imported “${first}”` : `Imported ${created.length} drafts — showing “${first}”`;
  const left = total - created.length;
  if (left === 0) return imported;
  const reason = storageError === null ? 'not Markdown or unreadable' : describeError(storageError);
  return `${imported} · ${left} skipped (${reason})`;
}

async function importFile(): Promise<void> {
  if (supportsFileAccess) {
    try {
      const handle = await pickFileToOpen();
      if (handle) await openHandle(handle);
      return;
    } catch {
      // Fall back to <input type="file"> when showOpenFilePicker is unsupported at runtime.
    }
  }
  const file = await chooseFileFallback();
  if (file) await importAsDrafts([file]);
}

/** "Move to Disk…" for a draft (the draft becomes the file), "Save As…" for a disk file. */
async function changeLocation(): Promise<void> {
  if (!supportsFileAccess || doc.kind !== 'file' && !isDraftDirty() && editor.text === '') return;
  const suggested = displayName();
  const handle = await pickSaveTarget(suggested);
  if (!handle) return;
  const text = editor.text;
  const previous = doc;
  try {
    const lastModified = await writeText(handle, text);
    if (previous.kind === 'draft') store.remove(previous.id);
    if (previous.kind === 'file') unwatch();
    doc = { kind: 'file', handle, name: handle.name, lastModified, savedText: text };
    watch(handle);
    await rememberFile({ handle, name: handle.name });
    saveReopenDismissed(localStorage, false);
    pendingReopen = null;
    setSaveState('saved');
    notify(
      previous.kind === 'draft'
        ? `Moved “${suggested}” to disk — edits now save to that file`
        : `Saved as “${handle.name}” — edits now save to that file`,
    );
  } catch (error) {
    notify(`Could not save: ${describeError(error)}`);
  }
}

/** "Save a Copy…" (or "Download" without File System Access): a one-off copy, not linked. */
async function exportFile(): Promise<void> {
  const name = displayName();
  const text = editor.text;
  if (!supportsFileAccess) {
    downloadText(name, text);
    return;
  }
  try {
    const handle = await pickSaveTarget(name);
    if (!handle) return;
    await writeText(handle, text);
    notify(`Saved a copy as “${handle.name}”`);
  } catch (error) {
    notify(`Could not save a copy: ${describeError(error)}`);
  }
}

async function closeFile(): Promise<void> {
  if (doc.kind !== 'file') return;
  supersedeLoads();
  const closed = doc.name;
  if (!(await leaveCurrent())) return;
  showDraft(store.active.id);
  notify(`Closed ${closed}.`);
}

async function reopenRemembered(): Promise<void> {
  const remembered = pendingReopen;
  if (!remembered) return;
  if (await ensureWritePermission(remembered.handle, true)) await openHandle(remembered.handle, remembered.name);
}

// ── Folders ───────────────────────────────────────────────────────────────────

async function chooseFolder(): Promise<void> {
  try {
    const handle = await pickFolder();
    if (handle) await openFolder(handle);
  } catch (error) {
    notify(`Could not open the folder: ${describeError(error)}`);
  }
}

/** The listing lives in the file menu, so opening a folder shows the menu. */
async function openFolder(handle: FileSystemDirectoryHandle): Promise<void> {
  folder = { handle, files: null, truncated: false, currentPath: null, expanded: new Set(), needsPermission: false };
  await rememberFolder(handle);
  refreshLocalImages();
  if (popover.matches(':popover-open')) refreshPopover();
  else popover.showPopover();
}

function closeFolder(): void {
  const closed = folder;
  if (!closed) return;
  folder = null;
  void forgetFolder();
  refreshLocalImages();
  renderFolder();
  // The section is gone with the focused button; land on something nearby in the menu.
  if (popover.matches(':popover-open') && !popover.contains(document.activeElement)) byId('import-file').focus();
  notify(`Closed folder “${closed.handle.name}”`, {
    label: 'Undo',
    run: () => {
      if (folder === null) void openFolder(closed.handle);
    },
  });
}

/** Re-lists the folder; runs whenever the file menu refreshes so renames and outside edits show up. */
async function scanFolder(): Promise<void> {
  const target = folder;
  if (!target || target.needsPermission) return;
  const generation = ++folderScan;
  const current = doc;
  try {
    const listing = await listMarkdownFiles(target.handle);
    const path = current.kind === 'file' ? await target.handle.resolve(current.handle) : null;
    if (generation !== folderScan || folder !== target) return;
    target.files = listing.files;
    target.truncated = listing.truncated;
    const currentPath = path?.join('/') ?? null;
    // Reveal a newly opened file; folders the user collapsed around it later stay collapsed.
    if (currentPath !== null && currentPath !== target.currentPath) {
      for (const ancestor of ancestorFolders(currentPath)) target.expanded.add(ancestor);
    }
    target.currentPath = currentPath;
  } catch (error) {
    if (generation !== folderScan || folder !== target) return;
    if (isPermissionError(error)) {
      target.needsPermission = true;
      refreshLocalImages();
    } else {
      target.files ??= [];
      notify(`Could not read “${target.handle.name}”: ${describeError(error)}`);
    }
  }
  renderFolder();
}

async function allowFolderAccess(): Promise<void> {
  const target = folder;
  if (!target) return;
  if (!(await ensureWritePermission(target.handle))) {
    notify('Access to the folder was not granted');
    return;
  }
  if (folder !== target) return;
  target.needsPermission = false;
  refreshLocalImages();
  renderFolder();
  await scanFolder();
}

async function newFolderFile(): Promise<void> {
  const target = folder;
  if (!target) return;
  if (!(await ensureWritePermission(target.handle))) {
    notify('Write access was not granted');
    return;
  }
  let handle: FileSystemFileHandle;
  try {
    handle = await createUntitledFile(target.handle);
  } catch (error) {
    notify(`Could not create a file: ${describeError(error)}`);
    return;
  }
  if (await openHandle(handle)) editTitle();
}

// ── Renaming ──────────────────────────────────────────────────────────────────

/** Turns the document's name in the top bar into a text field. Enter or leaving it saves, Escape cancels. */
function editTitle(): void {
  popover.hidePopover();
  const input = byId<HTMLInputElement>('title-input');
  titleEdit = doc;
  input.value = displayName();
  input.setCustomValidity('');
  byId('title-button').hidden = true;
  input.hidden = false;
  input.focus();
  selectBaseName(input);
}

function endTitleEdit(): void {
  if (titleEdit === null) return;
  titleEdit = null;
  byId('title-input').hidden = true;
  byId('title-button').hidden = false;
}

/** Saves the edited name. A name that can't be used keeps the field open, or is dropped when focus has left. */
function saveTitle(leaving: boolean): void {
  const input = byId<HTMLInputElement>('title-input');
  const target = titleEdit;
  if (target === null) return;
  const name = keepExtension(input.value.trim(), displayName());
  const problem = filenameProblem(name);
  if (problem !== null && !leaving) {
    input.setCustomValidity(problem);
    input.reportValidity();
    return;
  }
  const unchanged = name === displayName();
  endTitleEdit();
  if (!leaving) focusDocument();
  if (problem !== null) {
    if (name !== '') notify(`Not renamed: ${problem}`);
  } else if (!unchanged && target === doc) {
    void renameTo(name);
  }
}

function focusDocument(): void {
  if (preview.hidden) focusQuietly(byId('editor'), () => editor.focus());
  else focusQuietly(preview, () => preview.focus({ preventScroll: true }));
}

/** Renames the open document. `name` has passed `filenameProblem`. */
async function renameTo(name: string): Promise<void> {
  const target = doc;
  if (target.kind === 'draft') {
    try {
      renameDraft(target.id, name);
    } catch (error) {
      notify(`Could not rename: ${describeError(error)}`);
    }
    return;
  }
  if (!('move' in target.handle)) {
    target.name = name;
    if (doc === target) setSaveState(saveState, saveError);
    notify(`Renamed in DraftPane only — on disk the file is still “${target.handle.name}”`);
    await rememberFile({ handle: target.handle, name });
    return;
  }
  try {
    if (!(await ensureWritePermission(target.handle))) throw new DOMException('Permission denied', 'NotAllowedError');
    await target.handle.move!(name);
    target.name = name;
    if (doc !== target) return;
    setSaveState(saveState, saveError);
    await rememberFile({ handle: target.handle, name });
    if (folder) void scanFolder();
  } catch (error) {
    notify(`Renaming on disk failed — ${describeError(error)}. Nothing was changed.`);
  }
}

/** Renames a browser draft (open or not); returns why the name was refused, or null. */
function renameDraft(id: string, rawName: string): string | null {
  const name = rawName.trim();
  const problem = filenameProblem(name);
  if (problem !== null) return problem;
  if (!store.has(id)) return null;
  store.rename(id, name);
  if (doc.kind === 'draft' && doc.id === id) setSaveState(saveState, saveError);
  return null;
}

/** Selects the name without its extension, ready to type over. */
function selectBaseName(input: HTMLInputElement): void {
  const dot = input.value.lastIndexOf('.');
  input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
}

// ── Deleting and clearing browser storage ────────────────────────────────────

interface DeletedDraft {
  meta: DraftMeta;
  text: string;
  /** The draft shown in its place, when the deleted one was open. */
  replacedBy: string | null;
}
/** Everything the Undo toast can still bring back, oldest first. */
let deletedDrafts: DeletedDraft[] = [];

/**
 * Deletes a browser draft at once, with an Undo toast that covers every draft deleted since it
 * appeared. Only when that draft is the open
 * document does the editor move on (to the most recent remaining draft, or a fresh one if it
 * was the last); deleting any other draft leaves the open document and its pending autosave
 * alone. The file menu stays open, and focus moves to the row that took the deleted one's place.
 */
function deleteDraft(id: string): void {
  const draft = store.get(id);
  if (!draft) return;
  const removed: DraftMeta = { ...draft };
  const wasOpen = doc.kind === 'draft' && doc.id === id;
  const text = wasOpen ? editor.text : store.read(id);
  const rows = listRows(byId('draft-list'));
  const rowIndex = rows.findIndex((row) => row.dataset.key === id);
  const listFocused = byId('draft-list').contains(document.activeElement);
  if (wasOpen) {
    saveDraftSoon.cancel();
    store.remove(id);
    showDraft(store.active.id);
  } else {
    store.remove(id);
    if (popover.matches(':popover-open')) refreshPopover();
  }
  if (listFocused && popover.matches(':popover-open')) {
    const next = listRows(byId('draft-list'));
    next[Math.min(Math.max(rowIndex, 0), next.length - 1)]?.focus();
  }
  deletedDrafts.push({ meta: removed, text, replacedBy: wasOpen ? store.active.id : null });
  offerUndoDelete();
}

function offerUndoDelete(): void {
  const [first] = deletedDrafts;
  if (!first) return;
  notify(
    deletedDrafts.length === 1 ? `Deleted “${first.meta.name}”` : `Deleted ${deletedDrafts.length} drafts`,
    { label: deletedDrafts.length === 1 ? 'Undo' : 'Undo All', run: () => void undoDelete() },
    { slot: 'undo', onDismiss: () => (deletedDrafts = []) },
  );
}

async function undoDelete(): Promise<void> {
  const batch = deletedDrafts;
  const failed: DeletedDraft[] = [];
  let failure: unknown;
  for (const entry of batch) {
    try {
      store.restore(entry.meta, entry.text);
    } catch (error) {
      failed.push(entry);
      failure = error;
    }
  }
  deletedDrafts = failed;
  if (failed.length > 0) {
    notify(`Could not restore ${failed.length === 1 ? `“${failed[0]!.meta.name}”` : `${failed.length} drafts`}: ${describeError(failure)}`);
    offerUndoDelete();
  }
  // Step back through the drafts that were open, unless the user has moved on since.
  const open = doc.kind === 'draft' ? doc.id : null;
  let reopen = open;
  for (const entry of [...batch].reverse()) {
    if (reopen !== null && entry.replacedBy === reopen && !failed.includes(entry)) reopen = entry.meta.id;
  }
  if (reopen !== null && reopen !== open) await switchDraft(reopen);
  else if (popover.matches(':popover-open')) refreshPopover();
}

/** Downloads every draft that has text in it as one zip of Markdown files. */
function exportDrafts(): void {
  const drafts = store
    .list()
    .map(({ id, name, updatedAt }) => ({ name, updatedAt, text: doc.kind === 'draft' && doc.id === id ? editor.text : store.read(id) }))
    .filter(({ text }) => text.trim() !== '');
  if (drafts.length === 0) {
    notify('There are no drafts with text to export');
    return;
  }
  downloadBlob(`draftpane-drafts-${new Date().toISOString().slice(0, 10)}.zip`, new Blob([zipDrafts(drafts)], { type: 'application/zip' }));
  notify(`Exported ${drafts.length} draft${drafts.length === 1 ? '' : 's'}`);
}

async function clearBrowser(): Promise<void> {
  const drafts = store.list().length;
  const confirmed = await confirmDialog({
    title: 'Clear browser data?',
    body: `All ${drafts} browser draft${drafts === 1 ? '' : 's'}, the theme and view settings, and the remembered file and folder links will be removed from this browser. Files on disk are never touched.`,
    confirmLabel: 'Clear Browser Data',
    danger: true,
  });
  if (!confirmed) return;
  saveDraftSoon.cancel();
  saveDiskSoon.cancel();
  diskWrite = Promise.resolve();
  clearingBrowser = true;
  clearBrowserData(localStorage);
  await forgetFile();
  await forgetFolder();
  location.reload();
}

// ── External file changes ─────────────────────────────────────────────────────

/** Watches for edits made outside DraftPane (e.g. in VS Code). */
function watch(handle: FileSystemFileHandle): void {
  unwatch();
  if (window.FileSystemObserver) {
    try {
      watcher = new window.FileSystemObserver(() => {
        void checkExternal();
      });
      watcher.observe(handle).catch(() => undefined);
      watcherActive = true;
    } catch {
      watcher = null;
    }
  }
}

function unwatch(): void {
  watcher?.disconnect();
  watcher = null;
  watcherActive = false;
}

/** Serves both the observer and the focus/visibility fallback. */
async function checkExternal(): Promise<void> {
  const target = doc;
  if (target.kind !== 'file' || resolvingExternal || diskWritePending) return;
  let file: File;
  try {
    file = await target.handle.getFile();
  } catch {
    return;
  }
  if (doc !== target) return;
  if (file.lastModified === target.lastModified) return;
  const text = await file.text();
  if (doc !== target) return;
  target.lastModified = file.lastModified;
  if (text === target.savedText) return;
  resolvingExternal = true;
  try {
    if (editor.text === target.savedText) {
      // Clean editor: adopt the disk version without interrupting the user.
      adoptDiskText(target, text);
    } else {
      await resolveExternal(target, text);
    }
  } finally {
    resolvingExternal = false;
  }
}

async function resolveExternal(target: FileDoc, diskText: string): Promise<void> {
  const choice = await chooseDialog({
    title: 'File changed on disk',
    body: `“${target.handle.name}” was modified outside DraftPane. Reload it from disk (your unsaved edits are lost), keep both (your version becomes a browser draft), or keep your version (saving again overwrites the file)?`,
    confirmLabel: 'Reload from Disk',
    alternateLabel: 'Keep Both',
    cancelLabel: 'Keep My Version',
    danger: true,
  });
  if (choice === 'alternate' && !keepCopy(target)) return keepMyVersion(target, diskText);
  if (choice === 'cancel') return keepMyVersion(target, diskText);
  adoptDiskText(target, diskText);
}

/** Shows the version now on disk, and everything drawn from the text with it. */
function adoptDiskText(target: FileDoc, text: string): void {
  target.savedText = text;
  editor.load(text, true);
  redrawText();
}

/** Redraws everything that depends on the text after it was replaced with a saved version. */
function redrawText(): void {
  docWords = null;
  updateStats();
  updateEmptyHint();
  refreshOutline();
  void refreshPreview();
  setSaveState('saved');
}

/** `notes.md` → `notes (label).md`. */
function versionName(name: string, label: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${label})${name.slice(dot)}` : `${name} (${label}).md`;
}

/** "Keep Both": the editor's version becomes a browser draft. Returns false if that failed. */
function keepCopy(target: FileDoc): boolean {
  const base = versionName(target.name, 'my version');
  try {
    const copy = store.create(uniqueName(base, store.list().map((d) => d.name)), editor.text);
    notify(`Saved your version as the draft “${copy.name}”`, { label: 'Show', run: () => void switchDraft(copy.id) });
    return true;
  } catch (error) {
    notify(`Could not keep your version as a draft: ${describeError(error)}`);
    return false;
  }
}

function keepMyVersion(target: FileDoc, diskText: string): void {
  // Adopt the disk state and let the next save overwrite it.
  target.savedText = diskText;
  setSaveState('dirty');
  saveDiskSoon.schedule();
}



// ── Modes, view and theme ─────────────────────────────────────────────────────

/** The document `applyMode` last showed; switching surfaces carries the reading place only within one document. */
let shownDoc: Doc | null = null;

function applyMode(): void {
  const root = document.documentElement;
  const editorHost = byId('editor');
  // Taken before anything moves: the source line at the top of what was on screen, and where focus was.
  const sameDoc = shownDoc === doc;
  shownDoc = doc;
  const wasFormatted = !preview.hidden;
  const wasRaw = root.dataset.view === 'raw';
  const place = !sameDoc ? null : wasFormatted ? previewTopLine(preview) : editor.topLine();
  const reading = sameDoc && wasFormatted ? previewVisibleLines(preview) : null;
  const selectedLine = sameDoc && wasFormatted ? previewSelectionLine(preview) : null;
  const active = document.activeElement;
  const focusInDocument = active === null || active === document.body || editorHost.contains(active) || preview.contains(active);
  root.dataset.mode = currentMode;
  root.dataset.view = currentView;
  const formattedVisible = currentMode === 'read' && currentView === 'formatted';
  preview.hidden = !formattedVisible;
  editorHost.hidden = formattedVisible;
  const findFocused = editor.findHasFocus() || previewFind.hasFocus();
  editor.present({ raw: currentView === 'raw', readOnly: currentMode === 'read' });
  toolbar.setEnabled(currentMode === 'write');
  if (formattedVisible) void refreshPreview(!wasFormatted && place !== null ? place : undefined);
  updateEditorWidth();
  if (!formattedVisible && place !== null && (wasFormatted || wasRaw !== (currentView === 'raw'))) {
    // Back from the preview (or the font changed with the view): the same text stays on top.
    // A cursor the reader could not see moves there too, or to a block selected in the preview.
    const cursor = editor.cursorLine;
    const offScreen = reading !== null && (cursor < Math.floor(reading.top) || cursor > reading.bottom);
    editor.revealLine(place, selectedLine ?? (offScreen ? Math.floor(place) : null));
  }
  // Changing a setting must not pull focus out of the Settings menu.
  if (active !== null && settingsPopover.contains(active)) {
    // Focus stays on the setting.
  } else if (currentMode === 'write') editor.focus();
  else if (focusInDocument && !findFocused) {
    // Focus left behind on the now hidden surface would fall to the page, where keys scroll nothing.
    focusDocument();
  }
  // An open find panel follows the switch between the editor and the rendered preview.
  if (formattedVisible && editor.isFindOpen()) {
    editor.closeFind();
    previewFind.open({ seed: false, focus: findFocused });
  } else if (!formattedVisible && previewFind.isOpen) {
    previewFind.close({ restoreFocus: false });
    editor.reopenFind(findFocused);
  }
  for (const option of document.querySelectorAll<HTMLElement>('[data-mode-option]')) {
    option.setAttribute('aria-pressed', String(option.dataset.modeOption === currentMode));
  }
  byId('raw-chip').hidden = currentView !== 'raw';
  updateEmptyHint();
  followOutline();
  setSaveState(saveState, saveError);
  // The selection word count shows only while the editor is visible.
  updateStats();
}

function setMode(mode: Mode): void {
  if (mode === currentMode) return;
  currentMode = mode;
  applyMode();
}

function setView(view: View): void {
  if (view === currentView) return;
  currentView = view;
  applyMode();
}

/** The user picked a mode; later documents keep it for the session (unless Auto decides). */
function chooseMode(mode: Mode): void {
  chosenMode = mode;
  setMode(mode);
}

function toggleMode(): void {
  chooseMode(currentMode === 'read' ? 'write' : 'read');
}

/** For this session only; the View setting also sticks. */
function chooseView(view: View): void {
  chosenView = view;
  setView(view);
  if (settingsPopover.matches(':popover-open')) refreshSettingsPopover();
}

let previewGeneration = 0;
/** The document the preview last rendered. */
let previewDoc: Doc | null = null;

/**
 * Rendering is async because KaTeX is loaded on demand, so only the latest request may
 * write to the preview. A different document is cleared first so it never shows while math
 * is loading; re-rendering the same one (an edit from outside, a ticked task) keeps it and its
 * scroll position. `line`, when given, is the source line to scroll to once rendered.
 */
async function refreshPreview(line?: number): Promise<void> {
  if (preview.hidden) return;
  const generation = ++previewGeneration;
  const target = doc;
  const source = editor.text;
  const sameDoc = previewDoc === doc && line === undefined && preview.firstChild !== null;
  previewDoc = doc;
  if (source === '') {
    preview.replaceChildren(previewPlaceholder('Nothing to read yet.'));
    updatePageHeading();
    return;
  }
  if (!sameDoc) preview.replaceChildren();
  const html = await renderMarkdown(source, { remoteImages: remoteImagesAllowed() });
  if (generation !== previewGeneration || preview.hidden) return;
  const scrollTop = preview.scrollTop;
  preview.innerHTML = html;
  decoratePreview(preview, loadRemoteImages);
  updatePageHeading();
  const images = localImages.show(preview, { doc: target, folder: readableFolder() });
  updateEditorWidth();
  if (line !== undefined) scrollPreviewToLine(preview, line);
  else if (sameDoc) preview.scrollTop = scrollTop;
  followOutline();
  await images;
  // Placeholders may have changed how wide a table is.
  if (generation === previewGeneration && !preview.hidden && preview.querySelector('table .image-placeholder')) updateEditorWidth();
}

// ── Images in the preview ─────────────────────────────────────────────────────

function remoteImagesAllowed(): boolean {
  return settings.remoteImages || remoteImagesFor === doc;
}

function loadRemoteImages(): void {
  remoteImagesFor = doc;
  void refreshPreview();
  focusDocument();
}

function readableFolder(): FileSystemDirectoryHandle | null {
  return folder && !folder.needsPermission ? folder.handle : null;
}

/** The open file's place in the opened folder, if it is in there. */
async function locateDocument(): Promise<ImageBase | null> {
  const root = readableFolder();
  if (!root || doc.kind !== 'file') return null;
  const path = await root.resolve(doc.handle);
  return path ? { folder: root, docPath: path.join('/') } : null;
}

function localImageProblem(): string {
  if (doc.kind === 'draft') return 'drafts can’t show images from your disk';
  if (!supportsFolderAccess) return 'this browser can’t read images beside a file';
  if (!folder) return 'open the file’s folder to show it';
  return folder.needsPermission ? 'allow access to the folder to show it' : 'this file isn’t in the open folder';
}

/** A folder opened, closed or became readable: relative images may resolve differently now. */
function refreshLocalImages(): void {
  if (!preview.hidden && preview.querySelector(`[${LOCAL_SRC_ATTR}], .image-placeholder`)) void refreshPreview();
}

// ── Outline ───────────────────────────────────────────────────────────────────

function refreshOutline(): void {
  outlineSoon.cancel();
  if (outlinePanel.hidden) return;
  outline.render(documentHeadings(editor.text));
  followOutline();
}

/** Marks the section at the top of the screen. */
function followOutline(): void {
  if (outlinePanel.hidden || performance.now() < outlineHeldUntil) return;
  // A little past the top edge, so rounding never leaves the previous section marked.
  outline.follow((preview.hidden ? (editor.topLine() ?? 0) : previewTopLine(preview)) + 0.1);
}

function chooseHeading({ line }: Heading): void {
  outlineHeldUntil = performance.now() + OUTLINE_HOLD_MS;
  // On small screens the outline covers the text.
  if (!wideLayout.matches) showOutline(false);
  if (preview.hidden) {
    editor.revealLine(line, line);
    focusDocument();
    return;
  }
  const heading = preview.querySelector<HTMLElement>(`:is(h1, h2, h3, h4, h5, h6)[data-line="${line}"]`);
  if (!heading) return;
  for (let hidden = heading.closest('details:not([open])'); hidden; hidden = heading.closest('details:not([open])')) {
    hidden.setAttribute('open', '');
  }
  scrollPreviewTo(preview, heading);
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}

function showOutline(open: boolean): void {
  if (open === !outlinePanel.hidden) return;
  outlinePanel.hidden = !open;
  byId('outline-toggle').setAttribute('aria-expanded', String(open));
  refreshOutline();
  // Docked, it takes width from the document.
  updateEditorWidth();
}

/** The user opened or closed the outline; where it is docked, that is remembered. */
function toggleOutline(open: boolean): void {
  const hadFocus = outlinePanel.contains(document.activeElement);
  showOutline(open);
  if (wideLayout.matches) {
    settings.outline = open;
    saveSettings(localStorage, settings);
  }
  if (open) (outlinePanel.querySelector<HTMLElement>('[aria-current]') ?? outlinePanel.querySelector<HTMLElement>('.outline-item') ?? byId('outline-close')).focus();
  else if (hadFocus) byId('outline-toggle').focus();
}

/** Open where it docks beside the text, if it was left open; closed where it would cover the text. */
function restoreOutline(): void {
  showOutline(wideLayout.matches && settings.outline);
}

function setupOutline(): void {
  byId('outline-toggle').addEventListener('click', () => toggleOutline(Boolean(outlinePanel.hidden)));
  byId('outline-close').addEventListener('click', () => toggleOutline(false));
  outlinePanel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    toggleOutline(false);
  });
  let frame = 0;
  const onScroll = (): void => {
    if (frame === 0 && !outlinePanel.hidden) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        followOutline();
      });
    }
  };
  preview.addEventListener('scroll', onScroll, { passive: true });
  editor.view.scrollDOM.addEventListener('scroll', onScroll, { passive: true });
  restoreOutline();
  wideLayout.addEventListener('change', restoreOutline);
}

// ── Column width and math ─────────────────────────────────────────────────────

/** Ticking a task checkbox in Read mode ticks its `[ ]` in the source, which then autosaves. */
async function toggleTask(box: HTMLInputElement): Promise<void> {
  const { state } = editor.view;
  const index = Number(box.dataset.taskLine);
  const line = Number.isInteger(index) && index >= 0 && index < state.doc.lines ? state.doc.line(index + 1) : null;
  const tick = line ? taskTick(line.text) : null;
  // The preview no longer matches the source (it changed meanwhile): show it as it is instead.
  if (line && tick && tick.checked !== box.checked) {
    const from = line.from + tick.offset;
    editor.view.dispatch({ changes: { from, to: from + 1, insert: box.checked ? 'x' : ' ' }, userEvent: 'input.toggle' });
  }
  const focused = document.activeElement === box;
  await refreshPreview();
  // The re-render replaced the checkbox; keep keyboard focus on its replacement.
  if (focused) preview.querySelector<HTMLInputElement>(`input[data-task-line="${index}"]`)?.focus({ preventScroll: true });
}

/**
 * Read mode's own interactions: task checkboxes edit the source, and in-document links
 * (`#heading`) scroll the preview itself, leaving the page URL alone.
 */
function setupPreview(): void {
  preview.addEventListener('change', (event) => {
    const box = event.target;
    if (box instanceof HTMLInputElement && box.type === 'checkbox' && box.dataset.taskLine !== undefined) void toggleTask(box);
  });
  preview.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a') : null;
    const href = link?.getAttribute('href');
    if (!link || !href?.startsWith('#') || !preview.contains(link)) return;
    event.preventDefault();
    const target = anchorTarget(preview, href);
    if (!target) {
      if (href === '#' || href === '#top') preview.scrollTop = 0;
      return;
    }
    scrollPreviewTo(preview, target);
    // Keyboard and screen reader users continue reading from the target.
    if (!(target instanceof HTMLElement)) return;
    if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  });
}

function columnWidth(): number {
  return Math.round(COLUMN_WIDTHS[settings.textWidth] * TEXT_SCALES[settings.textSize]);
}

/** Applies the text size and width settings (read by styles.css). */
function applyReading(): void {
  const { style } = document.documentElement;
  style.setProperty('--text-scale', String(TEXT_SCALES[settings.textSize]));
  style.setProperty('--column-width', `${columnWidth()}px`);
  editor.view.requestMeasure();
  updateEditorWidth();
}

/**
 * Lets a wide document use more of the window, then scales display math that still
 * cannot fit. The preview itself never scrolls sideways: formulas shrink, and tables
 * scroll in a box of their own (`decoratePreview`).
 */
function updateEditorWidth(): void {
  canvas.style.removeProperty('--editor-width');
  if (preview.hidden) return;
  const formulas = displayFormulas();
  for (const { formula } of formulas) formula.style.zoom = '';
  // The preview spans the canvas; its text column is `--editor-width` wide including an inset
  // on each side (see styles.css), so widths needed are text widths plus both insets.
  const padding = 2 * (parseFloat(getComputedStyle(preview).getPropertyValue('--column-inset')) || 24);
  const natural = formulaWidths(formulas);
  const tables = [...preview.querySelectorAll<HTMLTableElement>('table')];
  const tableExtra = tableWidthDeficit(tables);
  const column = columnWidth();
  let needed = column;
  for (const width of natural) needed = Math.max(needed, width + padding);
  if (tableExtra > 0) needed = Math.max(needed, preview.clientWidth - horizontalPadding(preview) + padding + tableExtra);
  if (needed > column) {
    canvas.style.setProperty('--editor-width', `${Math.ceil(Math.min(needed, canvas.clientWidth))}px`);
  }
  fitDisplayMath(formulas, natural);
  markScrollableTables(preview);
}

/**
 * How much wider the preview must be for every table to render at its natural width.
 * `max-width: 100%` clamps a table to the box it already has, so measure at `max-content`
 * with the cap removed. Comparing against the table's current container (which may be
 * indented inside a list or blockquote) keeps the deficit independent of the column.
 * Authored inline sizing wins over the measurement values and is restored afterwards;
 * a legacy HTML `width` attribute is used in place of `max-content` so it is not
 * overridden during measurement.
 */
function tableWidthDeficit(tables: HTMLTableElement[]): number {
  const available = tables.map((table) => {
    const container = table.parentElement;
    return container ? container.clientWidth - horizontalPadding(container) : 0;
  });
  const authored = tables.map((table) => ({
    width: table.style.getPropertyValue('width'),
    widthPriority: table.style.getPropertyPriority('width'),
    maxWidth: table.style.getPropertyValue('max-width'),
    maxWidthPriority: table.style.getPropertyPriority('max-width'),
  }));
  for (const table of tables) {
    const width = table.style.getPropertyValue('width');
    if (!width || width === 'auto') table.style.setProperty('width', attributeWidth(table) || 'max-content');
    if (!table.style.getPropertyValue('max-width')) table.style.setProperty('max-width', 'none');
  }
  const widths = tables.map((table) => table.getBoundingClientRect().width);
  tables.forEach((table, index) => {
    const saved = authored[index];
    if (!saved) return;
    table.style.setProperty('width', saved.width, saved.widthPriority);
    table.style.setProperty('max-width', saved.maxWidth, saved.maxWidthPriority);
  });
  let deficit = 0;
  tables.forEach((_, index) => {
    deficit = Math.max(deficit, (widths[index] ?? 0) - (available[index] ?? 0));
  });
  return deficit;
}

/**
 * The legacy HTML `width` attribute as a CSS length. Percentage widths scale with the
 * column, so they are measured at `100%` to keep the column from growing for them.
 */
function attributeWidth(table: HTMLTableElement): string {
  const value = table.getAttribute('width')?.trim() ?? '';
  if (/^\d+(?:\.\d+)?%$/.test(value)) return '100%';
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/.exec(value);
  return match ? `${match[1] ?? ''}px` : '';
}

interface DisplayFormula {
  display: HTMLElement;
  formula: HTMLElement;
}

function displayFormulas(): DisplayFormula[] {
  const formulas: DisplayFormula[] = [];
  for (const display of preview.querySelectorAll<HTMLElement>('.katex-display')) {
    const formula = display.firstElementChild;
    if (formula instanceof HTMLElement) formulas.push({ display, formula });
  }
  return formulas;
}

/**
 * Formula widths at their current zoom, independent of the container. `scrollWidth` is
 * not usable here: KaTeX's struts overhang the box by a few pixels, and a shrink-to-fit
 * container (a table cell) narrows along with the formula, so it never reports a fit.
 */
function formulaWidths(formulas: DisplayFormula[]): number[] {
  for (const { display } of formulas) display.style.width = 'max-content';
  const widths = formulas.map(({ display }) => display.getBoundingClientRect().width);
  for (const { display } of formulas) display.style.width = '';
  return widths;
}

function horizontalPadding(element: HTMLElement): number {
  const style = getComputedStyle(element);
  return (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
}

/**
 * Display math cannot wrap, so scale down any formula wider than it may be. Room is
 * measured once, unscaled, so a container that shrinks with its content cannot feed
 * back. Formulas in tables are fitted per table, since a cell grows to fit its formula.
 */
function fitDisplayMath(formulas: DisplayFormula[], natural: number[]): void {
  const blocks: number[] = [];
  const tables = new Map<HTMLTableElement, number[]>();
  formulas.forEach(({ display }, index) => {
    const table = display.closest('table');
    if (!table) {
      blocks.push(index);
      return;
    }
    const group = tables.get(table);
    if (group) group.push(index);
    else tables.set(table, [index]);
  });
  const pick = <T>(items: T[], indexes: number[]): T[] => indexes.flatMap((index) => items[index] ?? []);
  const blockFormulas = pick(formulas, blocks);
  const room = blockFormulas.map(({ display }) => display.getBoundingClientRect().width);
  refineZoom(blockFormulas, room, pick(natural, blocks));
  for (const [table, group] of tables) fitTable(table, pick(formulas, group), pick(natural, group));
}

/**
 * Zoom is not perfectly linear for KaTeX output, so a few refinement steps converge on
 * each formula's fixed target width, starting from its unscaled `natural` width.
 */
function refineZoom(formulas: DisplayFormula[], targets: number[], natural: number[]): void {
  let widths = natural;
  for (let step = 0; step < MAX_MATH_FIT_STEPS; step++) {
    let scaled = false;
    formulas.forEach(({ formula }, index) => {
      const target = targets[index] ?? 0;
      const width = widths[index] ?? 0;
      if (target <= 0 || width <= target + MATH_FIT_TOLERANCE_PX) return;
      const current = parseFloat(formula.style.zoom) || 1;
      formula.style.zoom = String(current * (target / width) * MATH_FIT_MARGIN);
      scaled = true;
    });
    if (!scaled) break;
    widths = formulaWidths(formulas);
  }
}

/**
 * A table only needs its math scaled when it cannot fit its container. Search for the
 * largest width cap that lets it fit, scaling only the formulas wider than the cap, so
 * the overflow is shared between them and narrow formulas keep their size. Table width
 * grows with the cap and the container's width does not depend on the table, so the
 * search cannot feed back. If the table overflows even with its math almost gone, the
 * math is not what is in the way, so it keeps its natural size.
 */
function fitTable(table: HTMLTableElement, formulas: DisplayFormula[], natural: number[]): void {
  const container = table.parentElement;
  if (!container) return;
  const limit = container.clientWidth - horizontalPadding(container) + MATH_FIT_TOLERANCE_PX;
  const fitsWithCap = (cap: number): boolean => {
    formulas.forEach(({ formula }, index) => {
      const width = natural[index] ?? 0;
      formula.style.zoom = width > cap ? String((cap / width) * MATH_FIT_MARGIN) : '';
    });
    return table.getBoundingClientRect().width <= limit;
  };
  const widest = Math.max(0, ...natural);
  if (widest === 0 || fitsWithCap(widest)) return;
  let fits = widest / 2 ** TABLE_FIT_STEPS;
  if (!fitsWithCap(fits)) {
    fitsWithCap(widest);
    return;
  }
  let overflows = widest;
  for (let step = 0; step < TABLE_FIT_STEPS; step++) {
    const cap = (fits + overflows) / 2;
    if (fitsWithCap(cap)) fits = cap;
    else overflows = cap;
  }
  fitsWithCap(fits);
}

function applyTheme(): void {
  const root = document.documentElement;
  if (settings.theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = settings.theme;
  syncThemeChrome();
  saveSettings(localStorage, settings);
}

/**
 * Matches the browser and installed-app title bar (`theme-color`) to a manual theme's page
 * background, or restores the per-scheme colours for System, and shows the theme on the toggle.
 */
function syncThemeChrome(): void {
  const background = getComputedStyle(document.body).backgroundColor;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    // The head script keeps the original (System) colour here before overriding it.
    const system = (meta.dataset.system ??= meta.content);
    meta.content = settings.theme === 'system' ? system : background;
  }
  const toggle = byId('theme-toggle');
  const current = THEME_LABELS[settings.theme];
  const next = THEME_LABELS[nextTheme()];
  toggle.dataset.pref = settings.theme;
  toggle.setAttribute('aria-label', `Theme: ${current}, switch to ${next}`);
  toggle.title = `Theme: ${current} — switch to ${next}`;
}

const THEME_ORDER: readonly ThemePreference[] = ['system', 'light', 'dark'];
const THEME_LABELS: Record<ThemePreference, string> = { system: 'System', light: 'Light', dark: 'Dark' };

/** The footer toggle cycles System → Light → Dark → System. */
function nextTheme(): ThemePreference {
  return THEME_ORDER[(THEME_ORDER.indexOf(settings.theme) + 1) % THEME_ORDER.length]!;
}

const wideLayout = window.matchMedia('(min-width: 900px)');
const touchLayout = window.matchMedia('(pointer: coarse)');

/**
 * Wide screens: the formatting toolbar sits in the topbar row, so hiding it in Read mode moves
 * nothing. Touch screens: just above the status bar, so it rests on the on-screen keyboard.
 * Otherwise: its own row under the topbar.
 */
function placeToolbar(): void {
  const bar = byId('format-toolbar');
  const topbar = document.querySelector<HTMLElement>('.topbar')!;
  if (wideLayout.matches) topbar.insertBefore(bar, topbar.querySelector('.controls'));
  else if (touchLayout.matches) document.querySelector<HTMLElement>('.statusbar')!.before(bar);
  else topbar.after(bar);
}

/** App-wide shortcuts for the Settings list, as CodeMirror key specs (alternatives in order). */
const GLOBAL_SHORTCUTS: readonly { label: string; keys: string[] }[] = [
  { label: 'Write / Read', keys: ['Mod-e'] },
  { label: 'Formatted / Raw', keys: ['Mod-Shift-e'] },
  { label: 'Save', keys: ['Mod-s'] },
  { label: 'Move to disk / Save as…', keys: ['Mod-Shift-s'] },
  { label: 'Open file', keys: ['Mod-o'] },
  { label: 'File menu', keys: ['Mod-Shift-o'] },
  { label: 'Select the whole document', keys: ['Mod-a'] },
  { label: 'New draft', keys: ['Alt-Shift-n'] },
  { label: 'Find', keys: ['Mod-f'] },
  { label: 'Replace', keys: [IS_MAC ? 'Mod-Alt-f' : 'Mod-h'] },
  { label: 'Next match', keys: ['Mod-g', 'F3'] },
  { label: 'Previous match', keys: ['Mod-Shift-g', 'Shift-F3'] },
  { label: 'Close find', keys: ['Escape'] },
  { label: 'Match case / whole word / regex (in find)', keys: ['Alt-c', 'Alt-w', 'Alt-r'] },
  { label: 'Continue or end a list (Smart Lists)', keys: ['Enter'] },
  { label: 'Plain line break in a list (Smart Lists)', keys: ['Shift-Enter'] },
  { label: 'Nest / un-nest list item (Smart Lists)', keys: ['Tab', 'Shift-Tab'] },
];

/** Fills the Keyboard Shortcuts dialog from the global shortcuts and `FORMAT_COMMANDS`. */
function renderShortcuts(): void {
  const rows = [...GLOBAL_SHORTCUTS, ...FORMAT_COMMANDS.map((c) => ({ label: c.label, keys: [c.keys] }))];
  byId('shortcut-list').replaceChildren(
    ...rows.flatMap(({ label, keys }) => {
      const term = document.createElement('dt');
      term.textContent = label;
      const detail = document.createElement('dd');
      keys.forEach((key, index) => {
        const kbd = document.createElement('kbd');
        kbd.textContent = shortcutLabel(key, IS_MAC);
        detail.append(...(index > 0 ? [' / ', kbd] : [kbd]));
      });
      return [term, detail];
    }),
  );
}

// ── File details popover ──────────────────────────────────────────────────────

/** Above this many drafts plus folder files, the file menu shows its filter field. */
const FILTER_THRESHOLD = 8;
/** Folders collapsed by hand while a filter (which expands every match's folders) is active. */
const filterCollapsed = new Set<string>();
/** What the folder list last drew; an identical rescan skips the re-render. */
let folderListKey: string | null = null;

function refreshPopover(): void {
  const synced = doc.kind === 'file' && !fileDirty() && saveState !== 'dirty';
  byId('location-text').textContent =
    doc.kind === 'draft' ? 'Browser draft' : `${synced ? 'Synced' : 'Linked'} with “${doc.handle.name}” on disk${synced ? ' ✓' : ''}`;
  byId('close-file').hidden = doc.kind !== 'file';
  renderSaveError();
  const reopenRow = byId('reopen-row');
  reopenRow.hidden = pendingReopen === null || doc.kind === 'file';
  if (pendingReopen) byId('reopen-text').textContent = `Last file: “${pendingReopen.name}”`;
  const changeLocationButton = byId<HTMLButtonElement>('change-location');
  changeLocationButton.hidden = !supportsFileAccess;
  changeLocationButton.textContent = doc.kind === 'file' ? 'Save As…' : 'Move to Disk…';
  changeLocationButton.disabled = doc.kind === 'draft' && !isDraftDirty() && editor.text === '';
  changeLocationButton.title = changeLocationButton.disabled
    ? 'Type something first'
    : doc.kind === 'file'
      ? 'Save to a new file; edits then save there'
      : 'Save as a file on disk; the browser draft becomes that file';
  renderDrafts();
  renderFolder();
  void scanFolder();
}

/** While a save is failing, the file menu says so and offers the fix. */
function renderSaveError(): void {
  const row = byId('save-error-row');
  row.hidden = saveState !== 'error';
  if (row.hidden) return;
  byId('save-error-text').textContent = saveError ?? 'Save failed';
  byId('save-retry').textContent = doc.kind === 'file' && saveError === PERMISSION_DENIED ? 'Allow Writing' : 'Retry';
}

function filterQuery(): string {
  return byId('filter-section').hidden ? '' : byId<HTMLInputElement>('file-filter').value;
}

function updateFilterVisibility(): void {
  const section = byId('filter-section');
  const show = store.list().length + (folder?.files?.length ?? 0) > FILTER_THRESHOLD;
  if (show === !section.hidden) return;
  section.hidden = !show;
  if (!show) byId<HTMLInputElement>('file-filter').value = '';
}

function renderDrafts(): void {
  updateFilterVisibility();
  const query = filterQuery();
  renderList(
    byId('draft-list'),
    store
      .list()
      .filter((draft) => matchesQuery(draft.name, query))
      .map((draft) => draftRow(draft)),
  );
  renderFilterEmpty();
}

function renderFilterEmpty(): void {
  const query = filterQuery().trim();
  const empty = byId('filter-empty');
  empty.hidden = query === '' || popover.querySelector('.draft-item') !== null;
  if (!empty.hidden) empty.textContent = `No drafts or files match “${query}”`;
}

const DELETE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>';

function draftRow(draft: DraftMeta): HTMLLIElement {
  const item = menuItem({
    key: draft.id,
    label: draft.name,
    detail: timeAgo(draft.updatedAt),
    current: doc.kind === 'draft' && doc.id === draft.id,
    choose: () => {
      void switchDraft(draft.id);
    },
  });
  item.className = 'draft-row';
  const button = item.querySelector<HTMLButtonElement>('.draft-item')!;
  button.setAttribute('aria-keyshortcuts', 'Delete F2');
  // The first line tells similar drafts apart; read (and decode) it only when hovered.
  button.addEventListener('pointerenter', () => (button.title = draftPreview(draft.id)), { once: true });
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'draft-delete';
  del.tabIndex = -1;
  del.title = 'Delete draft (Delete)';
  del.setAttribute('aria-label', `Delete “${draft.name}”`);
  del.innerHTML = DELETE_ICON;
  del.addEventListener('click', () => deleteDraft(draft.id));
  item.append(del);
  return item;
}

function draftPreview(id: string): string {
  const line = store
    .read(id)
    .split('\n', 20)
    .find((l) => l.trim() !== '')
    ?.trim();
  if (line === undefined) return 'Empty draft';
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

interface MenuItemOptions {
  /** Identifies the row across re-renders (draft id or folder path), for keeping focus. */
  key: string;
  label: string;
  detail: string;
  current: boolean;
  choose: () => void;
}

/** A row in the draft or folder list; choosing it closes the menu. */
function menuItem({ key, label, detail, current, choose }: MenuItemOptions): HTMLLIElement {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'draft-item';
  button.dataset.key = key;
  if (current) button.ariaCurrent = 'true';
  const name = document.createElement('span');
  name.className = 'draft-item-name';
  name.textContent = label;
  button.append(name);
  if (detail !== '') {
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.textContent = detail;
    button.append(meta);
  }
  button.addEventListener('click', () => {
    popover.hidePopover();
    choose();
  });
  item.append(button);
  return item;
}

/** The focusable rows of a draft or folder list (not their delete buttons), in order. */
function listRows(list: HTMLElement): HTMLElement[] {
  return [...list.querySelectorAll<HTMLElement>('[data-key]')];
}

/**
 * Replaces a list's rows, keeping keyboard focus on the same row (by key, else the row now at
 * its position) so re-renders and rescans never drop focus to the page. Only one row is a tab
 * stop: the focused, else the current, else the first.
 */
function renderList(list: HTMLElement, items: HTMLElement[]): void {
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && list.contains(active) ? active : null;
  const focusedRow = focused?.closest('li')?.querySelector<HTMLElement>('[data-key]') ?? null;
  const onDelete = focused?.classList.contains('draft-delete') === true;
  const index = focusedRow ? listRows(list).indexOf(focusedRow) : -1;
  list.replaceChildren(...items);
  const rows = listRows(list);
  let target: HTMLElement | undefined;
  if (focusedRow) {
    target = rows.find((row) => row.dataset.key === focusedRow.dataset.key) ?? rows[Math.min(index, rows.length - 1)];
  }
  const stop = target ?? rows.find((row) => row.ariaCurrent === 'true') ?? rows[0];
  for (const row of rows) row.tabIndex = row === stop ? 0 : -1;
  if (target) {
    (onDelete ? (target.parentElement?.querySelector<HTMLElement>('.draft-delete') ?? target) : target).focus();
  } else {
    list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }
}

function renderFolder(): void {
  updateFilterVisibility();
  byId('folder-section').hidden = folder === null;
  if (!folder) {
    folderListKey = null;
    return;
  }
  const { files, needsPermission, currentPath } = folder;
  byId('folder-name').textContent = folder.handle.name;
  byId('new-folder-file').hidden = needsPermission;
  byId('folder-allow').hidden = !needsPermission;
  const hint = byId('folder-hint');
  hint.textContent = folderHint(folder);
  hint.hidden = hint.textContent === '';
  const query = filterQuery();
  let listing: { files: readonly FolderEntry[]; expanded: ReadonlySet<string> } = { files: files ?? [], expanded: folder.expanded };
  if (query.trim() !== '') {
    const filtered = filterFolder(files ?? [], query);
    for (const path of filterCollapsed) filtered.expanded.delete(path);
    listing = filtered;
  }
  const rows = needsPermission ? [] : folderRows(listing.files, listing.expanded);
  const current = doc.kind === 'file' ? currentPath : null;
  const key = [
    current ?? '',
    ...rows.map((row) => (row.kind === 'folder' ? `${row.path}/${row.expanded ? '-' : '+'}` : row.entry.path)),
  ].join('\n');
  if (key !== folderListKey) {
    folderListKey = key;
    renderList(
      byId('folder-list'),
      rows.map((row) => {
        if (row.kind === 'folder') return folderHeading(row);
        const item = menuItem({
          key: row.entry.path,
          label: row.name,
          detail: '',
          current: row.entry.path === current,
          choose: () => {
            void openHandle(row.entry.handle);
          },
        });
        item.style.setProperty('--depth', String(row.depth));
        return item;
      }),
    );
  }
  renderFilterEmpty();
}

const CHEVRON_ICON = '<svg class="folder-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>';
const FOLDER_ICON =
  '<svg class="folder-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></svg>';

function folderHeading(row: FolderRow): HTMLLIElement {
  const item = document.createElement('li');
  item.style.setProperty('--depth', String(row.depth));
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'folder-dir';
  button.ariaExpanded = String(row.expanded);
  button.dataset.key = row.path;
  button.innerHTML = CHEVRON_ICON + FOLDER_ICON;
  const label = document.createElement('span');
  label.className = 'folder-dir-name';
  label.textContent = row.name;
  button.append(label);
  button.addEventListener('click', () => toggleFolder(row.path));
  item.append(button);
  return item;
}

function toggleFolder(path: string): void {
  if (!folder) return;
  // While filtering, every match's folders start expanded; collapsing is tracked separately.
  const expanded = filterQuery().trim() === '' ? folder.expanded : null;
  if (expanded) {
    if (!expanded.delete(path)) expanded.add(path);
  } else if (!filterCollapsed.delete(path)) {
    filterCollapsed.add(path);
  }
  renderFolder();
}

/**
 * Keyboard navigation in the draft and folder lists: ↑/↓/Home/End move between rows, →/←
 * expand and collapse folders (or step to a draft's delete button and back), Delete removes
 * a draft and F2 renames it in place.
 */
function onListKeydown(event: KeyboardEvent): void {
  const list = event.currentTarget;
  const target = event.target;
  if (!(list instanceof HTMLElement) || !(target instanceof HTMLElement) || target instanceof HTMLInputElement) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const rows = listRows(list);
  const row = target.closest('li')?.querySelector<HTMLElement>('[data-key]');
  const key = row?.dataset.key;
  if (!row || key === undefined) return;
  const index = rows.indexOf(row);
  const isDraft = list.id === 'draft-list';
  const isFolder = row.classList.contains('folder-dir');
  const onDelete = target.classList.contains('draft-delete');
  let next: HTMLElement | null | undefined;
  switch (event.key) {
    case 'ArrowDown':
      next = rows[Math.min(index + 1, rows.length - 1)];
      break;
    case 'ArrowUp':
      next = rows[Math.max(index - 1, 0)];
      break;
    case 'Home':
      next = rows[0];
      break;
    case 'End':
      next = rows.at(-1);
      break;
    case 'ArrowRight':
      if (isFolder && row.ariaExpanded === 'false') toggleFolder(key);
      else if (isFolder) next = rows[index + 1]?.dataset.key?.startsWith(`${key}/`) ? rows[index + 1] : null;
      else if (isDraft && !onDelete) next = row.parentElement?.querySelector<HTMLElement>('.draft-delete');
      break;
    case 'ArrowLeft':
      if (onDelete) next = row;
      else if (isFolder && row.ariaExpanded === 'true') toggleFolder(key);
      else if (!isDraft) next = rows.find((r) => r.dataset.key === key.slice(0, Math.max(0, key.lastIndexOf('/'))));
      break;
    case 'Delete':
    case 'Backspace':
      if (!isDraft) return;
      deleteDraft(key);
      break;
    case 'F2':
      if (!isDraft) return;
      renameDraftInline(row, key);
      break;
    default:
      return;
  }
  event.preventDefault();
  next?.focus();
}

/** F2 on a draft row: edit its name in place. Enter or leaving the field saves, Escape cancels. */
function renameDraftInline(row: HTMLElement, id: string): void {
  const draft = store.get(id);
  const item = row.closest('li');
  if (!draft || !item) return;
  const input = document.createElement('input');
  input.className = 'input draft-rename';
  input.value = draft.name;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', `Rename “${draft.name}”`);
  for (const child of item.children) (child as HTMLElement).hidden = true;
  item.prepend(input);
  input.focus();
  selectBaseName(input);
  let done = false;
  const finish = (save: boolean): void => {
    if (done) return;
    if (save) {
      const problem = renameDraft(id, keepExtension(input.value.trim(), draft.name));
      if (problem !== null) {
        input.setCustomValidity(problem);
        input.reportValidity();
        return;
      }
    }
    done = true;
    refreshPopover();
  };
  input.addEventListener('input', () => input.setCustomValidity(''));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      // Cancel the rename only; the menu stays open.
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(filenameProblem(input.value.trim()) === null));
}

/** Filter field: Enter opens the first match, ↓ moves into the lists. */
function onFilterKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault();
    popover.querySelector<HTMLElement>('.draft-item')?.click();
  } else if (event.key === 'ArrowDown') {
    const first = popover.querySelector<HTMLElement>('[data-key]');
    if (!first) return;
    event.preventDefault();
    first.focus();
  }
}

function folderHint({ files, needsPermission, truncated }: OpenFolder): string {
  if (needsPermission) return 'The browser needs permission to show this folder again.';
  if (files === null) return 'Reading folder…';
  if (files.length === 0) return 'No Markdown files in this folder.';
  return truncated ? `Showing the first ${MAX_FOLDER_FILES} Markdown files.` : '';
}

/** Menus never get shorter than this to stay clear of a toast. */
const MIN_MENU_HEIGHT = 200;
const MAX_MENU_HEIGHT = 640;
const MAX_SETTINGS_HEIGHT = 720;

/** How far down a menu spanning `left` to `right` may reach: the app's bottom edge, or the toasts if they are in the way. */
function menuFloor(left: number, right: number): number {
  const bottom = document.querySelector('.app')!.getBoundingClientRect().bottom - 8;
  const toasts = byId('toast');
  if (!toasts.matches(':popover-open')) return bottom;
  const box = toasts.getBoundingClientRect();
  return box.left < right && box.right > left ? Math.min(bottom, box.top - 8) : bottom;
}

function positionPopover(): void {
  const area = byId('file-area').getBoundingClientRect();
  const width = popover.offsetWidth || 320;
  const left = Math.max(8, Math.min(area.left, window.innerWidth - width - 8));
  const top = Math.round(area.bottom + 10);
  const room = menuFloor(left, left + width) - top;
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${top}px`;
  popover.style.maxHeight = `${Math.round(Math.min(MAX_MENU_HEIGHT, Math.max(MIN_MENU_HEIGHT, room)))}px`;
}

/** Says how much is stored, and whether the browser promised to keep it. */
async function renderStorage(): Promise<void> {
  const count = store.list().length;
  const usage = `${count} draft${count === 1 ? '' : 's'}, ${formatBytes(storageBytes(localStorage))}, saved only in this browser.`;
  byId('storage-usage').textContent = usage;
  const kept = await storageProtected();
  if (kept === null) return;
  byId('storage-usage').textContent = kept
    ? `${usage} The browser has agreed not to clear them by itself.`
    : `${usage} It may clear them if space runs low or you stay away for long, so export what matters.`;
}

function refreshSettingsPopover(): void {
  // The View setting shows what is on screen, which the shortcut may have changed for the session.
  const chosen: Record<string, string> = { ...pickText(settings), defaultView: currentView };
  for (const option of settingsPopover.querySelectorAll<HTMLElement>('[data-setting]')) {
    option.setAttribute('aria-checked', String(chosen[option.dataset.setting!] === option.dataset.value));
  }
  for (const control of settingsPopover.querySelectorAll<HTMLElement>('[data-switch]')) {
    control.setAttribute('aria-checked', String(settings[control.dataset.switch as SwitchSetting]));
  }
  void renderStorage();
  const installButton = byId<HTMLButtonElement>('install-app');
  installButton.textContent = installController.isInstalled ? 'Installed' : 'Install App';
  installButton.disabled = installController.isInstalled;
}

type SwitchSetting = 'smartLists' | 'focusMode' | 'reopenLastFile' | 'remoteImages';

function pickText({ textSize, textWidth, defaultMode }: Settings): Record<string, string> {
  return { textSize, textWidth, defaultMode };
}

/** Applies a choice from one of the Settings groups. */
function changeSetting(key: string, value: string): void {
  switch (key) {
    case 'textSize':
      settings.textSize = value as TextSize;
      applyReading();
      break;
    case 'textWidth':
      settings.textWidth = value as TextWidth;
      applyReading();
      break;
    case 'defaultView':
      settings.defaultView = value as View;
      chosenView = null;
      setView(settings.defaultView);
      break;
    case 'defaultMode':
      // Applies to documents opened from now on, never to the open one.
      settings.defaultMode = value as DefaultModePreference;
      chosenMode = null;
      break;
  }
  saveSettings(localStorage, settings);
  refreshSettingsPopover();
}

function flipSwitch(key: SwitchSetting): void {
  settings[key] = !settings[key];
  if (key === 'smartLists') editor.setSmartLists(settings.smartLists);
  else if (key === 'focusMode') editor.setFocusMode(settings.focusMode);
  else if (key === 'reopenLastFile' && settings.reopenLastFile) saveReopenDismissed(localStorage, false);
  else if (key === 'remoteImages') {
    remoteImagesFor = null;
    void refreshPreview();
  }
  saveSettings(localStorage, settings);
  refreshSettingsPopover();
}

function positionSettingsPopover(): void {
  const anchor = settingsButton.getBoundingClientRect();
  const width = settingsPopover.offsetWidth || 320;
  const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
  const above = anchor.top - 10;
  const clear = Math.min(above, menuFloor(left, left + width));
  // No room above the toast (a very short window): cover it rather than vanish.
  const bottom = clear - 8 >= MIN_MENU_HEIGHT ? clear : above;
  settingsPopover.style.maxHeight = `${Math.round(Math.min(MAX_SETTINGS_HEIGHT, Math.max(0, bottom - 8)))}px`;
  const height = settingsPopover.offsetHeight || 320;
  settingsPopover.style.left = `${Math.round(left)}px`;
  settingsPopover.style.top = `${Math.round(Math.max(8, bottom - height))}px`;
}

/** Keeps an open popover on its anchor when the window, keyboard or its own content resizes. */
function repositionOpenPopovers(): void {
  if (popover.matches(':popover-open')) positionPopover();
  if (settingsPopover.matches(':popover-open')) positionSettingsPopover();
}

/**
 * `dvh` follows the on-screen keyboard only where `interactive-widget=resizes-content` is
 * honoured (Chromium, Firefox); iOS shrinks just the visual viewport, so mirror its height.
 */
function setupViewport(): void {
  const viewport = window.visualViewport;
  const syncHeight = (): void => {
    if (!viewport) return;
    document.documentElement.style.setProperty('--app-height', `${Math.round(viewport.height * viewport.scale)}px`);
  };
  syncHeight();
  viewport?.addEventListener('resize', () => {
    syncHeight();
    repositionOpenPopovers();
  });
  window.addEventListener('resize', () => {
    updateEditorWidth();
    repositionOpenPopovers();
  });
  const observer = new ResizeObserver(() => repositionOpenPopovers());
  observer.observe(popover);
  observer.observe(settingsPopover);
  // Menus make room for toasts.
  observer.observe(byId('toast'));
}

// ── Print ─────────────────────────────────────────────────────────────────────

/**
 * Printing always shows the rendered document. When the preview is hidden (Write mode or the
 * Raw view, where CodeMirror only draws the visible lines) a print-only copy is rendered into
 * the canvas for the duration of the print. `beforeprint` is synchronous, but `renderMarkdown`
 * settles within the same task unless it still has to fetch KaTeX.
 */
function setupPrint(): void {
  let printView: HTMLElement | null = null;
  window.addEventListener('beforeprint', () => {
    if (!preview.hidden) return;
    printView?.remove();
    const view = document.createElement('article');
    view.className = 'preview print-view';
    printView = view;
    canvas.append(view);
    const source = editor.text;
    const options = { remoteImages: remoteImagesAllowed() };
    const show = (html: string): void => {
      view.innerHTML = html;
      void localImages.show(view, { doc, folder: readableFolder() });
    };
    // The browser takes the page as this handler leaves it, so nothing may be waited for. Math or
    // code colours not loaded yet follow if there is still time, and are ready for the next print.
    const now = renderMarkdownNow(source, options);
    show(now);
    void renderMarkdown(source, options).then((html) => {
      if (printView === view && html !== now) show(html);
    });
  });
  window.addEventListener('afterprint', () => {
    printView?.remove();
    printView = null;
  });
}

// ── Drag & drop ───────────────────────────────────────────────────────────────

let dragDepth = 0;

function isFileDrag(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes('Files') === true;
}

/** What a drop will do, so the overlay can say it before the user lets go. */
function dropOverlayText(event: DragEvent): string {
  const count = [...(event.dataTransfer?.items ?? [])].filter((item) => item.kind === 'file').length;
  if (count > 1) return `Drop to import ${count} files as browser drafts`;
  if (supportsFolderAccess) return 'Drop a file or folder to open it — edits save to disk';
  if (supportsFileAccess) return 'Drop to open — edits save to the file';
  return 'Drop to import as a browser draft';
}

function setupDragAndDrop(): void {
  window.addEventListener(
    'dragenter',
    (event) => {
      if (!isFileDrag(event)) return;
      dragDepth++;
      byId('drop-overlay-text').textContent = dropOverlayText(event);
      byId('drop-overlay').hidden = false;
    },
    { capture: true },
  );
  window.addEventListener(
    'dragover',
    (event) => {
      if (isFileDrag(event)) event.preventDefault();
    },
    { capture: true },
  );
  window.addEventListener(
    'dragleave',
    () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) byId('drop-overlay').hidden = true;
    },
    { capture: true },
  );
  // Capture-phase drop: CodeMirror's own drop handling must not insert the file as text.
  // Every item is read synchronously here: the DataTransfer is emptied once the event ends.
  window.addEventListener(
    'drop',
    (event) => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepth = 0;
      byId('drop-overlay').hidden = true;
      const items = [...(event.dataTransfer?.items ?? [])].filter((item) => item.kind === 'file');
      const [only] = items;
      if (!only) return;
      if (items.length === 1) {
        const isFolder = only.webkitGetAsEntry()?.isDirectory === true;
        const handlePromise = supportsFileAccess ? (only.getAsFileSystemHandle?.() ?? Promise.resolve(null)) : Promise.resolve(null);
        void openDropped(only.getAsFile(), isFolder, handlePromise);
        return;
      }
      // Several items: every Markdown file becomes a browser draft (one way, whatever the
      // browser supports); folders are left out and counted in the summary.
      const files: File[] = [];
      let folders = 0;
      for (const item of items) {
        const file = item.webkitGetAsEntry()?.isDirectory === true ? null : item.getAsFile();
        if (file) files.push(file);
        else folders++;
      }
      void importAsDrafts(files, folders);
    },
    { capture: true },
  );
}

async function openDropped(
  file: File | null,
  isFolder: boolean,
  handlePromise: Promise<FileSystemHandle | null>,
): Promise<void> {
  const handle = await handlePromise.catch(() => null);
  if (isDirectoryHandle(handle)) {
    await openFolder(handle);
    return;
  }
  if (isFolder) {
    notify(
      supportsFolderAccess
        ? `Could not open the folder “${file?.name ?? ''}”`
        : 'This browser can’t open folders — drop Markdown files instead',
    );
    return;
  }
  if (!file) return;
  if (!isMarkdownName(file.name)) {
    notify(`“${file.name}” isn’t a Markdown or text file`);
    return;
  }
  if (isFileHandle(handle)) await openHandle(handle);
  else await importAsDrafts([file]);
}

// ── Wiring ────────────────────────────────────────────────────────────────────

function setupTitle(): void {
  byId('title-button').addEventListener('click', editTitle);
  byId('rename-document').addEventListener('click', editTitle);
  const input = byId<HTMLInputElement>('title-input');
  input.addEventListener('input', () => input.setCustomValidity(''));
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      saveTitle(false);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      endTitleEdit();
      byId('title-button').focus();
    }
  });
  // Switching to another window is not leaving the field.
  input.addEventListener('blur', () => {
    if (document.hasFocus()) saveTitle(true);
  });
}

function modalOpen(): boolean {
  return document.querySelector('dialog[open]') !== null;
}

function setupChrome(): void {
  for (const option of document.querySelectorAll<HTMLElement>('[data-mode-option]')) {
    option.addEventListener('click', () => chooseMode(option.dataset.modeOption as Mode));
    option.title = `${option.textContent} (${shortcutLabel('Mod-e', IS_MAC)} switches)`;
  }
  const rawChip = byId('raw-chip');
  rawChip.title = `Back to Formatted (${shortcutLabel('Mod-Shift-e', IS_MAC)})`;
  rawChip.setAttribute('aria-label', 'Raw view, switch to Formatted');
  // Back for good, also when Raw came from the View setting.
  rawChip.addEventListener('click', () => {
    changeSetting('defaultView', 'formatted');
    // The button is gone now; focus goes on in the document.
    focusDocument();
  });
  byId('file-button').title = `Files (${shortcutLabel('Mod-Shift-o', IS_MAC)})`;
  const findButton = byId('find-button');
  findButton.title = `Find (${shortcutLabel('Mod-f', IS_MAC)})`;
  findButton.addEventListener('click', () => {
    if (preview.hidden) editor.openFind();
    else previewFind.open();
  });
  byId('empty-open').addEventListener('click', () => void importFile());
  setupTitle();
  setupOutline();
  byId('theme-toggle').addEventListener('click', () => {
    settings.theme = nextTheme();
    applyTheme();
  });
  // Built on hover, so "last saved" is current when read.
  byId('file-status').addEventListener('pointerenter', (event) => {
    (event.currentTarget as HTMLElement).title = statusTooltip();
  });
  placeToolbar();
  wideLayout.addEventListener('change', placeToolbar);
  touchLayout.addEventListener('change', placeToolbar);
  for (const group of settingsPopover.querySelectorAll<HTMLElement>('[role="radiogroup"]')) radioGroup(group);
  renderShortcuts();

  popover.addEventListener('toggle', (event: ToggleEvent) => {
    if (event.newState !== 'open') {
      // Opened by a shortcut, the menu has no invoker to hand focus back to.
      const active = document.activeElement;
      if ((active === null || active === document.body) && currentMode === 'write') editor.focus();
      return;
    }
    byId<HTMLInputElement>('file-filter').value = '';
    filterCollapsed.clear();
    refreshPopover();
    positionPopover();
    popover.querySelector<HTMLElement>('[aria-current="true"]')?.focus();
  });
  const filter = byId<HTMLInputElement>('file-filter');
  filter.addEventListener('input', () => {
    filterCollapsed.clear();
    renderDrafts();
    renderFolder();
  });
  filter.addEventListener('keydown', onFilterKeydown);
  byId('draft-list').addEventListener('keydown', onListKeydown);
  byId('folder-list').addEventListener('keydown', onListKeydown);
  // Tabbing back into a list lands on the row last used.
  for (const list of [byId('draft-list'), byId('folder-list')]) {
    list.addEventListener('focusin', (event) => {
      const row = event.target instanceof HTMLElement ? event.target.closest('li')?.querySelector<HTMLElement>('[data-key]') : null;
      if (!row) return;
      for (const other of listRows(list)) other.tabIndex = other === row ? 0 : -1;
    });
  }
  byId('save-retry').addEventListener('click', () => {
    // Allowing writing needs this click's user activation, so it is requested right here.
    if (doc.kind === 'file') void grantAndSave();
    else saveNow();
  });
  byId('reopen-file').addEventListener('click', () => {
    popover.hidePopover();
    void reopenRemembered();
  });
  byId('loading-cancel').addEventListener('click', () => {
    supersedeLoads();
    if (currentMode === 'write') editor.focus();
  });

  byId('change-location').addEventListener('click', () => {
    popover.hidePopover();
    void changeLocation();
  });
  byId('close-file').addEventListener('click', () => {
    popover.hidePopover();
    void closeFile();
  });
  byId('new-draft').addEventListener('click', () => {
    popover.hidePopover();
    void newDraft();
  });
  const exportButton = byId('export-file');
  exportButton.textContent = supportsFileAccess ? 'Save a Copy…' : 'Download';
  exportButton.title = 'Save a separate copy; the open document stays where it is';
  exportButton.addEventListener('click', () => {
    popover.hidePopover();
    void exportFile();
  });
  byId('import-file').addEventListener('click', () => {
    const pending = importFile();
    popover.hidePopover();
    void pending;
  });
  byId('open-folder').hidden = !supportsFolderAccess;
  byId('import-file').title = `Open a file (${shortcutLabel('Mod-o', IS_MAC)}), or drop it onto the window`;
  byId('open-folder').addEventListener('click', () => {
    const pending = chooseFolder();
    popover.hidePopover();
    void pending;
  });
  byId('new-folder-file').addEventListener('click', () => {
    const pending = newFolderFile();
    popover.hidePopover();
    void pending;
  });
  byId('close-folder').addEventListener('click', () => closeFolder());
  byId('folder-allow').addEventListener('click', () => {
    void allowFolderAccess();
  });
  byId('export-drafts').addEventListener('click', exportDrafts);
  const shortcuts = byId<HTMLDialogElement>('shortcuts-dialog');
  byId('show-shortcuts').addEventListener('click', () => {
    settingsPopover.hidePopover();
    shortcuts.showModal();
  });
  shortcuts.addEventListener('click', (event) => {
    // A click on the backdrop lands on the dialog element itself.
    if (event.target === shortcuts) shortcuts.close();
  });
  byId('clear-browser').addEventListener('click', () => {
    settingsPopover.hidePopover();
    void clearBrowser();
  });

  settingsPopover.addEventListener('toggle', (event: ToggleEvent) => {
    if (event.newState !== 'open') return;
    refreshSettingsPopover();
    positionSettingsPopover();
  });
  for (const option of settingsPopover.querySelectorAll<HTMLElement>('[data-setting]')) {
    option.addEventListener('click', () => changeSetting(option.dataset.setting!, option.dataset.value!));
  }
  for (const control of settingsPopover.querySelectorAll<HTMLElement>('[data-switch]')) {
    control.addEventListener('click', () => flipSwitch(control.dataset.switch as SwitchSetting));
  }
  byId('install-app').addEventListener('click', () => {
    installBanner.hidden = true;
    const resultPromise = installController.promptInstall();
    settingsPopover.hidePopover();
    void resultPromise.then((outcome) => {
      if (outcome === 'unavailable') {
        notify(
          installController.isInstalled
            ? 'DraftPane is already installed as an app'
            : 'Use your browser’s “Install” or “Add to Home Screen” menu to install DraftPane',
        );
      }
    });
  });
  byId('install-accept').addEventListener('click', () => {
    installBanner.hidden = true;
    void installController.promptInstall();
  });
  byId('install-dismiss').addEventListener('click', () => {
    installBanner.hidden = true;
    installController.dismissPrompt();
  });

  window.addEventListener(
    'keydown',
    (event) => {
      if (event.isComposing) return;
      const key = event.key.toLowerCase();
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.shiftKey && !event.altKey && key === 'e') {
        event.preventDefault();
        if (!event.repeat) chooseView(currentView === 'raw' ? 'formatted' : 'raw');
        return;
      }
      // Document shortcuts; none fire over the confirm dialog or on key repeat.
      const blocked = event.repeat || modalOpen();
      if (!mod && event.altKey && event.shiftKey && event.code === 'KeyN') {
        event.preventDefault();
        if (!blocked) void newDraft();
        return;
      }
      if (mod && event.shiftKey && !event.altKey && (key === 's' || key === 'o')) {
        event.preventDefault();
        if (blocked) return;
        if (key === 'o') {
          // Quick switch: the file menu opens focused on the current row.
          popover.togglePopover();
        } else if (supportsFileAccess) {
          popover.hidePopover();
          void changeLocation();
        } else {
          void exportFile();
        }
        return;
      }
      if (!mod || event.altKey || event.shiftKey) return;
      if (key === 's') {
        event.preventDefault();
        saveNow();
      } else if (key === 'e') {
        event.preventDefault();
        toggleMode();
      } else if (key === 'o') {
        event.preventDefault();
        if (blocked) return;
        popover.hidePopover();
        void importFile();
      } else if (key === 'a' && !(event.target instanceof HTMLInputElement) && !modalOpen()) {
        // Select the document only, never the surrounding chrome.
        event.preventDefault();
        if (preview.hidden) editor.selectAll();
        else window.getSelection()?.selectAllChildren(preview);
      }
    },
    { capture: true },
  );

  // Find shortcuts work wherever focus is. In the rendered preview (Read + Formatted) they
  // search the page, find only: the replace shortcut opens find there.
  window.addEventListener(
    'keydown',
    (event) => {
      if (modalOpen()) return;
      const shortcut = findShortcut(event, IS_MAC);
      if (!shortcut) return;
      event.preventDefault();
      if (!preview.hidden) {
        if (shortcut === 'next' || shortcut === 'previous') previewFind.step(shortcut === 'next' ? 1 : -1);
        else previewFind.open();
      } else if (shortcut === 'find') editor.openFind();
      else if (shortcut === 'replace') editor.openFind(true);
      else editor.findStep(shortcut === 'next' ? 1 : -1);
    },
    { capture: true },
  );

  // Escape dismisses the newest toast when nothing else has a use for it: open menus and dialogs
  // close first, and it never discards an Undo while someone is typing.
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || modalOpen()) return;
    if (document.querySelector('.popover:popover-open')) return;
    if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target instanceof HTMLInputElement)) return;
    if (dismissLatestToast()) event.preventDefault();
  });

  window.addEventListener('beforeunload', (event) => {
    if (clearingBrowser) return;
    if (doc.kind === 'draft') {
      flushDraft();
      return;
    }
    saveDiskSoon.cancel();
    if (fileDirty()) {
      event.preventDefault();
      void saveDisk();
    }
  });

  window.addEventListener('pagehide', () => {
    if (clearingBrowser) return;
    if (doc.kind === 'draft') flushDraft();
  });

  // Fallback external-change check when FileSystemObserver is unavailable (or failed to start).
  window.addEventListener('focus', () => {
    if (!watcherActive) void checkExternal();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') offerInstall();
    if (!watcherActive && document.visibilityState === 'visible') void checkExternal();
  });

  setupViewport();
  setupPrint();
  setupPreview();
  void document.fonts.ready.then(() => updateEditorWidth());
  document.fonts.addEventListener('loadingdone', () => updateEditorWidth());

  setupDragAndDrop();
}

async function restoreFileFromLastSession(): Promise<void> {
  if (!supportsFileAccess || launchedFromFile || !settings.reopenLastFile) return;
  const remembered = await recallFile();
  if (!remembered || launchedFromFile || !settings.reopenLastFile) return;
  const { handle, name } = remembered;
  if (!isMarkdownName(handle.name)) {
    await forgetFile();
    notify(`“${handle.name}” isn’t a Markdown or text file`);
    return;
  }
  const permitted = await ensureWritePermission(handle, false);
  if (launchedFromFile) return;
  if (permitted) {
    await openHandle(handle, name);
    return;
  }
  pendingReopen = remembered;
  if (popover.matches(':popover-open')) refreshPopover();
  if (loadReopenDismissed(localStorage)) return;
  notify(
    `“${name}” was open — the browser needs permission to reopen it`,
    { label: 'Reopen', run: () => void reopenRemembered() },
    { onDismiss: () => saveReopenDismissed(localStorage, true) },
  );
}

async function restoreFolderFromLastSession(): Promise<void> {
  if (!supportsFolderAccess) return;
  const handle = await recallFolder();
  if (!handle || folder) return;
  const permitted = await ensureWritePermission(handle, false);
  if (folder) return;
  folder = { handle, files: null, truncated: false, currentPath: null, expanded: new Set(), needsPermission: !permitted };
  refreshLocalImages();
  if (popover.matches(':popover-open')) refreshPopover();
}

// ── Moving to the new address ─────────────────────────────────────────────────

const NEW_HOST = new URL(NEW_ORIGIN).host;
const OLD_HOST = new URL(OLD_ORIGIN).host;

type MoveStep = MoveOffer | 'export' | 'moving' | 'stalled' | 'blocked' | 'failed';
const MOVE_TEXT: Record<MoveStep, { title: string; detail: string; action: string }> = {
  ask: { title: `DraftPane is moving to ${NEW_HOST}.`, detail: 'Please move your drafts and settings as soon as you can.', action: 'Move My Drafts' },
  changed: { title: `DraftPane has moved to ${NEW_HOST}.`, detail: 'You have edited drafts here since you moved them, so please move them again.', action: 'Move My Drafts' },
  link: { title: `DraftPane is moving to ${NEW_HOST}.`, detail: 'Please use the new address from now on.', action: `Open ${NEW_HOST}` },
  done: { title: `Your drafts are on ${NEW_HOST}.`, detail: 'Please use the new address from now on.', action: `Open ${NEW_HOST}` },
  export: { title: `DraftPane is moving to ${NEW_HOST}.`, detail: 'Please export your drafts here, then open them there.', action: 'Export All Drafts' },
  moving: { title: 'Moving your drafts…', detail: 'Keep this tab open.', action: 'Moving…' },
  stalled: {
    title: `${NEW_HOST} hasn’t answered.`,
    detail: 'Your drafts are still here. Try again, or use Export All Drafts in Settings.',
    action: 'Try Again',
  },
  blocked: { title: 'Your browser blocked the new tab.', detail: 'Allow pop-ups for this site, then try again.', action: 'Try Again' },
  failed: { title: 'Your drafts couldn’t be moved.', detail: '', action: 'Try Again' },
};
const MOVE_FAILURES: Record<MoveFailure, string> = {
  full: `There isn’t enough browser storage for them on ${NEW_HOST}. Nothing was moved.`,
  invalid: 'Reload both tabs and try again. Nothing was moved.',
  unknown: 'Nothing was moved, and they are still here.',
};

/** Steps that say when the old address closes; the others explain a move in progress or a problem. */
const DATED_STEPS: ReadonlySet<MoveStep> = new Set<MoveStep>(['ask', 'changed', 'link', 'done', 'export']);

/** How often an open tab checks whether the banner's countdown has moved on. */
const MOVE_REFRESH_MS = 60_000;

const moveBanner = byId('move-banner');
let moveState = loadMoveState(localStorage);
/** What a move in this session is doing, or how it went wrong; null shows the standing offer. */
let moveStep: Extract<MoveStep, 'moving' | 'stalled' | 'blocked' | 'failed'> | null = null;
let moveFailure: MoveFailure = 'unknown';
/** Drafts the last move left behind because their stored text is damaged. */
let damagedDrafts = 0;
let moveSender: MoveSender | null = null;

/** The banner's current step, or null to hide it. */
function currentMoveStep(): MoveStep | null {
  if (moveStep) return moveStep;
  const { movedAt } = moveState;
  const drafts = store.list();
  const offer = moveOffer({
    state: moveState,
    now: Date.now(),
    changed: movedAt !== null && drafts.some((d) => d.updatedAt > movedAt && !isBlankDraft(d.id)),
    worthMoving: !isDefaultSettings(settings) || drafts.some((d) => !isBlankDraft(d.id)),
  });
  // An iOS Home Screen app opens other sites in a view with storage of its own, so a move would miss.
  const homeScreenApp = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return homeScreenApp && (offer === 'ask' || offer === 'changed') ? 'export' : offer;
}

function refreshMoveBanner(): void {
  if (!moveSender) return;
  const step = currentMoveStep();
  const hadFocus = moveBanner.contains(document.activeElement);
  moveBanner.hidden = step === null;
  if (step === null) {
    if (hadFocus) byId('file-button').focus();
    return;
  }
  const { title, detail, action } = MOVE_TEXT[step];
  const left = damagedDrafts === 1 ? '1 draft here is damaged and wasn’t moved.' : `${damagedDrafts} drafts here are damaged and weren’t moved.`;
  const parts = [step === 'failed' ? MOVE_FAILURES[moveFailure] : detail];
  if (DATED_STEPS.has(step)) parts.unshift(closingNotice(Date.now()));
  if (step === 'done' && damagedDrafts > 0) parts.unshift(left);
  const message = parts.join(' ');
  const detailText = byId('move-detail');
  // Runs on every autosave: nothing to redraw (or announce again) until the step or the day changes.
  if (moveBanner.dataset.state === step && detailText.textContent === message) return;
  moveBanner.dataset.state = step;
  byId('move-title').textContent = title;
  detailText.textContent = message;
  const button = byId('move-action');
  button.textContent = action;
  button.setAttribute('aria-disabled', String(step === 'moving'));
  const later = byId('move-later');
  later.textContent = step === 'done' ? 'Hide' : 'Later';
  later.hidden = step === 'moving';
  if (moveStep || step === 'done') announce(`${title} ${message}`);
}

function setMoveStep(step: typeof moveStep): void {
  moveStep = step;
  // The same step can come back with another reason, so always redraw it.
  delete moveBanner.dataset.state;
  refreshMoveBanner();
}

/** Everything saved here, read when the new page asks for it. */
function moveSnapshot(): MovePayload {
  // First, so that saving the open draft keeps what other tabs saved.
  store.adopt();
  followOpenDraft();
  const flushed = flushDraft();
  damagedDrafts = 0;
  const drafts: MovedDraft[] = [];
  for (const { id, name, updatedAt, userNamed } of store.list()) {
    if (isBlankDraft(id) && store.readStrict(id) !== null) continue;
    const open = doc.kind === 'draft' && doc.id === id;
    // Edits that could not be saved here (storage is full) can still move, as a newer version.
    if (open && !flushed) {
      const other = otherVersion(id);
      if (other !== null) drafts.push({ id, name, updatedAt, userNamed, text: other });
      drafts.push({ id, name, updatedAt: Date.now(), userNamed, text: editor.text });
      continue;
    }
    const text = store.readStrict(id);
    if (text === null) damagedDrafts++;
    else if (text !== undefined) drafts.push({ id, name, updatedAt, userNamed, text });
  }
  return { drafts, activeId: store.active.id, settings: { ...settings } };
}

function onMoveAction(): void {
  switch (currentMoveStep()) {
    case 'moving':
    case null:
      return;
    case 'export':
      exportDrafts();
      return;
    case 'link':
    case 'done':
      window.open(NEW_ORIGIN, '_blank', 'noopener');
      return;
    default:
      setMoveStep(moveSender?.start() ? 'moving' : 'blocked');
  }
}

function snoozeMove(): void {
  moveState = { ...moveState, snoozedUntil: snoozeEnd(Date.now()) };
  saveMoveState(localStorage, moveState);
  setMoveStep(null);
}

/** At the old address: the banner, and handing the drafts over. */
function setupMoveBanner(): void {
  if (location.origin !== OLD_ORIGIN) return;
  moveSender = new MoveSender({
    snapshot: moveSnapshot,
    onDone: (movedAt) => {
      moveState = { movedAt, snoozedUntil: null };
      saveMoveState(localStorage, moveState);
      setMoveStep(null);
    },
    onFailed: (reason) => {
      moveFailure = reason;
      setMoveStep('failed');
    },
    onStalled: () => setMoveStep('stalled'),
  });
  byId('move-action').addEventListener('click', onMoveAction);
  byId('move-later').addEventListener('click', snoozeMove);
  window.addEventListener('storage', (event) => {
    if (isMoveKey(event.key)) moveState = loadMoveState(localStorage);
    else if (!isIndexKey(event.key)) return;
    refreshMoveBanner();
  });
  // A tab left open: the countdown moves on after midnight, and a hidden banner comes back.
  const keepCurrent = (): void => {
    if (document.visibilityState === 'visible') refreshMoveBanner();
  };
  document.addEventListener('visibilitychange', keepCurrent);
  window.setInterval(keepCurrent, MOVE_REFRESH_MS);
  refreshMoveBanner();
}

/**
 * Keeps this tab's draft list and open draft up to date with other tabs; without it, the next save
 * here would drop drafts another tab added, or overwrite its edits.
 */
function followOtherTabs(): void {
  const adopt = (): void => {
    store.adopt();
    // The open draft may have a new name.
    if (doc.kind === 'draft') setSaveState(saveState, saveError);
    if (popover.matches(':popover-open')) refreshPopover();
  };
  window.addEventListener('storage', (event) => {
    if (isIndexKey(event.key)) adopt();
    else if (doc.kind === 'draft' && isBodyKey(event.key, doc.id)) followOpenDraft();
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    adopt();
    followOpenDraft();
  });
}

/** At the new address: takes the drafts in when the old one opened this page to hand them over. */
function setupMoveIn(): void {
  if (location.origin !== NEW_ORIGIN) return;
  let added = 0;
  let ids = new Map<string, string>();
  let newSettings = false;
  receiveMove({
    save: (payload) => {
      // Settings already changed here win over the ones from the old address.
      const moved = parseSettings(payload.settings);
      newSettings = isDefaultSettings(settings) && !isDefaultSettings(moved);
      try {
        ({ added, ids } = store.importMoved(payload.drafts, newSettings ? moved : null));
      } catch (error) {
        return error instanceof DOMException && error.name === 'QuotaExceededError' ? 'full' : 'unknown';
      }
      if (newSettings) Object.assign(settings, moved);
      return null;
    },
    onSaved: ({ activeId }) => {
      if (newSettings) applyMovedSettings();
      showMovedDraft(ids.get(activeId) ?? ids.values().next().value);
      if (popover.matches(':popover-open')) refreshPopover();
      if (added > 0) notify(`Moved ${added} draft${added === 1 ? '' : 's'} from ${OLD_HOST}`);
      else notify(ids.size > 0 ? 'Your drafts were already here' : newSettings ? `Moved your settings from ${OLD_HOST}` : 'There was nothing new to move');
      if (ids.size === 0) return;
      wroteSomething = true;
      askedForProtection = true;
      void protectStorage(localStorage);
      offerInstall();
    },
    onFailed: (reason) => notify(`Your drafts couldn’t be moved. ${MOVE_FAILURES[reason]}`),
    onNoAnswer: () => notify(`Your drafts haven’t arrived. Go back to ${OLD_HOST} and choose Move My Drafts again.`),
  });
}

function applyMovedSettings(): void {
  applyTheme();
  applyReading();
  setView(chosenView ?? settings.defaultView);
  editor.setSmartLists(settings.smartLists);
  editor.setFocusMode(settings.focusMode);
  restoreOutline();
  remoteImagesFor = null;
  void refreshPreview();
  if (settingsPopover.matches(':popover-open')) refreshSettingsPopover();
}

/** Opens a moved draft in place of the blank one a first visit starts with, never over something in use. */
function showMovedDraft(id: string | undefined): void {
  if (id === undefined || doc.kind !== 'draft' || doc.id === id || titleEdit !== null || !isBlankDraft(doc.id)) return;
  const blank = doc.id;
  saveDraftSoon.cancel();
  showDraft(id);
  store.remove(blank);
}

applyTheme();
setupChrome();
applyReading();
installController.register();
loadDraft(doc.id);
afterLoad();
setupLaunchQueue(async (handle) => {
  launchedFromFile = true;
  await openHandle(handle);
});
void restoreFileFromLastSession();
void restoreFolderFromLastSession();
followOtherTabs();
setupMoveBanner();
setupMoveIn();
