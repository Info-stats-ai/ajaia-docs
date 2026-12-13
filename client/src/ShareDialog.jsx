import { useEffect, useRef, useState } from 'react';
import { api, describeError, timeAgo } from './api.js';

const ACTION_TEXT = {
  create: (event) => `${event.actor} created the document`,
  import: (event) => `${event.actor} imported it from ${event.detail}`,
  rename: (event) => `${event.actor} renamed it to "${event.detail}"`,
  share: (event) => `${event.actor} gave ${event.target} ${event.detail} access`,
  change_role: (event) => `${event.actor} changed ${event.target} to ${event.detail}`,
  revoke: (event) => `${event.actor} removed ${event.target}'s access`,
  delete: (event) => `${event.actor} deleted the document`,
};

export default function ShareDialog({ documentId, currentUser, onClose }) {
  const [state, setState] = useState(null);
  const [users, setUsers] = useState([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('viewer');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef(null);

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
    Promise.all([api(`/api/documents/${documentId}/shares`), api('/api/users')])
      .then(([sharing, directory]) => {
        setState(sharing);
        setUsers(directory.users);
      })
      .catch((loadError) => setError(describeError(loadError)));
  }, [documentId]);

  const run = async (request) => {
    setBusy(true);
    setError(null);
    try {
      setState(await request());
      return true;
    } catch (requestError) {
      setError(describeError(requestError));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const share = async (event) => {
    event.preventDefault();
    const ok = await run(() => api(`/api/documents/${documentId}/shares`, { method: 'PUT', json: { email, role } }));
    if (ok) setEmail('');
  };

  const changeRole = (person, nextRole) =>
    run(() => api(`/api/documents/${documentId}/shares`, { method: 'PUT', json: { email: person.email, role: nextRole } }));

  const revoke = (person) => run(() => api(`/api/documents/${documentId}/shares/${person.userId}`, { method: 'DELETE' }));

  const sharedIds = new Set(state?.shares.map((person) => person.userId));
  const suggestions = users.filter((person) => person.id !== currentUser.id && !sharedIds.has(person.id));

  return (
    <dialog ref={dialog} className="dialog" onClose={onClose} aria-labelledby="share-title">
      <div className="dialog-header">
        <h2 id="share-title">Share document</h2>
        <button type="button" className="button subtle" onClick={() => dialog.current.close()} aria-label="Close">
          ✕
        </button>
      </div>

      <form className="share-form" onSubmit={share}>
        <input
          type="email"
          list="share-suggestions"
          placeholder="Add people by email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          aria-label="Email of the person to share with"
          required
        />
        <datalist id="share-suggestions">
          {suggestions.map((person) => (
            <option key={person.id} value={person.email}>
              {person.name}
            </option>
          ))}
        </datalist>
        <select value={role} onChange={(event) => setRole(event.target.value)} aria-label="Access level">
          <option value="viewer">Viewer</option>
          <option value="editor">Editor</option>
        </select>
        <button type="submit" className="button primary" disabled={busy || !email}>
          Share
        </button>
      </form>
      <p className="hint small">Viewers can read. Editors can read and edit. Only you, the owner, can share or delete.</p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}

      <h3>People with access</h3>
      <ul className="people">
        <li className="person">
          <span className="avatar" aria-hidden="true">{currentUser.name[0]}</span>
          <span className="person-name">
            {currentUser.name} <span className="muted small">(you)</span>
          </span>
          <span className="role-badge owner">owner</span>
        </li>
        {state?.shares.map((person) => (
          <li key={person.userId} className="person">
            <span className="avatar" aria-hidden="true">{person.name[0]}</span>
            <span className="person-name">
              {person.name} <span className="muted small block">{person.email}</span>
            </span>
            <select value={person.role} disabled={busy} onChange={(event) => changeRole(person, event.target.value)} aria-label={`Access for ${person.name}`}>
              <option value="viewer">Viewer</option>
              <option value="editor">Editor</option>
            </select>
            <button type="button" className="button subtle danger small" disabled={busy} onClick={() => revoke(person)}>
              Remove
            </button>
          </li>
        ))}
      </ul>

      <h3>Activity</h3>
      {state === null ? (
        <p className="muted small">Loading…</p>
      ) : (
        <ul className="activity">
          {state.activity.map((event, index) => (
            <li key={`${event.at}-${index}`} className="small">
              <span>{(ACTION_TEXT[event.action] ?? ((item) => `${item.actor}: ${item.action}`))(event)}</span>
              <span className="muted"> · {timeAgo(event.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </dialog>
  );
}
