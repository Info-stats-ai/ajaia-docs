import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, describeError, timeAgo } from './api.js';

const ACCEPTED_TYPES = '.txt,.md,.markdown,.docx';

export default function DocumentsPage({ user }) {
  const [documents, setDocuments] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);
  const fileInput = useRef(null);
  const navigate = useNavigate();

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

  const importFile = async (file) => {
    if (!file) return;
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
  };

  const deleteDocument = async (document) => {
    if (!window.confirm(`Delete "${document.title}" for everyone it's shared with? This can't be undone.`)) return;
    try {
      await api(`/api/documents/${document.id}`, { method: 'DELETE' });
      await load();
    } catch (deleteError) {
      setError(describeError(deleteError));
    }
  };

  return (
    <main className="page">
      <div className="page-header">
        <div>
          <h1>Documents</h1>
          <p className="muted">Signed in as {user.name}.</p>
        </div>
        <div className="actions">
          <button type="button" className="button primary" onClick={createDocument} disabled={busy !== null}>
            {busy === 'create' ? 'Creating…' : 'New document'}
          </button>
          <button type="button" className="button" onClick={() => fileInput.current?.click()} disabled={busy !== null}>
            {busy === 'import' ? 'Importing…' : 'Import file'}
          </button>
          <input
            ref={fileInput}
            type="file"
            accept={ACCEPTED_TYPES}
            hidden
            onChange={(event) => importFile(event.target.files?.[0])}
            aria-label="Import a file"
          />
        </div>
      </div>
      <p className="hint">
        Import turns a <strong>.txt</strong>, <strong>.md</strong> or <strong>.docx</strong> file (up to 4 MB) into a new editable document. Headings,
        lists, bold, italic and underline are kept; images and tables in Word files are not imported.
      </p>

      {error && (
        <div className="banner error" role="alert">
          {error}
        </div>
      )}

      <SearchBox />

      {documents === null && !error && <p className="muted">Loading documents…</p>}

      {documents && (
        <>
          <DocumentSection
            title="My documents"
            empty="You don't own any documents yet. Create one or import a file."
            documents={documents.owned}
            renderMeta={(document) => (document.shareCount > 0 ? `Shared with ${document.shareCount}` : 'Private')}
            onDelete={deleteDocument}
          />
          <DocumentSection
            title="Shared with me"
            empty="Nothing has been shared with you yet."
            documents={documents.shared}
            renderMeta={(document) => `Owned by ${document.owner.name}`}
          />
        </>
      )}
    </main>
  );
}

function DocumentSection({ title, empty, documents, renderMeta, onDelete }) {
  return (
    <section className="doc-section">
      <h2>
        {title} <span className="count">{documents.length}</span>
      </h2>
      {documents.length === 0 ? (
        <p className="muted empty">{empty}</p>
      ) : (
        <ul className="doc-list">
          {documents.map((document) => (
            <li key={document.id} className="doc-row">
              <Link to={`/d/${document.id}`} className="doc-link">
                <span className="doc-icon" aria-hidden="true" />
                <span className="doc-title">{document.title}</span>
              </Link>
              <span className={`role-badge ${document.role}`}>{document.role}</span>
              <span className="muted small doc-meta">{renderMeta(document)}</span>
              <span className="muted small doc-updated">
                Edited {timeAgo(document.updatedAt)}
                {document.updatedBy ? ` by ${document.updatedBy}` : ''}
              </span>
              {onDelete && (
                <button type="button" className="button subtle danger small" onClick={() => onDelete(document)} aria-label={`Delete ${document.title}`}>
                  Delete
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const MATCH_LABEL = { 'semantic+keyword': 'Meaning + words', semantic: 'Similar meaning', keyword: 'Word match' };

function SearchBox() {
  const [query, setQuery] = useState('');
  const [state, setState] = useState({ status: 'idle' });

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
      <input
        type="search"
        className="search-input"
        placeholder="Search your documents by meaning or words, e.g. “audit logging for the hospital client”"
        value={query}
        maxLength={200}
        onChange={(event) => setQuery(event.target.value)}
        aria-label="Search documents"
      />
      {state.status === 'loading' && <p className="muted small">Searching…</p>}
      {state.status === 'error' && <p className="error-text small">{state.message}</p>}
      {state.status === 'done' && (
        <div className="search-results">
          <p className="muted small">
            {state.mode === 'hybrid' ? 'Semantic + keyword search' : 'Keyword search (semantic search unavailable right now)'} · only documents you can open
          </p>
          {state.evidence === 'none' ? (
            <p className="empty muted">No documents you have access to match this. Try different words.</p>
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
