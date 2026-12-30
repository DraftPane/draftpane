import { loadPersistAsked, savePersistAsked } from './storage';

/** Browsers that decide for themselves may change their mind; one that asks shouldn't be asked often. */
const ASK_AGAIN_MS = 30 * 24 * 60 * 60 * 1000;

/** Whether the browser promised not to clear DraftPane's storage by itself; null when it can't say. */
export async function storageProtected(): Promise<boolean | null> {
  try {
    return (await navigator.storage?.persisted?.()) ?? null;
  } catch {
    return null;
  }
}

/** Asks the browser to keep DraftPane's storage, at most once a month. */
export async function protectStorage(storage: Storage, now = Date.now()): Promise<void> {
  if ((await storageProtected()) !== false || !navigator.storage.persist) return;
  const asked = loadPersistAsked(storage);
  if (asked !== null && now >= asked && now - asked < ASK_AGAIN_MS) return;
  savePersistAsked(storage, now);
  await navigator.storage.persist().catch(() => false);
}
