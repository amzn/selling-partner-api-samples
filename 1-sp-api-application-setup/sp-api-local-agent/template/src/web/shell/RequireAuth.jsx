/**
 * Route guard. Redirects to /login when there is no signed-in user, preserving the
 * attempted location so login can send the user back. Waits for the initial /me check
 * so a signed-in user is not bounced to login on a hard refresh.
 */

import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "./AuthContext.jsx";

export function RequireAuth({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) return <div className="page muted">Loading…</div>;
  if (!user) return <Navigate to="/login" state={{ from: location }} replace />;
  return children;
}
