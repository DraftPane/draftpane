import { strFromU8, unzipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { zipDrafts } from '../src/export';
import { protectStorage, storageProtected } from '../src/protect';

const unzip = (drafts: Parameters<typeof zipDrafts>[0]) =>
  Object.fromEntries(Object.entries(unzipSync(zipDrafts(drafts))).map(([name, body]) => [name, strFromU8(body)]));

describe('zipDrafts', () => {
  it('keeps every draft, whatever its name', () => {
    const now = Date.now();
    expect(
      unzip([
        { name: 'a.md', text: 'one é', updatedAt: now },
        { name: 'A.md', text: 'two', updatedAt: now },
        { name: 'a-2.md', text: 'three', updatedAt: now },
        { name: '../x/y.md', text: 'four', updatedAt: now },
        { name: ' . ', text: 'five', updatedAt: now },
        { name: '__proto__', text: 'six', updatedAt: now },
      ]),
    ).toEqual(Object.fromEntries([
      ['a.md', 'one é'], ['A-2.md', 'two'], ['a-2-2.md', 'three'], ['..-x-y.md', 'four'], ['untitled.md', 'five'], ['-__proto__', 'six'],
    ]));
  });

  it.each([0, NaN, -1, 1e15])('accepts the timestamp %s', (updatedAt) => {
    expect(unzip([{ name: 'a.md', text: 'x', updatedAt }])).toEqual({ 'a.md': 'x' });
  });
});

describe('protectStorage', () => {
  afterEach(() => vi.unstubAllGlobals());
  const stub = (persisted: boolean) => {
    const persist = vi.fn().mockResolvedValue(false);
    vi.stubGlobal('navigator', { storage: { persisted: () => Promise.resolve(persisted), persist } });
    return persist;
  };

  it('asks once a month at most, and never once protected', async () => {
    const DAY = 86_400_000;
    localStorage.clear();
    const persist = stub(false);
    await protectStorage(localStorage, 100 * DAY);
    await protectStorage(localStorage, 110 * DAY);
    expect(persist).toHaveBeenCalledTimes(1);
    await protectStorage(localStorage, 131 * DAY);
    expect(persist).toHaveBeenCalledTimes(2);
    const again = stub(true);
    await protectStorage(localStorage, 500 * DAY);
    expect(again).not.toHaveBeenCalled();
  });

  it('copes with browsers that have no storage manager', async () => {
    vi.stubGlobal('navigator', {});
    expect(await storageProtected()).toBeNull();
    await protectStorage(localStorage);
  });
});
