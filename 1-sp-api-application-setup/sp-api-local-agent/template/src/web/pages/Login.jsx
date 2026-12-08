/**
 * Login screen. Posts credentials to /api/auth/login and, on success, redirects to
 * wherever the user was heading (or home). A seeded dev user from .env makes a fresh
 * scaffold usable without any setup.
 *
 * `?next=` carries a server route to resume after sign-in: the App Store flow sends an
 * anonymous partner here and continues at /oauth/appstore once they are signed in. Only that
 * route is accepted, so the parameter cannot be turned into an open redirect.
 */

import { useEffect, useState } from "react";
import { useNavigate, useLocation, Navigate } from "react-router-dom";
import { useAuth } from "../shell/AuthContext.jsx";

/** Return `next` if it is the App Store entry point on this origin, else null. */
function resumeTarget(search) {
  const next = new URLSearchParams(search).get("next");
  if (!next) return null;
  try {
    const url = new URL(next, window.location.origin);
    if (url.origin !== window.location.origin || url.pathname !== "/oauth/appstore") return null;
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

export function Login() {
  const { user, login } = useAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const from = location.state?.from?.pathname || "/";
  const resume = resumeTarget(location.search);

  // A server route, not a client-side one, so leave the SPA with a full navigation.
  useEffect(() => {
    if (user && resume) window.location.replace(resume);
  }, [user, resume]);

  if (user && resume) return null;
  if (user) return <Navigate to={from} replace />;

  async function onSubmit(e) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await login(username.trim(), password);
      // With a resume target, the effect above takes over once `user` is set.
      if (!resume) navigate(from, { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-screen">
      <form className="panel auth-card" onSubmit={onSubmit}>
        <h1>Sign in</h1>
        <p className="notice">SP-API application baseline.</p>
        <label className="field" htmlFor="username">Username</label>
        <input id="username" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
        <label className="field" htmlFor="password">Password</label>
        <input id="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && <p className="error">{error}</p>}
        <div className="row">
          <button className="primary" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        </div>
      </form>
    </div>
  );
}
