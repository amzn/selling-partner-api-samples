/**
 * Application registry — the extension point of the baseline.
 *
 * Every entry is an application module descriptor (a default export from an app's index.jsx). The
 * whole app derives from this array:
 *
 *   - Home renders one tile per module.
 *   - The router (src/web/main.jsx) mounts each module's `path` inside the nav shell.
 *   - The server (src/server/server.js) mounts each module's `api.router` at `api.base`,
 *     behind the session guard.
 *
 * To add an application: create a folder under src/web/apps/, export a descriptor from
 * its index.jsx, then add one import and one array entry here. Nothing else needs editing.
 *
 * This baseline ships with no applications — the array is empty on purpose. Add your own
 * module (see the add-business-feature skill) and its tile and routes appear automatically.
 */

// import myApp from "./my-app/index.jsx";

export const applications = [
  // myApp,
];
