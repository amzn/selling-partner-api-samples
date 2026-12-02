/**
 * Backend half of the application registry.
 *
 * The server runs plain Node with no build step, so it cannot import the JSX descriptor
 * in src/web/apps/<id>/index.jsx. It imports each application's api.js (plain JavaScript)
 * here instead. The application folder still owns both halves — ui/ and api.js live
 * together — this file is just the JSX-free door the server comes in through.
 *
 * To wire up an application's backend: add one import and one array entry. Its routes
 * mount at `base`, already behind the session guard. (The frontend half is registered in
 * src/web/apps/registry.js.)
 *
 * This baseline ships with no applications — the array is empty on purpose. Add your own
 * module's router here and it mounts automatically.
 */

// import { myAppRouter } from "../web/apps/my-app/api.js";

export const appApis = [
  // { id: "my-app", base: "/api/apps/my-app", router: myAppRouter },
];
