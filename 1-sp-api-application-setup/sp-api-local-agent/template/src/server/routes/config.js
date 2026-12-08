/**
 * Configuration the frontend needs, and a health check.
 *
 * Everything here is safe to expose: region/marketplace tables, which mode we are in,
 * whether credentials are present, and the effective non-secret settings (endpoints,
 * region, ports) surfaced by the App Settings page. No secret values.
 */

import { Router } from "express";
import { publicConfig } from "../lib/regions.js";
import { getConfig, hasCredentials, publicSettings, MODES } from "../lib/secrets.js";

export function configRouter() {
  const router = Router();

  router.get("/", (req, res) => {
    const config = getConfig();
    res.json({
      mode: config.mode,
      isSandbox: config.isSandbox,
      credentialsPresent: hasCredentials(),
      // Named so the UI can warn that sandbox responses are Amazon's canned fixtures
      // rather than the caller's own data.
      sandboxNotice:
        config.mode === MODES.SANDBOX
          ? "Sandbox mode: LWA tokens come from a local stub and SP-API responses are replayed fixtures."
          : null,
      // Effective non-secret configuration, for the App Settings page.
      settings: publicSettings(),
      ...publicConfig(),
    });
  });

  router.get("/health", (req, res) => {
    res.json({ status: "ok", mode: getConfig().mode });
  });

  return router;
}
