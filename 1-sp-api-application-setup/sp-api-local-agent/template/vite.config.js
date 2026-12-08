import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Vite config for the SPA shell.
 *
 * `npm run dev` serves the React app on :5173 and proxies /api and /oauth to the Express
 * server on :3000 — so run `npm run server` alongside it. `npm run build` emits static
 * assets into dist/, which the Express server serves in one process via `npm start`.
 */
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:3000",
      "/oauth": "http://localhost:3000",
    },
  },
});
