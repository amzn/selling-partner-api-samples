/**
 * The Applications home. Renders one tile per registered application, linking into it.
 *
 * The tile grid is derived entirely from the application registry, so a developer who
 * adds an application module gets a tile here automatically — this page never needs
 * editing to add an application.
 */

import { Link } from "react-router-dom";
import { applications } from "../apps/registry.js";

export function Home() {
  return (
    <div className="page">
      <h1 style={{ marginBottom: 20 }}>Applications</h1>
      {applications.length === 0 ? (
        <p className="empty">
          No applications registered yet. Add one under <code>src/web/apps/</code> and register it in{" "}
          <code>src/web/apps/registry.js</code>.
        </p>
      ) : (
        <div className="tiles">
          {applications.map((app) => (
            <Link key={app.id} to={app.link || app.path} className="tile">
              {app.icon && <div className="tile-icon">{app.icon}</div>}
              <div className="tile-name">{app.name}</div>
              {app.description && <div className="tile-desc">{app.description}</div>}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
