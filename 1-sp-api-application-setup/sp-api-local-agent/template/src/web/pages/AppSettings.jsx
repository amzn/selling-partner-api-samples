/**
 * App Settings (Settings → App Settings). Read-only view of the effective, non-secret
 * configuration the server is running with: mode, endpoints, OAuth redirect URI, and
 * which credentials are present. Nothing here is a secret value — it mirrors the startup
 * banner so a developer can see exactly where requests go and what is wired up.
 *
 * Everything comes from GET /api/config (the `settings` block). This page never edits
 * configuration: settings live in .env and take effect on restart.
 */

import { useEffect, useState } from "react";
import { api } from "../lib/api.js";

/** Present a boolean as a readable yes/no rather than "true"/"false". */
function YesNo({ value }) {
  return <td>{value ? "Yes" : "No"}</td>;
}

export function AppSettings() {
  const [config, setConfig] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    api("/api/config")
      .then(setConfig)
      .catch((err) => setError(err.message));
  }, []);

  if (error) return <div className="page"><div className="panel">Failed to load settings: {error}</div></div>;
  if (!config) return <div className="page"><div className="panel">Loading…</div></div>;

  const s = config.settings;
  const endpoints = s.apiEndpoints || {};

  return (
    <div className="page">
      <div className="panel" style={{ maxWidth: 640 }}>
        <h2>
          App Settings <span className={`badge ${s.mode}`}>{s.mode}</span>
        </h2>
        {config.sandboxNotice && <p className="notice">{config.sandboxNotice}</p>}

        <table>
          <tbody>
            <tr><th>Mode</th><td>{s.mode}</td></tr>
            <tr><th>Base URL</th><td>{s.baseUrl}</td></tr>
            <tr><th>Port</th><td>{s.port}</td></tr>
            <tr><th>Region</th><td>{s.region}</td></tr>
            <tr><th>OAuth redirect URI</th><td>{s.redirectUri}</td></tr>
            <tr><th>LWA token endpoint</th><td>{s.tokenEndpoint}</td></tr>
            <tr><th>SP-API endpoint (NA)</th><td>{endpoints.NA || "—"}</td></tr>
            <tr><th>SP-API endpoint (EU)</th><td>{endpoints.EU || "—"}</td></tr>
            <tr><th>SP-API endpoint (FE)</th><td>{endpoints.FE || "—"}</td></tr>
            <tr><th>Credentials present</th><YesNo value={s.credentialsPresent} /></tr>
            <tr><th>Application ID configured</th><YesNo value={s.applicationIdConfigured} /></tr>
            <tr><th>Request tracing</th><YesNo value={s.traceEnabled} /></tr>
          </tbody>
        </table>

        <p className="notice">
          These values are read from the server environment (.env) at startup. Edit .env and
          restart to change them. Secret values (client secret, session secret) are never shown.
        </p>
      </div>
    </div>
  );
}
