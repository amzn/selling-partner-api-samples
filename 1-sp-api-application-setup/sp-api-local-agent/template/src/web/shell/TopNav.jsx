/**
 * The top navigation bar, present on every authenticated screen.
 *
 * Left: a Partner selector that sets the active partner shared to all applications.
 * Right: a Settings menu (App Settings, User Profile, Partner management, Reset Password,
 * Sign Out) and
 * a profile avatar. This is the fixed shell — an application renders below it and never
 * needs to reproduce it.
 */

import { Link, NavLink, useNavigate } from "react-router-dom";
import { Menu } from "./Menu.jsx";
import { useAuth } from "./AuthContext.jsx";
import { usePartner } from "./PartnerContext.jsx";

export function TopNav() {
  const { user, logout } = useAuth();
  const { partners, activePartner, setActiveId } = usePartner();
  const navigate = useNavigate();

  async function onSignOut() {
    await logout();
    navigate("/login");
  }

  const initials = (user?.displayName || user?.username || "?").slice(0, 1).toUpperCase();

  return (
    <nav className="topnav">
      <Link to="/" className="brand">SP-API App</Link>

      <div className="selector">
        <label htmlFor="partner-select">Partner</label>
        {partners.length ? (
          <select
            id="partner-select"
            value={activePartner?.partnerId || ""}
            onChange={(e) => setActiveId(e.target.value)}
            style={{ width: "auto" }}
          >
            {partners.map((p) => (
              <option key={p.partnerId} value={p.partnerId}>{p.name}</option>
            ))}
          </select>
        ) : (
          <Link to="/partners" className="muted">No partners — add one</Link>
        )}
      </div>

      <div className="spacer" />

      <Menu trigger={<button>Settings ▾</button>}>
        <NavLink to="/settings">App Settings</NavLink>
        <NavLink to="/profile">User Profile</NavLink>
        <NavLink to="/partners">Partner</NavLink>
        <NavLink to="/reset-password">Reset Password</NavLink>
        <div className="sep" />
        <button onClick={onSignOut}>Sign Out</button>
      </Menu>

      <Menu trigger={<div className="avatar" title={user?.username}>{initials}</div>}>
        <NavLink to="/profile">{user?.displayName || user?.username}</NavLink>
        <div className="sep" />
        <button onClick={onSignOut}>Sign Out</button>
      </Menu>
    </nav>
  );
}
