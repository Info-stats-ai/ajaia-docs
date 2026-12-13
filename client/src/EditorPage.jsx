import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { api, describeError, timeAgo } from './api.js';
import { createDocumentSync, readDraft } from './documentSync.js';
import ShareDialog from './ShareDialog.jsx';

const REMOTE_CHECK_INTERVAL_MS = 15_000;

export default function EditorPage({ user }) {
  const { documentId } = useParams();
  const [document, setDocument] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setDocument(null);
    setError(null);
    api(`/api/documents/${documentId}`)
      .then((body) => !cancelled && setDocument(body.document))
      .catch((loadError) => !cancelled && setError(loadError));
    return () => {
      cancelled = true;
    };
  }, [documentId]);

  if (error) {
    return (
      <main className="page narrow">
        <h1>{error.status === 404 ? "This document isn't available" : "Couldn't open this document"}</h1>
        <p className="muted">{describeError(error)}</p>
        <Link to="/" className="button">
          Back to documents
        </Link>
      </main>
    );
  }
  if (!document) return <main className="page narrow muted">Opening document…</main>;
  return <DocumentEditor key={document.id} user={user} initialDocument={document} />;
}

const STATUS_TEXT = {
  saved: 'All changes saved',
  dirty: 'Unsaved changes…',
  saving: 'Saving…',
  retrying: 'Connection problem, retrying…',
  offline: 'Offline: changes kept on this device',
  conflict: 'Not saved: newer version exists',
  read_only: 'View only',
  no_access: 'Access removed',
  error: 'Not saved',
  signed_out: 'Signed out',
};

function DocumentEditor({ user, initialDocument }) {
  const [meta, setMeta] = useState(initialDocument);
  const [title, setTitle] = useState(initialDocument.title);
  const [titleHint, setTitleHint] = useState(null);
  const [syncState, setSyncState] = useState({ status: 'saved', lastSavedAt: null });
  const [notice, setNotice] = useState(null);
  const [remoteGone, setRemoteGone] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const syncRef = useRef(null);

  const [draft, setDraft] = useState(() => {
    const stored = readDraft(window.localStorage, user.id, initialDocument.id);
    const differs = stored && ((stored.content !== undefined && stored.content !== initialDocument.content) || (stored.title !== undefined && stored.title !== initialDocument.title));
    return differs ? stored : null;
  });

  const isOwner = meta.role === 'owner';
  const readOnly = meta.role === 'viewer' || syncState.status === 'read_only' || syncState.status === 'no_access' || remoteGone;

  const editor = useEditor({
    extensions: [StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false, autolink: true } })],
    content: initialDocument.content,
    editable: initialDocument.role !== 'viewer',
    editorProps: { attributes: { class: 'prose', 'aria-label': 'Document body', spellcheck: 'true' } },
    onUpdate: ({ editor: current }) => {
      if (current.isEditable) syncRef.current?.edit({ content: current.getHTML() });
    },
  });

  useEffect(() => {
    const sync = createDocumentSync({
      userId: user.id,
      documentId: initialDocument.id,
      version: initialDocument.version,
      saved: { title: initialDocument.title, content: initialDocument.content },
      save: async (payload, attempt) => {
        const body = await api(`/api/documents/${initialDocument.id}`, {
          method: 'PATCH',
          json: payload,
          headers: attempt > 0 ? { 'x-retry-attempt': String(attempt) } : {},
        });
        return body.document;
      },
      onState: setSyncState,
      onSaved: (saved) => setMeta((previous) => ({ ...previous, ...saved, content: undefined })),
    });
    syncRef.current = sync;
    return () => {
      // Leaving the page: push any pending edits now rather than waiting for the debounce.
      Promise.resolve(sync.flushNow()).finally(() => sync.dispose());
    };
    // initialDocument is fixed for this component's lifetime (it is keyed by document id).
  }, [user.id, initialDocument.id]);

  useEffect(() => {
    // Second argument false: TipTap otherwise emits an "update" event, which would queue a save.
    editor?.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  useEffect(() => {
    const warnIfUnsaved = (event) => {
      if (syncRef.current?.hasUnsavedChanges()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    const onOnline = () => syncRef.current?.retryNow();
    window.addEventListener('beforeunload', warnIfUnsaved);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('beforeunload', warnIfUnsaved);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  // Explicit invalidation of stale state: when the tab regains focus (and every 15 s while visible),
  // ask the server for the document's version. If someone else saved and we have nothing pending,
  // pull their version in; if our access changed, reflect it immediately.
  const checkRemote = useCallback(async () => {
    const sync = syncRef.current;
    if (!sync || !editor || window.document.visibilityState !== 'visible' || sync.hasUnsavedChanges() || remoteGone) return;
    try {
      const { document: remote } = await api(`/api/documents/${initialDocument.id}/meta`);
      setMeta((previous) => ({ ...previous, role: remote.role }));
      if (remote.version > sync.version && !sync.hasUnsavedChanges()) {
        const { document: latest } = await api(`/api/documents/${initialDocument.id}`);
        if (sync.hasUnsavedChanges()) return;
        editor.commands.setContent(latest.content, { emitUpdate: false });
        sync.acceptRemoteVersion(latest.version, latest);
        setTitle(latest.title);
        setMeta(latest);
        setNotice(`Updated with ${latest.updatedBy ?? 'a collaborator'}'s latest changes.`);
      }
    } catch (checkError) {
      if (checkError.status === 404) setRemoteGone(true);
    }
  }, [editor, initialDocument.id, remoteGone]);

  useEffect(() => {
    const onVisible = () => checkRemote();
    window.addEventListener('focus', onVisible);
    window.document.addEventListener('visibilitychange', onVisible);
    const interval = window.setInterval(checkRemote, REMOTE_CHECK_INTERVAL_MS);
    return () => {
      window.removeEventListener('focus', onVisible);
      window.document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(interval);
    };
  }, [checkRemote]);

  const onTitleChange = (value) => {
    setTitle(value);
    if (value.trim().length === 0) {
      setTitleHint('A title is required. It will save once you type one.');
      return;
    }
    if (value.trim().length > 200) {
      setTitleHint('Titles can be at most 200 characters.');
      return;
    }
    setTitleHint(null);
    syncRef.current?.edit({ title: value.trim() });
  };

  const restoreDraft = () => {
    const sync = syncRef.current;
    // Re-base on the version the draft was written against, so if someone else saved since then
    // the server answers with a conflict instead of us silently overwriting their work.
    sync.acceptRemoteVersion(draft.baseVersion);
    if (draft.content !== undefined) editor.commands.setContent(draft.content, { emitUpdate: false });
    if (draft.title !== undefined) setTitle(draft.title);
    sync.edit({ ...(draft.content !== undefined ? { content: draft.content } : {}), ...(draft.title !== undefined ? { title: draft.title } : {}) });
    sync.flushNow();
    setDraft(null);
  };

  const discardDraft = () => {
    window.localStorage.removeItem(`ajaia:draft:${user.id}:${initialDocument.id}`);
    setDraft(null);
  };

  const loadTheirs = () => {
    const theirs = syncRef.current.loadTheirs();
    editor.commands.setContent(theirs.content, { emitUpdate: false });
    setTitle(theirs.title);
    setMeta(theirs);
  };

  const statusText = useMemo(() => {
    if (syncState.status === 'saved' && syncState.lastSavedAt) return `Saved ${timeAgo(new Date(syncState.lastSavedAt).toISOString())}`;
    return STATUS_TEXT[syncState.status] ?? syncState.status;
  }, [syncState]);

  return (
    <main className="editor-page">
      <div className="editor-header">
        <Link to="/" className="back-link" aria-label="Back to documents">
          ← Documents
        </Link>
        <div className="title-block">
          <input
            className="title-input"
            value={title}
            onChange={(event) => onTitleChange(event.target.value)}
            readOnly={readOnly}
            aria-label="Document title"
            maxLength={220}
          />
          <div className="title-meta small muted">
            <span className={`role-badge ${meta.role}`}>{meta.role}</span>
            {!isOwner && <span>Owned by {meta.owner.name}</span>}
            <span>
              Last edit {timeAgo(meta.updatedAt)}
              {meta.updatedBy ? ` by ${meta.updatedBy}` : ''}
            </span>
          </div>
          {titleHint && <div className="error-text small">{titleHint}</div>}
        </div>
        <div className="editor-actions">
          <span className={`save-status ${syncState.status}`} role="status" aria-live="polite" title={syncState.message ?? undefined}>
            {statusText}
          </span>
          {(syncState.status === 'offline' || syncState.status === 'retrying') && (
            <button type="button" className="button small" onClick={() => syncRef.current.retryNow()}>
              Retry now
            </button>
          )}
          {isOwner && (
            <button type="button" className="button primary" onClick={() => setShareOpen(true)}>
              Share
            </button>
          )}
        </div>
      </div>

      <div className="banners">
        {draft && (
          <div className="banner warning">
            <span>
              This device has unsaved changes from {timeAgo(draft.savedAt)} that never reached the server.
            </span>
            <span className="banner-actions">
              <button type="button" className="button small primary" onClick={restoreDraft}>
                Restore them
              </button>
              <button type="button" className="button small subtle" onClick={discardDraft}>
                Discard
              </button>
            </span>
          </div>
        )}
        {syncState.status === 'conflict' && (
          <div className="banner warning" role="alert">
            <span>
              <strong>{syncState.serverDocument?.updatedBy ?? 'Someone'}</strong> saved a newer version while you were editing. Your changes are kept on this
              device until you choose.
            </span>
            <span className="banner-actions">
              <button type="button" className="button small" onClick={loadTheirs}>
                Load their version
              </button>
              <button type="button" className="button small primary" onClick={() => syncRef.current.keepMine()}>
                Keep mine (overwrite)
              </button>
            </span>
          </div>
        )}
        {(syncState.status === 'no_access' || remoteGone) && (
          <div className="banner error" role="alert">
            You no longer have access to this document. Anything unsaved is kept on this device. <Link to="/">Back to documents</Link>
          </div>
        )}
        {syncState.status === 'read_only' && meta.role !== 'viewer' && (
          <div className="banner info" role="alert">
            Your access was changed to view-only, so editing is turned off. Unsaved edits are kept on this device.
          </div>
        )}
        {syncState.status === 'offline' && (
          <div className="banner info">
            Can't reach the server. Keep writing: every change is saved on this device and will sync automatically. Next attempt{' '}
            {syncState.retryAt ? `in ${Math.max(1, Math.round((syncState.retryAt - Date.now()) / 1000))} s` : 'soon'}.
          </div>
        )}
        {syncState.status === 'error' && <div className="banner error">{syncState.message}</div>}
        {meta.role === 'viewer' && <div className="banner info">You can view this document. Ask {meta.owner.name} for edit access to make changes.</div>}
        {notice && (
          <div className="banner info">
            {notice}{' '}
            <button type="button" className="button small subtle" onClick={() => setNotice(null)}>
              Dismiss
            </button>
          </div>
        )}
      </div>

      {!readOnly && editor && <Toolbar editor={editor} />}
      <div className="paper">
        <EditorContent editor={editor} />
      </div>

      {shareOpen && <ShareDialog documentId={initialDocument.id} currentUser={user} onClose={() => setShareOpen(false)} />}
    </main>
  );
}

function Toolbar({ editor }) {
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      underline: current.isActive('underline'),
      h1: current.isActive('heading', { level: 1 }),
      h2: current.isActive('heading', { level: 2 }),
      h3: current.isActive('heading', { level: 3 }),
      paragraph: current.isActive('paragraph'),
      bulletList: current.isActive('bulletList'),
      orderedList: current.isActive('orderedList'),
      canUndo: current.can().undo(),
      canRedo: current.can().redo(),
    }),
  });

  const chain = () => editor.chain().focus();
  const buttons = [
    { label: 'B', title: 'Bold (Ctrl/Cmd+B)', isActive: active.bold, run: () => chain().toggleBold().run(), className: 'bold' },
    { label: 'I', title: 'Italic (Ctrl/Cmd+I)', isActive: active.italic, run: () => chain().toggleItalic().run(), className: 'italic' },
    { label: 'U', title: 'Underline (Ctrl/Cmd+U)', isActive: active.underline, run: () => chain().toggleUnderline().run(), className: 'underline' },
    'divider',
    { label: 'Normal', title: 'Normal text', isActive: active.paragraph, run: () => chain().setParagraph().run() },
    { label: 'H1', title: 'Heading 1', isActive: active.h1, run: () => chain().toggleHeading({ level: 1 }).run() },
    { label: 'H2', title: 'Heading 2', isActive: active.h2, run: () => chain().toggleHeading({ level: 2 }).run() },
    { label: 'H3', title: 'Heading 3', isActive: active.h3, run: () => chain().toggleHeading({ level: 3 }).run() },
    'divider',
    { label: '• List', title: 'Bulleted list', isActive: active.bulletList, run: () => chain().toggleBulletList().run() },
    { label: '1. List', title: 'Numbered list', isActive: active.orderedList, run: () => chain().toggleOrderedList().run() },
    'divider',
    { label: '↺', title: 'Undo (Ctrl/Cmd+Z)', disabled: !active.canUndo, run: () => chain().undo().run() },
    { label: '↻', title: 'Redo (Ctrl/Cmd+Shift+Z)', disabled: !active.canRedo, run: () => chain().redo().run() },
  ];

  return (
    <div className="toolbar" role="toolbar" aria-label="Formatting">
      {buttons.map((button, index) =>
        button === 'divider' ? (
          <span key={`divider-${index}`} className="toolbar-divider" aria-hidden="true" />
        ) : (
          <button
            key={button.title}
            type="button"
            className={`tool ${button.className ?? ''} ${button.isActive ? 'active' : ''}`}
            title={button.title}
            aria-label={button.title}
            aria-pressed={button.isActive ?? undefined}
            disabled={button.disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={button.run}
          >
            {button.label}
          </button>
        ),
      )}
    </div>
  );
}
