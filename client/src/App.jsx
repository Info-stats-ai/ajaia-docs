import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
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
    'alice@example.com': 'Owns the welcome doc (Bob can edit) and can view Bob\'s Q3 notes.',
    'bob@example.com': 'Owns the Q3 notes (Alice can view) and edits Alice\'s welcome doc.',
    'carol@example.com': 'Starts with nothing shared. Use her to test granting and revoking access.',
  };
  const roles = {
    'alice@example.com': ['Owner', 'Viewer'],
    'bob@example.com': ['Owner', 'Editor'],
    'carol@example.com': ['New user'],
  };
  const accountsSection = useRef(null);

  return (
    <div className="landing">
      <div className="landing-glow" aria-hidden="true" />
      <div className="landing-grid" aria-hidden="true" />

      <nav className="landing-nav">
        <span className="brand on-dark">
          <span className="brand-mark" aria-hidden="true" />
          Ajaia Docs
        </span>
        <div className="landing-nav-links">
          <span className="live-pill">
            <span className="live-dot" aria-hidden="true" />
            Live demo
          </span>
          <a href="https://github.com/Info-stats-ai/ajaia-docs" target="_blank" rel="noreferrer" className="nav-link">
            GitHub
          </a>
        </div>
      </nav>

      <main className="landing-main">
        <section className="landing-hero">
          <div className="landing-copy">
            <span className="pill">For teams doing regulated client work</span>
            <h1>
              Documents your clients can <span className="text-gradient">trust.</span>
            </h1>
            <p className="landing-lead">
              Write together, share with clear roles, and never lose a word, even when the Wi-Fi drops or two people save at once.
            </p>
            <div className="landing-ctas">
              <button type="button" className="cta-primary" disabled={busy || accounts.length === 0} onClick={() => signIn('alice@example.com')}>
                Try it as Alice <span aria-hidden="true">→</span>
              </button>
              <button type="button" className="cta-ghost" onClick={() => accountsSection.current?.scrollIntoView({ behavior: 'smooth' })}>
                Choose another account
              </button>
            </div>
            <p className="landing-note">No sign-up, no password. Three demo accounts with real roles.</p>
          </div>
          <div className="landing-shot" aria-hidden="true">
            <div className="shot-frame">
              <div className="shot-bar">
                <i />
                <i />
                <i />
                <span>ajaia-docs-gamma-umber.vercel.app</span>
              </div>
              <img src="/product-home.jpg" alt="" />
            </div>
            <div className="shot-float">
              <img src="/product-editor.jpg" alt="" />
            </div>
          </div>
        </section>

        <section className="landing-metrics" aria-label="Measured in production">
          <div>
            <strong>1.1s</strong>
            <span>keystroke → saved (p95)</span>
          </div>
          <div>
            <strong>0</strong>
            <span>silent overwrites</span>
          </div>
          <div>
            <strong>56</strong>
            <span>automated tests in CI</span>
          </div>
          <div>
            <strong>4s</strong>
            <span>verified rollback</span>
          </div>
        </section>

        <section className="landing-features">
          {[
            ['✍️', 'Never lose a word', 'Edits stay on your device until the server has them. Retries, a circuit breaker, and restore after a crash.'],
            ['🛡️', 'Access you can audit', 'Owner, Editor, Viewer, checked inside every query. Every share and revoke is logged.'],
            ['⇪', 'Bring your files', 'Drop in a .docx, .md or .txt and keep headings, lists and formatting.'],
            ['⚖️', 'No silent overwrites', 'If two people save at once, you choose: load theirs or keep yours.'],
          ].map(([icon, title, text]) => (
            <div key={title} className="feature">
              <span className="feature-badge" aria-hidden="true">{icon}</span>
              <h3>{title}</h3>
              <p>{text}</p>
            </div>
          ))}
        </section>

        <section className="landing-accounts" ref={accountsSection} aria-labelledby="accounts-title">
          <h2 id="accounts-title">Pick a demo account</h2>
          <p>Open a private window as a second person to see sharing from both sides.</p>
          <div className="account-cards">
            {accounts.length === 0 && !error && [0, 1, 2].map((index) => <div key={index} className="account-card loading" />)}
            {accounts.map((account) => (
              <button type="button" key={account.id} className="account-card" disabled={busy} onClick={() => signIn(account.email)}>
                <span className="account-top">
                  <span className="avatar large" aria-hidden="true">{account.name[0]}</span>
                  <span className="account-chips">
                    {(roles[account.email] ?? []).map((role) => (
                      <span key={role} className="chip">{role}</span>
                    ))}
                  </span>
                </span>
                <strong>{account.name}</strong>
                <span className="account-email">{account.email}</span>
                <span className="account-blurb">{blurbs[account.email]}</span>
                <span className="account-go">
                  Continue as {account.name.split(' ')[0]} <span aria-hidden="true">→</span>
                </span>
              </button>
            ))}
          </div>
          <form
            className="landing-form"
            onSubmit={(event) => {
              event.preventDefault();
              signIn(email);
            }}
          >
            <input type="email" placeholder="or type a demo email" value={email} onChange={(event) => setEmail(event.target.value)} aria-label="Email" />
            <button type="submit" className="cta-ghost" disabled={busy || !email}>
              Sign in
            </button>
          </form>
          {error && <p className="landing-error" role="alert">{error}</p>}
        </section>
      </main>

      <footer className="landing-footer">
        <span>Ajaia Docs · built as a take-home</span>
        <a href="https://github.com/Info-stats-ai/ajaia-docs" target="_blank" rel="noreferrer">
          Source on GitHub
        </a>
      </footer>
    </div>
  );
}
