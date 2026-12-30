import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissLatestToast, focusQuietly, notify } from '../src/ui';

describe('toasts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} });
    document.body.innerHTML = '<div id="toast"></div><p id="toast-status"></p>';
    const stack = document.getElementById('toast')!;
    stack.showPopover = () => {};
    stack.hidePopover = () => {};
  });
  afterEach(() => {
    while (dismissLatestToast());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const shown = () => [...document.querySelectorAll('.toast-message')].map((el) => el.textContent);
  const action = { label: 'Go', run: () => {} };

  it('keeps an Undo when another action toast or message arrives', () => {
    notify('Deleted', { label: 'Undo', run: () => {} }, { slot: 'undo' });
    notify('Save failed', action);
    notify('Hello');
    notify('Updated', action);
    expect(shown()).toEqual(['Deleted', 'Hello', 'Updated']);
    vi.advanceTimersByTime(10_000);
    expect(shown()).toEqual(['Deleted', 'Updated']);
  });

  it('replaces the Undo without treating it as dismissed', () => {
    const onDismiss = vi.fn();
    notify('Deleted 1', action, { slot: 'undo', onDismiss });
    notify('Deleted 2', action, { slot: 'undo', onDismiss });
    expect(shown()).toEqual(['Deleted 2']);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(dismissLatestToast()).toBe(true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(dismissLatestToast()).toBe(false);
  });
});

describe('focusQuietly', () => {
  it('marks the surface only until focus leaves it', () => {
    document.body.innerHTML = '<div id="a" tabindex="0"></div><button id="b"></button>';
    const a = document.getElementById('a')!;
    focusQuietly(a, () => a.focus());
    expect(a.dataset.quietFocus).toBe('');
    document.getElementById('b')!.focus();
    expect(a.dataset.quietFocus).toBeUndefined();
  });
});
