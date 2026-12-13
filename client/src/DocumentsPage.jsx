import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, describeError, timeAgo } from './api.js';

const ACCEPTED_TYPES = '.txt,.md,.markdown,.docx';
const ACCEPTED_EXTENSIONS = ['.txt', '.md', '.markdown', '.docx'];
const TILE_COLORS = ['#2456d6', '#12805c', '#b4541a', '#7c3aed', '#0e7490', '#be185d'];

function greeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function tileColor(title) {
  let hash = 0;
  for (const character of title) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return TILE_COLORS[hash % TILE_COLORS.length];
}

export default function DocumentsPage({ user }) {
  const [documents, setDocuments] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);
  const [filter, setFilter] = useState('all');
  const [dragging, setDragging] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [toast, setToast] = useState(null);
  const fileInput = useRef(null);
  const dragDepth = useRef(0);
  const navigate = useNavigate();

  const showToast = useCallback((message, tone = 'info') => {
    setToast({ message, tone, id: Date.now() });
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const load = useCallback(async () => {
    try {
      setDocuments(await api('/api/documents'));
      setError(null);
    } catch (loadError) {
      setError(describeError(loadError));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const createDocument = async () => {
    setBusy('create');
    try {
      const { document } = await api('/api/documents', { method: 'POST', json: {} });
      navigate(`/d/${document.id}`);
    } catch (createError) {
      setError(describeError(createError));
      setBusy(null);
    }
  };

  const importFile = useCallback(
    async (file) => {
      if (!file) return;
      const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
      if (!ACCEPTED_EXTENSIONS.includes(extension)) {
        showToast(`"${file.name}" isn't supported. Use a .txt, .md or .docx file.`, 'error');
        return;
      }
      setBusy('import');
      setError(null);
      const form = new FormData();
      form.append('file', file);
      try {
        const { document } = await api('/api/documents/import', { method: 'POST', form, timeoutMs: 60_000 });
        navigate(`/d/${document.id}`);
      } catch (importError) {
        setError(`Couldn't import "${file.name}": ${describeError(importError)}`);
        setBusy(null);
      } finally {
        if (fileInput.current) fileInput.current.value = '';
      }
    },
    [navigate, showToast],
  );

  // Drop a file anywhere on the page to import it.
  useEffect(() => {
    const hasFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files');
    const onEnter = (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    };
    const onOver = (event) => {
      if (hasFiles(event)) event.preventDefault();
    };
    const onLeave = (event) => {
      if (!hasFiles(event)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };
    const onDrop = (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      importFile(event.dataTransfer.files?.[0]);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [importFile]);

  const confirmDelete = async () => {
    const document = pendingDelete;
    setPendingDelete(null);
    try {
      await api(`/api/documents/${document.id}`, { method: 'DELETE' });
      showToast(`Deleted "${document.title}".`);
      await load();
    } catch (deleteError) {
      showToast(describeError(deleteError), 'error');
    }
  };

  const visible = useMemo(() => {
    if (!documents) return [];
    const owned = documents.owned.map((document) => ({ ...document, mine: true }));
    const shared = documents.shared.map((document) => ({ ...document, mine: false }));
    const pool = filter === 'owned' ? owned : filter === 'shared' ? shared : [...owned, ...shared];
    return pool.sort((left, right) => new Date(right.updatedAt) - new Date(left.updatedAt));
  }, [documents, filter]);

  const counts = documents ? { all: documents.owned.length + documents.shared.length, owned: documents.owned.length, shared: documents.shared.length } : null;

  return (
    <main className="page home">
      <section className="hero-row">
        <div>
          <h1>
            {greeting()}, {user.name.split(' ')[0]}
          </h1>
          <p className="muted">
            {counts
              ? `You own ${counts.owned} document${counts.owned === 1 ? '' : 's'} · ${counts.shared} shared with you`
              : 'Loading your documents…'}
          </p>
        </div>
      </section>

      <section className="action-cards">
        <button type="button" className="action-card primary" onClick={createDocument} disabled={busy !== null}>
          <span className="action-icon" aria-hidden="true">＋</span>
          <span>
            <strong>{busy === 'create' ? 'Creating…' : 'New document'}</strong>
            <span className="small block">Start from a blank page. It saves as you type.</span>
          </span>
        </button>
        <button type="button" className="action-card" onClick={() => fileInput.current?.click()} disabled={busy !== null}>
          <span className="action-icon" aria-hidden="true">⇪</span>
          <span>
            <strong>{busy === 'import' ? 'Importing…' : 'Import a file'}</strong>
            <span className="small block">Pick or drag in a .docx, .md or .txt (up to 4 MB). Headings, lists and bold/italic/underline are kept.</span>
          </span>
        </button>
        <div className="action-card tip">
          <span className="action-icon" aria-hidden="true">✦</span>
          <span>
            <strong>Try sharing</strong>
            <span className="small block">Open a document, click Share, add carol@example.com as a Viewer, then switch user to see her view.</span>
          </span>
        </div>
        <input ref={fileInput} type="file" accept={ACCEPTED_TYPES} hidden onChange={(event) => importFile(event.target.files?.[0])} aria-label="Import a file" />
      </section>

      {error && (
        <div className="banner error" role="alert">
          <span>{error}</span>
          <button type="button" className="button small subtle" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <SearchBox />

      <div className="tabs" role="tablist" aria-label="Filter documents">
        {[
          ['all', 'All'],
          ['owned', 'My documents'],
          ['shared', 'Shared with me'],
        ].map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={filter === key} className={`tab ${filter === key ? 'active' : ''}`} onClick={() => setFilter(key)}>
            {label} {counts && <span className="count">{counts[key]}</span>}
          </button>
        ))}
      </div>

      {documents === null && !error && (
        <div className="doc-grid" aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="doc-card skeleton" />
          ))}
        </div>
      )}

      {documents && visible.length === 0 && (
        <div className="empty-state">
          <p>
            <strong>{filter === 'shared' ? 'Nothing has been shared with you yet.' : 'No documents here yet.'}</strong>
          </p>
          <p className="muted small">
            {filter === 'shared' ? 'When someone shares a document with you, it shows up here with your access level.' : 'Create one, or drop a file anywhere on this page to import it.'}
          </p>
          {filter !== 'shared' && (
            <button type="button" className="button primary" onClick={createDocument}>
              New document
            </button>
          )}
        </div>
      )}

      {documents && visible.length > 0 && (
        <ul className="doc-grid">
          {visible.map((document) => (
            <li key={document.id} className="doc-card">
              <Link to={`/d/${document.id}`} className="doc-card-link" aria-label={`Open ${document.title}`}>
                <span className="doc-tile" style={{ background: tileColor(document.title) }} aria-hidden="true">
                  {document.title.trim().charAt(0).toUpperCase() || 'D'}
                </span>
                <span className="doc-card-body">
                  <span className="doc-card-title">{document.title}</span>
                  <span className="doc-card-meta small muted">
                    {document.mine ? (document.shareCount > 0 ? `Shared with ${document.shareCount}` : 'Private') : `From ${document.owner.name}`}
                  </span>
                  <span className="doc-card-meta small muted">
                    Edited {timeAgo(document.updatedAt)}
                    {document.updatedBy ? ` by ${document.updatedBy}` : ''}
                  </span>
                </span>
              </Link>
              <div className="doc-card-footer">
                <span className={`role-badge ${document.role}`}>{document.role}</span>
                {document.mine && (
                  <button type="button" className="button subtle danger small" onClick={() => setPendingDelete(document)} aria-label={`Delete ${document.title}`}>
                    Delete
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {dragging && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-panel">
            <span className="action-icon large">⇪</span>
            <strong>Drop to import as a new document</strong>
            <span className="small">.docx, .md or .txt · up to 4 MB</span>
          </div>
        </div>
      )}

      {pendingDelete && <ConfirmDelete document={pendingDelete} onCancel={() => setPendingDelete(null)} onConfirm={confirmDelete} />}

      {toast && (
        <div key={toast.id} className={`toast ${toast.tone}`} role="status">
          {toast.message}
        </div>
      )}
    </main>
  );
}

function ConfirmDelete({ document, onCancel, onConfirm }) {
  const dialog = useRef(null);
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  return (
    <dialog ref={dialog} className="dialog small-dialog" onClose={onCancel} aria-labelledby="delete-title">
      <h2 id="delete-title">Delete “{document.title}”?</h2>
      <p className="muted">
        {document.shareCount > 0
          ? `It's shared with ${document.shareCount} ${document.shareCount === 1 ? 'person' : 'people'}, who will lose access too. `
          : ''}
        This can't be undone.
      </p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => dialog.current.close()}>
          Cancel
        </button>
        <button type="button" className="button danger-solid" onClick={onConfirm}>
          Delete document
        </button>
      </div>
    </dialog>
  );
}

const MATCH_LABEL = { 'semantic+keyword': 'Meaning + words', semantic: 'Similar meaning', keyword: 'Word match' };

function SearchBox() {
  const [query, setQuery] = useState('');
  const [state, setState] = useState({ status: 'idle' });
  const input = useRef(null);

  // "/" focuses search from anywhere on the page (unless you're typing in a field).
  useEffect(() => {
    const onKey = (event) => {
      const typing = ['INPUT', 'TEXTAREA'].includes(event.target.tagName) || event.target.isContentEditable;
      if (event.key === '/' && !typing) {
        event.preventDefault();
        input.current?.focus();
      }
      if (event.key === 'Escape' && event.target === input.current) setQuery('');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setState({ status: 'idle' });
      return undefined;
    }
    let cancelled = false;
    setState((previous) => ({ ...previous, status: 'loading' }));
    const timer = window.setTimeout(async () => {
      try {
        const body = await api(`/api/search?q=${encodeURIComponent(trimmed.slice(0, 200))}`);
        if (!cancelled) setState({ status: 'done', ...body });
      } catch (searchError) {
        if (!cancelled) setState({ status: 'error', message: describeError(searchError) });
      }
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query]);

  return (
    <section className="search">
      <div className="search-field">
        <span className="search-icon" aria-hidden="true">⌕</span>
        <input
          ref={input}
          type="search"
          className="search-input"
          placeholder="Search your documents by meaning or words"
          value={query}
          maxLength={200}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Search documents"
        />
        {!query && <kbd className="search-kbd" aria-hidden="true">/</kbd>}
      </div>
      {state.status === 'loading' && <p className="muted small search-status">Searching…</p>}
      {state.status === 'error' && <p className="error-text small search-status">{state.message}</p>}
      {state.status === 'done' && (
        <div className="search-results">
          <p className="muted small search-status">
            {state.mode === 'hybrid' ? 'Semantic + keyword search' : 'Keyword search (semantic search unavailable right now)'} · only documents you can open
          </p>
          {state.evidence === 'none' ? (
            <p className="empty muted">No documents you have access to match “{query.trim()}”. Try different words.</p>
          ) : (
            <ul className="doc-list">
              {state.results.map((result) => (
                <li key={result.documentId} className="search-row">
                  <Link to={`/d/${result.documentId}`} className="doc-link">
                    <span className="doc-icon" aria-hidden="true" />
                    <span className="doc-title">{result.title}</span>
                  </Link>
                  <span className={`role-badge ${result.role}`}>{result.role}</span>
                  <span className={`match-badge ${result.confidence}`}>{MATCH_LABEL[result.match]}</span>
                  <p className="snippet small">{result.snippet}</p>
                  {result.stale && <p className="small muted">Edited since it was indexed; the snippet may be out of date.</p>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
