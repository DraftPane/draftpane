/**
 * Moves browser drafts from DraftPane's old address to its new one. Browsers keep storage
 * separate per address, so the old page opens the new one in a tab and hands the drafts over
 * with `postMessage`; nothing goes through a server. Nothing is deleted from the old address,
 * and moving again only adds what changed (see `DraftStore.importMoved`).
 *
 *   old page                      new page (/#move)
 *   opens the new page  ───────►  asks for the drafts (`ready`)
 *   sends them (`data`) ───────►  saves them all, or none
 *   notes the move      ◄───────  answers `done` or `failed`
 */
import type { MovedDraft } from './storage';

export const OLD_ORIGIN = 'https://draftpane.houlton.dev';
export const NEW_ORIGIN = 'https://draftpane.app';
export const MOVE_HASH = '#move';

/** How long either page waits for the other before telling the user. A later answer still counts. */
export const MOVE_TIMEOUT_MS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The longest the banner stays hidden. */
export const SNOOZE_MS = 7 * DAY_MS;

const VERSION = 1;
const READY = 'draftpane-move:ready';
const DATA = 'draftpane-move:data';
const DONE = 'draftpane-move:done';
const FAILED = 'draftpane-move:failed';

export interface MovePayload {
  drafts: MovedDraft[];
  /** The draft that was open, or last open, at the old address. */
  activeId: string;
  /** Raw settings; the receiver validates them like stored ones. */
  settings: unknown;
}

export type MoveFailure = 'full' | 'invalid' | 'unknown';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasType(data: unknown, type: string): data is Record<string, unknown> {
  return isRecord(data) && data.type === type && data.version === VERSION;
}

/** The payload of a `data` message, or null when any part of it is malformed. */
export function parsePayload(data: unknown): MovePayload | null {
  if (!hasType(data, DATA) || !Array.isArray(data.drafts) || typeof data.activeId !== 'string') return null;
  const drafts: MovedDraft[] = [];
  for (const draft of data.drafts as unknown[]) {
    if (!isRecord(draft)) return null;
    const { id, name, updatedAt, userNamed, text } = draft;
    if (typeof id !== 'string' || id === '' || typeof name !== 'string' || typeof text !== 'string') return null;
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || typeof userNamed !== 'boolean') return null;
    drafts.push({ id, name, updatedAt, userNamed, text });
  }
  return { drafts, activeId: data.activeId, settings: data.settings };
}

export interface MoveSenderOptions {
  /** Everything to move, read when the new page asks. */
  snapshot(): MovePayload;
  /** The new page saved everything in the snapshot taken at `movedAt`. */
  onDone(movedAt: number): void;
  onFailed(reason: MoveFailure): void;
  /** The new page has not answered in time. */
  onStalled(): void;
}

/** The old address's side. */
export class MoveSender {
  private target: Window | null = null;
  private movedAt = 0;
  private timer: number | undefined;

  constructor(private readonly options: MoveSenderOptions) {
    window.addEventListener('message', (event) => this.receive(event));
  }

  /** Opens the new address; call it from a click. Returns false when the browser blocked the tab. */
  start(): boolean {
    clearTimeout(this.timer);
    this.movedAt = 0;
    this.target = window.open(`${NEW_ORIGIN}/${MOVE_HASH}`, '_blank');
    if (!this.target) return false;
    this.wait();
    return true;
  }

  private wait(): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.options.onStalled(), MOVE_TIMEOUT_MS);
  }

  private receive(event: MessageEvent<unknown>): void {
    // Only the tab opened last, and only while it shows the new address.
    if (this.target === null || event.source !== this.target || event.origin !== NEW_ORIGIN) return;
    if (hasType(event.data, READY)) {
      const payload = this.options.snapshot();
      // Taken after the snapshot, so nothing in it counts as edited since the move.
      this.movedAt = Date.now();
      this.target.postMessage({ ...payload, type: DATA, version: VERSION }, NEW_ORIGIN);
      this.wait();
    } else if (hasType(event.data, DONE) && this.movedAt > 0) {
      clearTimeout(this.timer);
      this.target = null;
      this.options.onDone(this.movedAt);
    } else if (hasType(event.data, FAILED)) {
      const { reason } = event.data;
      this.fail(reason === 'full' || reason === 'invalid' ? reason : 'unknown');
    }
  }

  private fail(reason: MoveFailure): void {
    clearTimeout(this.timer);
    this.target = null;
    this.options.onFailed(reason);
  }
}

export interface MoveReceiverOptions {
  /** Saves everything or nothing; returns why when it saved nothing. */
  save(payload: MovePayload): MoveFailure | null;
  /** Runs once the old page got its answer, so a problem showing the drafts can't pass for a failed move. */
  onSaved(payload: MovePayload): void;
  onFailed(reason: MoveFailure): void;
  /** The old page is gone, unreachable, or has not answered in time. */
  onNoAnswer(): void;
}

/** The new address's side; does nothing unless the page was opened to receive a move. */
export function receiveMove(options: MoveReceiverOptions): void {
  if (location.origin !== NEW_ORIGIN || location.hash !== MOVE_HASH) return;
  const opener = window.opener as Window | null;
  // The mark stays until the move ends, so reloading a stuck page tries again.
  const clearMark = (): void => history.replaceState(history.state, '', location.pathname + location.search);
  if (!opener) {
    clearMark();
    options.onNoAnswer();
    return;
  }
  const timer = window.setTimeout(() => options.onNoAnswer(), MOVE_TIMEOUT_MS);
  const receive = (event: MessageEvent<unknown>): void => {
    if (event.source !== opener || event.origin !== OLD_ORIGIN || !isRecord(event.data) || event.data.type !== DATA) return;
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    const payload = parsePayload(event.data);
    const reason = payload ? options.save(payload) : 'invalid';
    clearMark();
    opener.postMessage(reason === null ? { type: DONE, version: VERSION } : { type: FAILED, version: VERSION, reason }, OLD_ORIGIN);
    if (reason !== null) options.onFailed(reason);
    else if (payload) options.onSaved(payload);
  };
  window.addEventListener('message', receive);
  // Delivered only if the opener is the old address.
  opener.postMessage({ type: READY, version: VERSION }, OLD_ORIGIN);
}

// ── Deadline ──────────────────────────────────────────────────────────────────

/** Whole days, by the local calendar, until the old address only offers the move (31 January 2027); 0 from that day on. */
export function daysUntilClosing(now: number): number {
  const today = new Date(now);
  // Calendar days counted in UTC, where every day has 24 hours.
  const days = (Date.UTC(2027, 0, 31) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / DAY_MS;
  return Math.max(0, days);
}

/** What happens to the old address, and when; without a date once it has passed. */
export function closingNotice(now: number): string {
  const days = daysUntilClosing(now);
  if (days === 0) return 'This site is being replaced with a migration page.';
  return `This site will be replaced with a migration page on the 31st of January (${days === 1 ? 'tomorrow' : `${days} days from now`}).`;
}

/** When a banner hidden now comes back: in a week, or the next day during the last week. */
export function snoozeEnd(now: number): number {
  return now + (daysUntilClosing(now) <= 7 ? DAY_MS : SNOOZE_MS);
}

// ── Banner ────────────────────────────────────────────────────────────────────

/** What the old address remembers about the move. */
export interface MoveState {
  /** When everything saved here was last moved, or null. */
  movedAt: number | null;
  /** The banner stays hidden until then, or null. */
  snoozedUntil: number | null;
}

/** What the banner offers when no move is running; null keeps it hidden. */
export type MoveOffer = 'ask' | 'changed' | 'done' | 'link';

export interface MoveOfferInput {
  state: MoveState;
  now: number;
  /** A draft with text was edited here after the move. */
  changed: boolean;
  /** Something here is worth moving: a draft with text, or changed settings. */
  worthMoving: boolean;
}

export function moveOffer({ state, now, changed, worthMoving }: MoveOfferInput): MoveOffer | null {
  // A date further away than a snooze lasts means the clock changed; don't hide for that long.
  if (state.snoozedUntil !== null && now < state.snoozedUntil && state.snoozedUntil - now <= SNOOZE_MS) return null;
  if (!worthMoving) return state.movedAt === null ? 'link' : 'done';
  if (state.movedAt === null) return 'ask';
  return changed ? 'changed' : 'done';
}
