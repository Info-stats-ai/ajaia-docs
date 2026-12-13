// Client-side save pipeline. Owns everything between "the user typed" and "the server has it":
// debounce, one save in flight at a time, retry with exponential backoff and jitter, a circuit
// breaker that stops hammering an unhealthy server, a local draft that survives crashes and
// network loss, and explicit conflict resolution. PRODUCTION.md (failure classes F1–F5) is the spec.

export const SYNC_POLICY = {
  debounceMs: 800,
  retryBaseMs: 500,
  retryMaxMs: 8000,
  breakerThreshold: 3,
  breakerCooldownMs: 30_000,
};

const STOPPED = new Set(['conflict', 'read_only', 'no_access', 'signed_out']);

export function draftKey(userId, documentId) {
  return `ajaia:draft:${userId}:${documentId}`;
}

export function readDraft(storage, userId, documentId) {
  try {
    const raw = storage.getItem(draftKey(userId, documentId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearAllDrafts(storage, userId) {
  const prefix = `ajaia:draft:${userId}:`;
  const keys = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
  return keys.length;
}

export function createDocumentSync({
  userId,
  documentId,
  version,
  save,
  // What the server already has. Edits identical to it are dropped, so opening a document,
  // toggling editability or undoing back to the saved text never costs a request.
  saved: initialSaved = {},
  onState = () => {},
  onSaved = () => {},
  storage = globalThis.localStorage,
  policy = SYNC_POLICY,
  now = () => Date.now(),
  random = Math.random,
  timers = { setTimeout: (...args) => globalThis.setTimeout(...args), clearTimeout: (id) => globalThis.clearTimeout(id) },
}) {
  let currentVersion = version;
  let lastSaved = { ...initialSaved };
  let pending = null;
  let inFlight = false;
  let timer = null;
  let timerKind = null;
  let attempt = 0;
  let consecutiveFailures = 0;
  let breakerOpenUntil = 0;
  let disposed = false;
  const state = { status: 'saved', message: null, lastSavedAt: null, serverDocument: null, retryAt: null };

  const emit = (changes) => {
    Object.assign(state, changes);
    onState({ ...state });
  };

  const writeDraft = () => {
    if (!pending || !storage) return;
    try {
      storage.setItem(draftKey(userId, documentId), JSON.stringify({ ...pending, baseVersion: currentVersion, savedAt: new Date(now()).toISOString() }));
    } catch {
      // Storage full or disabled: the in-memory copy and retries still protect the session.
    }
  };

  const clearDraft = () => {
    try {
      storage?.removeItem(draftKey(userId, documentId));
    } catch {
      // Same as above; nothing else to do.
    }
  };

  const cancelTimer = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    timerKind = null;
  };

  const schedule = (delay, kind) => {
    cancelTimer();
    timerKind = kind;
    timer = timers.setTimeout(() => {
      timer = null;
      timerKind = null;
      flush();
    }, delay);
  };

  async function flush() {
    if (disposed || inFlight || !pending || STOPPED.has(state.status)) return;
    cancelTimer();

    if (now() < breakerOpenUntil) {
      emit({ status: 'offline', retryAt: breakerOpenUntil });
      schedule(breakerOpenUntil - now(), 'retry');
      return;
    }

    const payload = pending;
    pending = null;
    inFlight = true;
    emit({ status: attempt > 0 ? 'retrying' : 'saving', message: null });

    try {
      const document = await save({ ...payload, baseVersion: currentVersion }, attempt);
      inFlight = false;
      currentVersion = document.version;
      lastSaved = { ...lastSaved, ...payload };
      attempt = 0;
      consecutiveFailures = 0;
      breakerOpenUntil = 0;
      onSaved(document);
      if (pending) {
        writeDraft();
        emit({ status: 'dirty', lastSavedAt: now(), retryAt: null });
        schedule(0, 'debounce');
      } else {
        clearDraft();
        emit({ status: 'saved', lastSavedAt: now(), retryAt: null });
      }
    } catch (error) {
      inFlight = false;
      // Newer edits made during the failed request win over the payload that failed.
      pending = { ...payload, ...pending };
      writeDraft();
      handleFailure(error);
    }
  }

  function handleFailure(error) {
    if (error?.status === 409 && error.body?.document) {
      emit({ status: 'conflict', message: error.message, serverDocument: error.body.document });
    } else if (error?.status === 403) {
      emit({ status: 'read_only', message: error.message });
    } else if (error?.status === 404) {
      emit({ status: 'no_access', message: error.message });
    } else if (error?.status === 401) {
      emit({ status: 'signed_out', message: error.message });
    } else if (error?.retryable) {
      attempt += 1;
      consecutiveFailures += 1;
      if (consecutiveFailures >= policy.breakerThreshold) {
        breakerOpenUntil = now() + policy.breakerCooldownMs;
        emit({ status: 'offline', message: error.message, retryAt: breakerOpenUntil });
        schedule(policy.breakerCooldownMs, 'retry');
      } else {
        const backoff = Math.min(policy.retryMaxMs, policy.retryBaseMs * 2 ** (attempt - 1));
        const delay = Math.round(backoff * (0.5 + random() * 0.5));
        emit({ status: 'retrying', message: error.message, retryAt: now() + delay });
        schedule(delay, 'retry');
      }
    } else {
      // Validation errors (400/413/422) won't succeed by retrying; wait for the user's next edit.
      emit({ status: 'error', message: error?.message ?? 'Save failed.' });
    }
  }

  return {
    edit(change) {
      if (disposed || state.status === 'read_only' || state.status === 'no_access') return;
      const merged = { ...pending, ...change };
      for (const key of Object.keys(merged)) {
        if (merged[key] === lastSaved[key]) delete merged[key];
      }
      if (Object.keys(merged).length === 0) {
        pending = null;
        clearDraft();
        if (timerKind === 'debounce') cancelTimer();
        if (state.status === 'dirty' && !inFlight) emit({ status: 'saved' });
        return;
      }
      pending = merged;
      writeDraft();
      if (state.status === 'conflict' || state.status === 'signed_out') return;
      if (state.status === 'saved' || state.status === 'error') emit({ status: 'dirty', message: null });
      // During backoff the retry timer is already scheduled and will carry the newest edits.
      if (timerKind !== 'retry' && !inFlight) schedule(policy.debounceMs, 'debounce');
    },

    flushNow() {
      if (timerKind === 'debounce') cancelTimer();
      return flush();
    },

    retryNow() {
      breakerOpenUntil = 0;
      consecutiveFailures = 0;
      attempt = 0;
      if (state.status === 'offline' || state.status === 'retrying') emit({ status: 'dirty', retryAt: null });
      return flush();
    },

    keepMine() {
      if (state.status !== 'conflict') return Promise.resolve();
      currentVersion = state.serverDocument.version;
      emit({ status: 'dirty', serverDocument: null, message: null });
      return flush();
    },

    loadTheirs() {
      const document = state.serverDocument;
      pending = null;
      clearDraft();
      currentVersion = document.version;
      lastSaved = { title: document.title, content: document.content };
      emit({ status: 'saved', serverDocument: null, message: null });
      return document;
    },

    acceptRemoteVersion(newVersion, remote) {
      currentVersion = newVersion;
      if (remote) lastSaved = { title: remote.title, content: remote.content };
    },

    get version() {
      return currentVersion;
    },

    hasUnsavedChanges() {
      return pending !== null || inFlight;
    },

    dispose() {
      disposed = true;
      cancelTimer();
    },
  };
}
