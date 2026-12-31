import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOVE_TIMEOUT_MS,
  MoveSender,
  NEW_ORIGIN,
  OLD_ORIGIN,
  SNOOZE_MS,
  closingNotice,
  daysUntilClosing,
  moveOffer,
  parsePayload,
  receiveMove,
  snoozeEnd,
  type MovePayload,
  type MoveReceiverOptions,
} from '../src/move';

const draft = { id: 'a', name: 'a.md', updatedAt: 5, userNamed: true, text: 'hello' };
const payload: MovePayload = { drafts: [draft], activeId: 'a', settings: { theme: 'dark' } };
const data = { ...payload, type: 'draftpane-move:data', version: 1 };

/** Stands in for the other page's window. */
function otherWindow(): { window: Window; postMessage: ReturnType<typeof vi.fn> } {
  const postMessage = vi.fn();
  return { window: { postMessage } as unknown as Window, postMessage };
}

function deliver(source: Window, origin: string, message: unknown): void {
  const event = new Event('message');
  Object.assign(event, { source, origin, data: message });
  window.dispatchEvent(event);
}

function visit(url: string): void {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('parsePayload', () => {
  it('accepts a complete payload', () => {
    expect(parsePayload(data)).toEqual(payload);
  });

  it.each([
    ['another version', { ...data, version: 2 }],
    ['no draft list', { ...data, drafts: null }],
    ['no active draft', { ...data, activeId: undefined }],
    ['an empty id', { ...data, drafts: [{ ...draft, id: '' }] }],
    ['missing text', { ...data, drafts: [draft, { ...draft, text: undefined }] }],
    ['a bad date', { ...data, drafts: [{ ...draft, updatedAt: NaN }] }],
    ['a null draft', { ...data, drafts: [null] }],
  ])('refuses the whole payload with %s', (_name, message) => {
    expect(parsePayload(message)).toBeNull();
  });
});

describe('MoveSender', () => {
  function setup() {
    const target = otherWindow();
    const open = vi.spyOn(window, 'open').mockReturnValue(target.window as never);
    const options = { snapshot: vi.fn(() => payload), onDone: vi.fn(), onFailed: vi.fn(), onStalled: vi.fn() };
    return { ...target, open, options, sender: new MoveSender(options) };
  }
  const ready = { type: 'draftpane-move:ready', version: 1 };
  const done = { type: 'draftpane-move:done', version: 1 };

  it('sends the drafts when asked and reports when they were saved', () => {
    const { sender, window: target, postMessage, open, options } = setup();
    expect(sender.start()).toBe(true);
    expect(open).toHaveBeenCalledWith(`${NEW_ORIGIN}/#move`, '_blank');
    deliver(target, NEW_ORIGIN, ready);
    expect(postMessage).toHaveBeenCalledWith(data, NEW_ORIGIN);
    const sentAt = Date.now();
    vi.advanceTimersByTime(500);
    deliver(target, NEW_ORIGIN, done);
    expect(options.onDone).toHaveBeenCalledExactlyOnceWith(sentAt);
    vi.advanceTimersByTime(MOVE_TIMEOUT_MS);
    expect(options.onStalled).not.toHaveBeenCalled();
  });

  it('ignores other windows, other origins and an answer to nothing', () => {
    const { sender, window: target, postMessage, options } = setup();
    sender.start();
    deliver(otherWindow().window, NEW_ORIGIN, ready);
    deliver(target, 'https://example.com', ready);
    deliver(target, NEW_ORIGIN, done);
    expect(postMessage).not.toHaveBeenCalled();
    expect(options.onDone).not.toHaveBeenCalled();
  });

  it('reports a blocked tab', () => {
    const { sender, open } = setup();
    open.mockReturnValue(null);
    expect(sender.start()).toBe(false);
  });

  it('reports no answer, and still accepts a late one', () => {
    const { sender, window: target, options } = setup();
    sender.start();
    vi.advanceTimersByTime(MOVE_TIMEOUT_MS);
    expect(options.onStalled).toHaveBeenCalledOnce();
    deliver(target, NEW_ORIGIN, ready);
    deliver(target, NEW_ORIGIN, done);
    expect(options.onDone).toHaveBeenCalledOnce();
  });

  it('passes on why saving failed', () => {
    const { sender, window: target, options } = setup();
    sender.start();
    deliver(target, NEW_ORIGIN, ready);
    deliver(target, NEW_ORIGIN, { type: 'draftpane-move:failed', version: 1, reason: 'full' });
    expect(options.onFailed).toHaveBeenCalledExactlyOnceWith('full');
    expect(options.onDone).not.toHaveBeenCalled();
  });
});

describe('receiveMove', () => {
  function setup(url: string, opener: Window | null, save: MoveReceiverOptions['save'] = () => null) {
    visit(url);
    Object.defineProperty(window, 'opener', { value: opener, configurable: true });
    const options = { save: vi.fn(save), onSaved: vi.fn(), onFailed: vi.fn(), onNoAnswer: vi.fn() };
    receiveMove(options);
    return options;
  }

  it('asks the old page, saves once and answers', () => {
    const { window: opener, postMessage } = otherWindow();
    const options = setup(`${NEW_ORIGIN}/#move`, opener);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'draftpane-move:ready', version: 1 }, OLD_ORIGIN);
    deliver(opener, OLD_ORIGIN, data);
    deliver(opener, OLD_ORIGIN, data);
    expect(options.save).toHaveBeenCalledExactlyOnceWith(payload);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'draftpane-move:done', version: 1 }, OLD_ORIGIN);
    expect(options.onSaved).toHaveBeenCalledExactlyOnceWith(payload);
    expect(location.hash).toBe('');
  });

  it('takes nothing from another site or window', () => {
    const { window: opener } = otherWindow();
    const options = setup(`${NEW_ORIGIN}/#move`, opener);
    deliver(opener, 'https://example.com', data);
    deliver(otherWindow().window, OLD_ORIGIN, data);
    expect(options.save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MOVE_TIMEOUT_MS);
    expect(options.onNoAnswer).toHaveBeenCalledOnce();
    expect(location.hash).toBe('#move');
  });

  it('answers with the reason when nothing was saved', () => {
    const { window: opener, postMessage } = otherWindow();
    const options = setup(`${NEW_ORIGIN}/#move`, opener, () => 'full');
    deliver(opener, OLD_ORIGIN, data);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'draftpane-move:failed', version: 1, reason: 'full' }, OLD_ORIGIN);
    expect(options.onFailed).toHaveBeenCalledWith('full');
    expect(options.onSaved).not.toHaveBeenCalled();
  });

  it('refuses a malformed payload without saving', () => {
    const { window: opener } = otherWindow();
    const options = setup(`${NEW_ORIGIN}/#move`, opener);
    deliver(opener, OLD_ORIGIN, { ...data, drafts: 'x' });
    expect(options.save).not.toHaveBeenCalled();
    expect(options.onFailed).toHaveBeenCalledWith('invalid');
  });

  it('explains when the old page is gone, and stays out of ordinary visits', () => {
    expect(setup(`${NEW_ORIGIN}/#move`, null).onNoAnswer).toHaveBeenCalledOnce();
    const { window: opener, postMessage } = otherWindow();
    setup(`${NEW_ORIGIN}/`, opener);
    setup(`${OLD_ORIGIN}/#move`, opener);
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe('moveOffer', () => {
  const now = 1_800_000_000_000;
  const fresh = { movedAt: null, snoozedUntil: null };
  const base = { state: fresh, now, changed: false, worthMoving: true };

  it('offers to move, a link when there is nothing to move, and the new address afterwards', () => {
    expect(moveOffer(base)).toBe('ask');
    expect(moveOffer({ ...base, worthMoving: false })).toBe('link');
    expect(moveOffer({ ...base, state: { ...fresh, movedAt: 1 } })).toBe('done');
    expect(moveOffer({ ...base, state: { ...fresh, movedAt: 1 }, worthMoving: false })).toBe('done');
    expect(moveOffer({ ...base, state: { ...fresh, movedAt: 1 }, changed: true })).toBe('changed');
  });

  it('hides for a week, but not longer after the clock was wrong', () => {
    const snoozed = { ...fresh, snoozedUntil: now + SNOOZE_MS };
    expect(moveOffer({ ...base, state: snoozed })).toBeNull();
    expect(moveOffer({ ...base, state: snoozed, now: now + SNOOZE_MS })).toBe('ask');
    expect(moveOffer({ ...base, state: snoozed, now: now - 1 })).toBe('ask');
  });
});

describe('closing date', () => {
  const at = (year: number, month: number, day: number, hour = 12): number => new Date(year, month, day, hour).getTime();

  it('counts calendar days, whatever the time of day', () => {
    expect(daysUntilClosing(at(2026, 11, 31, 0))).toBe(31);
    expect(daysUntilClosing(at(2026, 11, 31, 23))).toBe(31);
    expect(daysUntilClosing(at(2027, 0, 30, 23))).toBe(1);
    expect(daysUntilClosing(at(2027, 0, 31, 0))).toBe(0);
    expect(daysUntilClosing(at(2027, 5, 1))).toBe(0);
  });

  it('names the date until it has come', () => {
    expect(closingNotice(at(2026, 11, 31))).toContain('on the 31st of January (31 days from now)');
    expect(closingNotice(at(2027, 0, 30))).toContain('on the 31st of January (tomorrow)');
    expect(closingNotice(at(2027, 0, 31))).not.toContain('January');
  });

  it('comes back sooner in the last week', () => {
    const day = 24 * 60 * 60 * 1000;
    expect(snoozeEnd(at(2027, 0, 1)) - at(2027, 0, 1)).toBe(SNOOZE_MS);
    expect(snoozeEnd(at(2027, 0, 24)) - at(2027, 0, 24)).toBe(day);
    expect(snoozeEnd(at(2027, 2, 1)) - at(2027, 2, 1)).toBe(day);
  });
});
