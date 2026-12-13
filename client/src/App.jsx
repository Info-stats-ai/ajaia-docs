import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { Link, Route, Routes, useNavigate } from 'react-router-dom';
import { SIGNED_OUT_EVENT, api, describeError } from './api.js';
import { clearAllDrafts } from './documentSync.js';
import DocumentsPage from './DocumentsPage.jsx';
// The editor (ProseMirror/TipTap) is most of the bundle; the document list shouldn't wait for it.
const EditorPage = lazy(() => import('./EditorPage.jsx'));

export default function App() {
  const [user, setUser] = useState(undefined);

  useEffect(() => {
    api('/api/session')
      .then((body) => setUser(body.user))
      .catch(() => setUser(null));
    const onSignedOut = () => setUser(null);
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
  }, []);

  const signOut = useCallback(async () => {
    // Drafts are only kept for crash/offline recovery; don't leave document text on a shared machine.
    clearAllDrafts(window.localStorage, user.id);
    await api('/api/session', { method: 'DELETE' }).catch(() => {});
    setUser(null);
  }, [user]);

  if (user === undefined) return <div className="center-screen muted">Loading…</div>;
  if (user === null) return <SignInPage onSignedIn={setUser} />;

  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true" />
          Ajaia Docs
        </Link>
        <div className="topbar-user">
          <span className="avatar" aria-hidden="true">{user.name[0]}</span>
          <span className="topbar-name">{user.name}</span>
          <button type="button" className="button subtle" onClick={signOut}>
            Switch user
          </button>
        </div>
      </header>
      <Routes>
        <Route path="/" element={<DocumentsPage user={user} />} />
        <Route
          path="/d/:documentId"
          element={
            <Suspense fallback={<main className="page narrow muted">Opening editor…</main>}>
              <EditorPage user={user} />
            </Suspense>
          }
        />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  );
}

function NotFound() {
  return (
    <main className="page narrow">
      <h1>Page not found</h1>
      <Link to="/">Back to your documents</Link>
    </main>
  );
}

function SignInPage({ onSignedIn }) {
  const [accounts, setAccounts] = useState([]);
  const [email, setEmail] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    api('/api/demo-accounts')
      .then((body) => setAccounts(body.accounts))
      .catch((loadError) => setError(describeError(loadError)));
  }, []);

  const signIn = async (address) => {
    setBusy(true);
    setError(null);
    try {
      const body = await api('/api/session', { method: 'POST', json: { email: address } });
      onSignedIn(body.user);
      navigate(window.location.pathname === '/' ? '/' : window.location.pathname, { replace: true });
    } catch (signInError) {
      setError(describeError(signInError));
    } finally {
      setBusy(false);
    }
  };

  const blurbs = {
    'alice@example.com': 'Owns "Welcome to Ajaia Docs" (Bob can edit). Can view Bob\'s Q3 notes.',
    'bob@example.com': 'Owns "Q3 planning notes" (Alice can view). Editor on Alice\'s welcome doc.',
    'carol@example.com': 'Starts with nothing shared. Use her to test granting and revoking access.',
  };

  const roles = {
    'alice@example.com': ['Owner', 'Viewer'],
    'bob@example.com': ['Owner', 'Editor'],
    'carol@example.com': ['New user'],
  };

  return (
    <main className="signin">
      <section className="signin-hero">
        <div className="brand large">
          <span className="brand-mark" aria-hidden="true" />
          Ajaia Docs
        </div>
        <h1>Write together. Share safely. Never lose a word.</h1>
        <p className="lead">A focused document editor for teams that handle client work. Every save is versioned, every share is audited, and nobody sees what they shouldn't.</p>
        <ul className="feature-list">
          <li>
            <span className="feature-icon" aria-hidden="true">✓</span>
            <span>
              <strong>Autosave that survives bad Wi-Fi.</strong> Edits stay on your device until the server has them.
            </span>
          </li>
          <li>
            <span className="feature-icon" aria-hidden="true">✓</span>
            <span>
              <strong>Owner, Editor, Viewer.</strong> Clear roles, with an activity log for every share.
            </span>
          </li>
          <li>
            <span className="feature-icon" aria-hidden="true">✓</span>
            <span>
              <strong>Bring your files.</strong> Import .docx, .md and .txt with formatting kept.
            </span>
          </li>
          <li>
            <span className="feature-icon" aria-hidden="true">✓</span>
            <span>
              <strong>No silent overwrites.</strong> If two people save at once, you choose what to keep.
            </span>
          </li>
        </ul>
      </section>

      <section className="signin-card" aria-labelledby="signin-title">
        <h2 id="signin-title">Choose a demo account</h2>
        <p className="muted small">No password needed. Open a private window as a second person to see sharing from both sides.</p>
        <div className="account-list">
          {accounts.length === 0 && !error && [0, 1, 2].map((index) => <div key={index} className="account skeleton" />)}
          {accounts.map((account) => (
            <button type="button" key={account.id} className="account" disabled={busy} onClick={() => signIn(account.email)}>
              <span className="avatar large" aria-hidden="true">{account.name[0]}</span>
              <span className="account-text">
                <span className="account-name">
                  <strong>{account.name}</strong>
                  {(roles[account.email] ?? []).map((role) => (
                    <span key={role} className="chip">{role}</span>
                  ))}
                </span>
                <span className="muted small block">{account.email}</span>
                <span className="small block">{blurbs[account.email]}</span>
              </span>
              <span className="account-arrow" aria-hidden="true">→</span>
            </button>
          ))}
        </div>
        <form
          className="inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            signIn(email);
          }}
        >
          <input type="email" placeholder="or type a demo email" value={email} onChange={(event) => setEmail(event.target.value)} aria-label="Email" />
          <button type="submit" className="button" disabled={busy || !email}>
            Sign in
          </button>
        </form>
        {error && <p className="error-text" role="alert">{error}</p>}
      </section>
    </main>
  );
}
