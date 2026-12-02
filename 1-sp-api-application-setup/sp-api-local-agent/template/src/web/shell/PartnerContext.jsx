/**
 * Active-partner state shared to every application.
 *
 * The top nav's partner selector writes here; an application reads the active partner
 * with usePartner() and scopes its SP-API calls to it. Partners are workspace-level and
 * shared across users, so this simply mirrors the server's partner list plus a selection.
 *
 * The selected partner id is persisted to localStorage so a reload keeps the choice.
 */

import { createContext, useContext, useEffect, useState, useCallback } from "react";
import { api } from "../lib/api.js";

const PartnerContext = createContext(null);
const STORAGE_KEY = "sp_api_active_partner";

export function PartnerProvider({ children }) {
  const [partners, setPartners] = useState([]);
  const [activeId, setActiveId] = useState(() => localStorage.getItem(STORAGE_KEY) || null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    const { partners = [] } = await api("/api/partners");
    setPartners(partners);
    setActiveId((current) => {
      if (current && partners.some((p) => p.partnerId === current)) return current;
      return partners[0]?.partnerId || null;
    });
    return partners;
  }, []);

  useEffect(() => {
    reload()
      .catch(() => setPartners([]))
      .finally(() => setLoading(false));
  }, [reload]);

  useEffect(() => {
    if (activeId) localStorage.setItem(STORAGE_KEY, activeId);
    else localStorage.removeItem(STORAGE_KEY);
  }, [activeId]);

  const activePartner = partners.find((p) => p.partnerId === activeId) || null;

  return (
    <PartnerContext.Provider
      value={{ partners, activePartner, activeId, setActiveId, reload, loading }}
    >
      {children}
    </PartnerContext.Provider>
  );
}

export function usePartner() {
  const ctx = useContext(PartnerContext);
  if (!ctx) throw new Error("usePartner must be used within a PartnerProvider.");
  return ctx;
}
