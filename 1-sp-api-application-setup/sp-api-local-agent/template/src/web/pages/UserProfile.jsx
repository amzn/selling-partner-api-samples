/**
 * User Profile (Settings → User Profile). Read-only view of the signed-in user, plus a
 * link to change the password. Extend this with whatever profile fields an application
 * needs.
 */

import { Link } from "react-router-dom";
import { useAuth } from "../shell/AuthContext.jsx";

export function UserProfile() {
  const { user } = useAuth();
  if (!user) return null;

  return (
    <div className="page">
      <div className="panel" style={{ maxWidth: 480 }}>
        <h2>User Profile</h2>
        <table>
          <tbody>
            <tr><th>Username</th><td>{user.username}</td></tr>
            <tr><th>Display name</th><td>{user.displayName}</td></tr>
            <tr><th>Role</th><td>{user.role}</td></tr>
            <tr><th>Created</th><td>{user.createdAt}</td></tr>
          </tbody>
        </table>
        <div className="row">
          <Link to="/reset-password"><button>Reset password</button></Link>
        </div>
      </div>
    </div>
  );
}
