/**
 * The authenticated shell: the top nav plus an <Outlet/> where the routed page or
 * application renders. Every authenticated route nests inside this, so pages and
 * applications inherit the nav and the partner selector for free.
 *
 * Wrapped in PartnerProvider here (not higher up) so the partner list is only fetched
 * once the user is known to be signed in.
 */

import { Outlet } from "react-router-dom";
import { TopNav } from "./TopNav.jsx";
import { PartnerProvider } from "./PartnerContext.jsx";

export function AppShell() {
  return (
    <PartnerProvider>
      <TopNav />
      <Outlet />
    </PartnerProvider>
  );
}
