/**
 * Reset Password (Settings → Reset Password). Changes the signed-in user's own password
 * via /api/auth/reset-password, which requires the current password.
 */

import { useState } from "react";
import { api } from "../lib/api.js";

export function ResetPassword() {
  const [currentPassword, setCurrent] = useState("");
  const [newPassword, setNew] = useState("");
  const [confirm, setConfirm] = useState("");
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);

  async function onSubmit(e) {
    e.preventDefault();
    setMessage(null);
    setError(null);
    if (newPassword !== confirm) return setError("New passwords do not match.");
    try {
      await api("/api/auth/reset-password", { method: "POST", body: { currentPassword, newPassword } });
      setMessage("Password updated.");
      setCurrent(""); setNew(""); setConfirm("");
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="page">
      <form className="panel" onSubmit={onSubmit} style={{ maxWidth: 480 }}>
        <h2>Reset Password</h2>
        <label className="field">Current password</label>
        <input type="password" value={currentPassword} onChange={(e) => setCurrent(e.target.value)} />
        <label className="field">New password</label>
        <input type="password" value={newPassword} onChange={(e) => setNew(e.target.value)} />
        <label className="field">Confirm new password</label>
        <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        {message && <p className="notice" style={{ color: "var(--ok)" }}>{message}</p>}
        {error && <p className="error">{error}</p>}
        <div className="row">
          <button className="primary" type="submit">Update password</button>
        </div>
      </form>
    </div>
  );
}
