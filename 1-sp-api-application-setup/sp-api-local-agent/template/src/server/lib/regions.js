/**
 * SP-API regions, marketplaces, and consent URLs.
 *
 * Harvested from 1-sp-api-application-setup/auth-lifecycle-management (lambda/index.js:31-77) with two
 * fixes: endpoints are overridable by environment variable (the original hardcoded
 * Amazon-internal pre-production hosts), and every marketplace carries its
 * marketplace ID. The original had no marketplace IDs at all and passed country
 * codes like "US" where the Orders API requires "ATVPDKIKX0DER", so its
 * connectivity test could not succeed.
 *
 * Marketplace IDs: https://developer-docs.amazon.com/sp-api/docs/marketplace-ids
 */

const env = (name, fallback) => process.env[name] || fallback;

export const REGIONS = {
  NA: {
    code: "NA",
    name: "North America",
    endpoint: env("SPAPI_ENDPOINT_NA", "https://sellingpartnerapi-na.amazon.com"),
    marketplaces: {
      CA: { id: "A2EUQ1WTGCTBG2", name: "Canada", sellerCentral: "https://sellercentral.amazon.ca", vendorCentral: "https://vendorcentral.amazon.ca" },
      US: { id: "ATVPDKIKX0DER", name: "United States", sellerCentral: "https://sellercentral.amazon.com", vendorCentral: "https://vendorcentral.amazon.com" },
      MX: { id: "A1AM78C64UM0Y8", name: "Mexico", sellerCentral: "https://sellercentral.amazon.com.mx", vendorCentral: "https://vendorcentral.amazon.com.mx" },
      BR: { id: "A2Q3Y263D00KWC", name: "Brazil", sellerCentral: "https://sellercentral.amazon.com.br", vendorCentral: "https://vendorcentral.amazon.com.br" },
    },
  },
  EU: {
    code: "EU",
    name: "Europe",
    endpoint: env("SPAPI_ENDPOINT_EU", "https://sellingpartnerapi-eu.amazon.com"),
    marketplaces: {
      ES: { id: "A1RKKUPIHCS9HS", name: "Spain", sellerCentral: "https://sellercentral-europe.amazon.com", vendorCentral: "https://vendorcentral.amazon.es" },
      UK: { id: "A1F83G8C2ARO7P", name: "United Kingdom", sellerCentral: "https://sellercentral-europe.amazon.com", vendorCentral: "https://vendorcentral.amazon.co.uk" },
      FR: { id: "A13V1IB3VIYZZH", name: "France", sellerCentral: "https://sellercentral-europe.amazon.com", vendorCentral: "https://vendorcentral.amazon.fr" },
      BE: { id: "AMEN7PMS3EDWL", name: "Belgium", sellerCentral: "https://sellercentral.amazon.com.be", vendorCentral: "https://vendorcentral.amazon.com.be" },
      NL: { id: "A1805IZSGTT6HS", name: "Netherlands", sellerCentral: "https://sellercentral.amazon.nl", vendorCentral: "https://vendorcentral.amazon.nl" },
      DE: { id: "A1PA6795UKMFR9", name: "Germany", sellerCentral: "https://sellercentral-europe.amazon.com", vendorCentral: "https://vendorcentral.amazon.de" },
      IT: { id: "APJ6JRA9NG5V4", name: "Italy", sellerCentral: "https://sellercentral-europe.amazon.com", vendorCentral: "https://vendorcentral.amazon.it" },
      SE: { id: "A2NODRKZP88ZB9", name: "Sweden", sellerCentral: "https://sellercentral.amazon.se", vendorCentral: "https://vendorcentral.amazon.se" },
      PL: { id: "A1C3SOZRARQ6R3", name: "Poland", sellerCentral: "https://sellercentral.amazon.pl", vendorCentral: "https://vendorcentral.amazon.pl" },
      EG: { id: "ARBP9OOSHTCHU", name: "Egypt", sellerCentral: "https://sellercentral.amazon.eg", vendorCentral: "https://vendorcentral.amazon.me" },
      TR: { id: "A33AVAJ2PDY3EV", name: "Turkey", sellerCentral: "https://sellercentral.amazon.com.tr", vendorCentral: "https://vendorcentral.amazon.com.tr" },
      SA: { id: "A17E79C6D8DWNP", name: "Saudi Arabia", sellerCentral: "https://sellercentral.amazon.sa", vendorCentral: "https://vendorcentral.amazon.me" },
      AE: { id: "A2VIGQ35RCS4UG", name: "U.A.E.", sellerCentral: "https://sellercentral.amazon.ae", vendorCentral: "https://vendorcentral.amazon.me" },
      IN: { id: "A21TJRUUN4KGV", name: "India", sellerCentral: "https://sellercentral.amazon.in", vendorCentral: "https://www.vendorcentral.in" },
    },
  },
  FE: {
    code: "FE",
    name: "Far East",
    endpoint: env("SPAPI_ENDPOINT_FE", "https://sellingpartnerapi-fe.amazon.com"),
    marketplaces: {
      SG: { id: "A19VAU5U5O7RUS", name: "Singapore", sellerCentral: "https://sellercentral.amazon.sg", vendorCentral: "https://vendorcentral.amazon.com.sg" },
      AU: { id: "A39IBJ37TRP1C6", name: "Australia", sellerCentral: "https://sellercentral.amazon.com.au", vendorCentral: "https://vendorcentral.amazon.com.au" },
      JP: { id: "A1VC38T7YXB528", name: "Japan", sellerCentral: "https://sellercentral.amazon.co.jp", vendorCentral: "https://vendorcentral.amazon.co.jp" },
    },
  },
};

/**
 * Optional overrides for the consent page, e.g. a local consent stub. When set, the override
 * is used for every partner of that type. When unset (the default), the consent page is the
 * partner's own marketplace's Seller Central or Vendor Central URL — see consentEndpoint().
 */
export const AUTHORIZE_ENDPOINTS = {
  seller: env("SELLER_AUTHORIZE_ENDPOINT", null),
  vendor: env("VENDOR_AUTHORIZE_ENDPOINT", null),
};

const CONSENT_PATH = "/apps/authorize/consent";

/** The marketplace entry for a country code or marketplace ID, or null. */
function findMarketplace(countryOrId) {
  if (!countryOrId) return null;
  const key = String(countryOrId).toUpperCase();
  for (const region of Object.values(REGIONS)) {
    if (region.marketplaces[key]) return region.marketplaces[key];
  }
  for (const region of Object.values(REGIONS)) {
    for (const m of Object.values(region.marketplaces)) {
      if (m.id === countryOrId) return m;
    }
  }
  return null;
}

/**
 * The consent page a partner visits to authorize the application.
 *
 * Per the SP-API website authorization workflow, the URI starts with the Seller Central URL
 * (sellers) or Vendor Central URL (vendors) of the partner's marketplace, followed by
 * /apps/authorize/consent. A German seller goes to sellercentral-europe.amazon.com, a
 * Japanese seller to sellercentral.amazon.co.jp, and so on.
 *   https://developer-docs.amazon.com/sp-api/docs/website-authorization-workflow
 */
export function consentEndpoint({ type = "seller", marketplace } = {}) {
  const kind = type === "vendor" ? "vendor" : "seller";
  if (AUTHORIZE_ENDPOINTS[kind]) return AUTHORIZE_ENDPOINTS[kind];
  const entry = findMarketplace(marketplace);
  if (!entry) throw new Error(`Unknown marketplace "${marketplace}".`);
  const host = kind === "vendor" ? entry.vendorCentral : entry.sellerCentral;
  return `${host}${CONSENT_PATH}`;
}

export function resolveEndpoint(regionCode = "NA") {
  const region = REGIONS[String(regionCode).toUpperCase()];
  if (!region) throw new Error(`Unknown region "${regionCode}". Expected NA, EU, or FE.`);
  return region.endpoint;
}

/**
 * Country code to marketplace ID. Accepts an ID directly and returns it unchanged,
 * so callers can pass either form.
 */
export function resolveMarketplaceId(countryOrId) {
  if (!countryOrId) throw new Error("A marketplace country code or ID is required.");
  const entry = findMarketplace(countryOrId);
  if (!entry) throw new Error(`Unknown marketplace "${countryOrId}".`);
  return entry.id;
}

/** Region code owning a marketplace, e.g. "US" -> "NA". */
export function regionForMarketplace(countryOrId) {
  const id = resolveMarketplaceId(countryOrId);
  for (const region of Object.values(REGIONS)) {
    if (Object.values(region.marketplaces).some((m) => m.id === id)) return region.code;
  }
  throw new Error(`No region found for marketplace "${countryOrId}".`);
}

/** Shape the frontend consumes to populate region and marketplace pickers. */
export function publicConfig() {
  return {
    regions: Object.values(REGIONS).map((r) => ({
      code: r.code,
      name: r.name,
      marketplaces: Object.entries(r.marketplaces).map(([country, m]) => ({
        country,
        id: m.id,
        name: m.name,
      })),
    })),
  };
}
