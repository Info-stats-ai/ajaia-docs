import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../client/src/api.js';
import { SYNC_POLICY, createDocumentSync, readDraft } from '../client/src/documentSync.js';

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  get length() {
    return this.map.size;
  }
  key(index) {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key) {
    return this.map.get(key) ?? null;
  }
  setItem(key, value) {
    this.map.set(key, String(value));
  }
  removeItem(key) {
    this.map.delete(key);
  }
}

const networkDown = () => new ApiError(0, 'network', "Can't reach the server.");

function setup(saveImplementation) {
  const storage = new MemoryStorage();
  const states = [];
  const save = vi.fn(saveImplementation);
  const sync = createDocumentSync({
    userId: 1,
    documentId: 'doc-1',
    version: 1,
    save,
    storage,
    random: () => 1,
    onState: (state) => states.push(state),
  });
  return { sync, save, storage, states, last: () => states.at(-1) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('document sync pipeline', () => {
  it('coalesces a burst of typing into one save after the debounce window', async () => {
    const { sync, save, last } = setup(async (payload) => ({ version: payload.baseVersion + 1 }));
    for (const content of ['<p>H</p>', '<p>He</p>', '<p>Hel</p>', '<p>Hello</p>']) sync.edit({ content });
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.debounceMs);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ content: '<p>Hello</p>', baseVersion: 1 }, 0);
    expect(last().status).toBe('saved');
    expect(sync.version).toBe(2);
  });

  it('never sends a save for content the server already has', async () => {
    const storage = new MemoryStorage();
    const save = vi.fn(async (payload) => ({ version: payload.baseVersion + 1 }));
    const sync = createDocumentSync({ userId: 1, documentId: 'doc-1', version: 1, save, storage, saved: { title: 'T', content: '<p>a</p>' } });
    sync.edit({ content: '<p>a</p>' });
    sync.edit({ content: '<p>ab</p>' });
    sync.edit({ content: '<p>a</p>' });
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.debounceMs * 2);
    expect(save).not.toHaveBeenCalled();
    expect(sync.hasUnsavedChanges()).toBe(false);
    expect(readDraft(storage, 1, 'doc-1')).toBeNull();
  });

  it('keeps a local draft while failing, retries with backoff, and clears the draft once saved', async () => {
    let calls = 0;
    const { sync, save, storage, last } = setup(async (payload) => {
      calls += 1;
      if (calls <= 2) throw networkDown();
      return { version: payload.baseVersion + 1 };
    });
    sync.edit({ content: '<p>important</p>' });
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.debounceMs);
    expect(last().status).toBe('retrying');
    expect(readDraft(storage, 1, 'doc-1')).toMatchObject({ content: '<p>important</p>', baseVersion: 1 });

    await vi.advanceTimersByTimeAsync(500);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][1]).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenCalledTimes(3);
    expect(last().status).toBe('saved');
    expect(readDraft(storage, 1, 'doc-1')).toBeNull();
  });

  it('opens the circuit breaker after repeated failures and stops calling the server until cooldown', async () => {
    const { sync, save, last } = setup(async () => {
      throw new ApiError(503, 'unavailable', 'Service unavailable');
    });
    sync.edit({ content: '<p>x</p>' });
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.debounceMs + 500 + 1000);
    expect(save).toHaveBeenCalledTimes(SYNC_POLICY.breakerThreshold);
    expect(last().status).toBe('offline');

    sync.edit({ content: '<p>still typing offline</p>' });
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.breakerCooldownMs - 1000);
    expect(save).toHaveBeenCalledTimes(SYNC_POLICY.breakerThreshold);
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenCalledTimes(SYNC_POLICY.breakerThreshold + 1);
    expect(save.mock.lastCall[0].content).toBe('<p>still typing offline</p>');
  });

  it('stops on a version conflict and lets the user keep their copy on top of the newer version', async () => {
    let conflictOnce = true;
    const serverDocument = { version: 5, content: '<p>theirs</p>' };
    const { sync, save, last } = setup(async (payload) => {
      if (conflictOnce) {
        conflictOnce = false;
        throw new ApiError(409, 'version_conflict', 'Someone else saved a newer version.', 'req', { document: serverDocument });
      }
      return { version: payload.baseVersion + 1 };
    });
    sync.edit({ content: '<p>mine</p>' });
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.debounceMs);
    expect(last()).toMatchObject({ status: 'conflict', serverDocument });

    sync.edit({ content: '<p>mine, edited more</p>' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(save).toHaveBeenCalledTimes(1);

    await sync.keepMine();
    expect(save).toHaveBeenLastCalledWith({ content: '<p>mine, edited more</p>', baseVersion: 5 }, 0);
    expect(last().status).toBe('saved');
  });

  it('loading their version discards the local draft', async () => {
    const serverDocument = { version: 3, content: '<p>theirs</p>' };
    const { sync, storage } = setup(async () => {
      throw new ApiError(409, 'version_conflict', 'conflict', 'req', { document: serverDocument });
    });
    sync.edit({ content: '<p>mine</p>' });
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.debounceMs);
    expect(sync.loadTheirs()).toBe(serverDocument);
    expect(sync.version).toBe(3);
    expect(sync.hasUnsavedChanges()).toBe(false);
    expect(readDraft(storage, 1, 'doc-1')).toBeNull();
  });

  it('switches to read-only on 403 without retrying, and keeps the draft', async () => {
    const { sync, save, storage, last } = setup(async () => {
      throw new ApiError(403, 'read_only', 'You have view-only access to this document.');
    });
    sync.edit({ content: '<p>x</p>' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(last().status).toBe('read_only');
    expect(readDraft(storage, 1, 'doc-1')).not.toBeNull();
  });

  it('sends edits made during an in-flight save in a follow-up save, never losing them', async () => {
    let resolveFirst;
    const { sync, save, last } = setup(
      (payload) =>
        new Promise((resolve) => {
          if (!resolveFirst) resolveFirst = () => resolve({ version: payload.baseVersion + 1 });
          else resolve({ version: payload.baseVersion + 1 });
        }),
    );
    sync.edit({ content: '<p>first</p>' });
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.debounceMs);
    sync.edit({ content: '<p>second</p>' });
    resolveFirst();
    await vi.advanceTimersByTimeAsync(SYNC_POLICY.debounceMs);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toEqual({ content: '<p>second</p>', baseVersion: 2 });
    expect(last().status).toBe('saved');
  });
});
