/**
 * SPA entry point and router.
 *
 * Route structure:
 *   /login                     public
 *   everything else            requires a session (RequireAuth) and renders inside the
 *                              nav shell (AppShell):
 *     /                        Applications home (tile grid from the registry)
 *     /partners                Partner Management
 *     /profile, /settings, /reset-password
 *     /apps/<id>/*             each registered application, from the registry
 *
 * Application routes are generated from the registry, so adding a module adds its route
 * with no change here.
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route } from "react-router-dom";

import "./styles.css";
import { AuthProvider } from "./shell/AuthContext.jsx";
import { RequireAuth } from "./shell/RequireAuth.jsx";
import { AppShell } from "./shell/AppShell.jsx";
import { Login } from "./pages/Login.jsx";
import { Home } from "./pages/Home.jsx";
import { PartnerManagement } from "./pages/PartnerManagement.jsx";
import { UserProfile } from "./pages/UserProfile.jsx";
import { AppSettings } from "./pages/AppSettings.jsx";
import { ResetPassword } from "./pages/ResetPassword.jsx";
import { applications } from "./apps/registry.js";

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route
            element={
              <RequireAuth>
                <AppShell />
              </RequireAuth>
            }
          >
            <Route index element={<Home />} />
            <Route path="partners" element={<PartnerManagement />} />
            <Route path="profile" element={<UserProfile />} />
            <Route path="settings" element={<AppSettings />} />
            <Route path="reset-password" element={<ResetPassword />} />
            {applications.map((app) => (
              <Route key={app.id} path={app.path.replace(/^\//, "")} element={<app.Component />} />
            ))}
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>
);
