/**
 * Partner Management (Settings → Partner).
 *
 * The partners table from the design — Partner Name · Partner ID · Actions — plus the
 * register form and the connectivity/token actions carried over from the earlier
 * baseline. Partners are workspace-level and shared across users.
 *
 * Actions:
 *   Edit      — rename / change marketplace / set status
 *   Authorize — start the LWA consent flow (or note the sandbox limitation)
 *   Remove    — delete the partner
 */

import { useEffect, useState } from "react";
import { api } from "../lib/api.js";
import { usePartner } from "../shell/PartnerContext.jsx";

export function PartnerManagement() {
  const { reload } = usePartner();
  const [partners, setPartners] = useState([]);
  const [config, setConfig] = useState({});
  const [output, setOutput] = useState("Ready.");
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({ name: "", type: "seller", marketplace: "US", refreshToken: "" });

  async function refresh() {
    const [{ partners = [] }, cfg] = await Promise.all([api("/api/partners"), api("/api/config")]);
    setPartners(partners);
    setConfig(cfg);
    reload().catch(() => {});
  }

  useEffect(() => {
    refresh().catch((err) => setOutput(err.message));
  }, []);

  function show(value) {
    setOutput(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  }

  async function run(fn) {
    try {
      const result = await fn();
      if (result !== undefined) show(result);
      await refresh();
    } catch (err) {
      show(err.body || err.message);
    }
  }

  async function onRegister(e) {
    e.preventDefault();
    if (!form.name.trim()) return show("A name is required.");
    const body = { name: form.name.trim(), type: form.type, marketplace: form.marketplace };
    if (form.refreshToken.trim()) body.refreshToken = form.refreshToken.trim();
    await run(() => api("/api/partners", { method: "POST", body }));
    setForm({ name: "", type: "seller", marketplace: "US", refreshToken: "" });
  }

  async function onAuthorize(partner) {
    const result = await api(`/oauth/authorize?partnerId=${partner.partnerId}`);
    if (result.authorizationUrl && !config.isSandbox) {
      window.open(result.authorizationUrl, "_blank");
      show(result);
    } else {
      show({
        ...result,
        note: "Sandbox mode: the consent page is on Amazon and cannot be stubbed. Register a partner with a refresh token instead, or switch to live mode to complete this flow.",
      });
    }
  }

  async function onEditSave(e) {
    e.preventDefault();
    const patch = { name: editing.name, marketplace: editing.marketplace, status: editing.status };
    await run(() => api(`/api/partners/${editing.partnerId}`, { method: "PATCH", body: patch }));
    setEditing(null);
  }

  const marketplaceOptions = (config.regions || []).flatMap((r) =>
    r.marketplaces.map((m) => ({ value: m.country, label: `${m.country} — ${m.name}` }))
  );

  return (
    <div className="page" style={{ display: "grid", gap: 20 }}>
      <div className="panel">
        <h2>Register a selling partner</h2>
        <form onSubmit={onRegister} style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 12, alignItems: "end" }}>
          <div>
            <label className="field">Name</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Acme Trading" />
          </div>
          <div>
            <label className="field">Type</label>
            <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
              <option value="seller">Seller</option>
              <option value="vendor">Vendor</option>
            </select>
          </div>
          <div>
            <label className="field">Marketplace</label>
            <select value={form.marketplace} onChange={(e) => setForm({ ...form, marketplace: e.target.value })}>
              {marketplaceOptions.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </div>
          <div style={{ gridColumn: "1 / -1" }}>
            <label className="field">Refresh token (optional — leave blank to use the OAuth flow)</label>
            <input value={form.refreshToken} onChange={(e) => setForm({ ...form, refreshToken: e.target.value })} placeholder="Atzr|…" />
          </div>
          <div className="row" style={{ gridColumn: "1 / -1" }}>
            <button className="primary" type="submit">Register</button>
          </div>
        </form>
      </div>

      <div className="panel">
        <h2>Partners</h2>
        <table>
          <thead>
            <tr><th>Partner Name</th><th>Partner ID</th><th>Marketplace</th><th>Status</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {partners.map((p) => (
              <tr key={p.partnerId}>
                <td>{p.name}</td>
                <td><code>{p.partnerId}</code></td>
                <td>{p.marketplace || "—"}</td>
                <td><span className={`status ${p.status}`}>{p.status}</span></td>
                <td>
                  <button className="link" onClick={() => setEditing({ ...p })}>Edit</button> |{" "}
                  <button className="link" onClick={() => run(() => onAuthorize(p))}>Authorize</button> |{" "}
                  <button className="link" onClick={() => run(() => api(`/api/partners/${p.partnerId}`, { method: "DELETE" }).then(() => "Removed."))}>Remove</button>
                  <div className="row" style={{ marginTop: 4 }}>
                    <button className="link" onClick={() => run(() => api(`/api/tokens/${p.partnerId}/test`, { method: "POST" }))}>Test</button> |{" "}
                    <button className="link" onClick={() => run(() => api(`/api/tokens/${p.partnerId}/refresh`, { method: "POST" }))}>Refresh</button> |{" "}
                    <button className="link" onClick={() => run(() => api(`/api/partners/${p.partnerId}/token-history`))}>History</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {partners.length === 0 && <p className="empty">No partners yet.</p>}
      </div>

      {editing && (
        <div className="panel">
          <h2>Edit {editing.name}</h2>
          <form onSubmit={onEditSave} style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 12, alignItems: "end" }}>
            <div>
              <label className="field">Name</label>
              <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            </div>
            <div>
              <label className="field">Marketplace</label>
              <select value={editing.marketplace} onChange={(e) => setEditing({ ...editing, marketplace: e.target.value })}>
                {marketplaceOptions.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </div>
            <div>
              <label className="field">Status</label>
              <select value={editing.status} onChange={(e) => setEditing({ ...editing, status: e.target.value })}>
                {["ACTIVE", "PENDING_AUTH", "INACTIVE", "REVOKED"].map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div className="row" style={{ gridColumn: "1 / -1" }}>
              <button className="primary" type="submit">Save</button>
              <button type="button" onClick={() => setEditing(null)}>Cancel</button>
            </div>
          </form>
        </div>
      )}

      <div className="panel">
        <h2>Response</h2>
        <pre>{output}</pre>
      </div>
    </div>
  );
}
