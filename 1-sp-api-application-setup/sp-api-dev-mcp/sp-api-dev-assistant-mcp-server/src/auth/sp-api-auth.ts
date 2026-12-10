// src/auth/sp-api-auth.ts

import axios from "axios";
import { URL } from "url";
import { logger } from "../utils/logger.js";

interface SpApiCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  baseUrl?: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

interface RestrictedDataTokenResponse {
  restrictedDataToken: string;
  expiresIn: number;
}

export interface RestrictedDataTokenOptions {
  baseUrl: string;
  path: string;
  dataElements?: string[];
}

export class SpApiAuthenticator {
  private accessToken: string | null = null;
  private tokenExpiration: Date | null = null;

  constructor(private credentials: SpApiCredentials) {}

  /**
   * Get the configured base URL for SP-API requests.
   * Returns the default NA endpoint if not explicitly configured.
   */
  getBaseUrl(): string {
    return (
      this.credentials.baseUrl || "https://sellingpartnerapi-na.amazon.com"
    );
  }

  /**
   * Returns the explicitly configured base URL (from SP_API_BASE_URL),
   * or null if none was set. Callers use this to decide whether to apply
   * region-based endpoint mapping.
   */
  getExplicitBaseUrl(): string | null {
    return this.credentials.baseUrl || null;
  }

  /**
   * Get a valid access token, refreshing if necessary
   * @throws Error if token cannot be obtained
   */
  async getAccessToken(): Promise<string> {
    // Check if token is still valid
    if (
      this.accessToken &&
      this.tokenExpiration &&
      this.tokenExpiration > new Date()
    ) {
      return this.accessToken;
    }

    // Otherwise, refresh the token
    try {
      logger.info("Refreshing SP-API access token");

      const params = new URLSearchParams();
      params.append("grant_type", "refresh_token");
      params.append("refresh_token", this.credentials.refreshToken);
      params.append("client_id", this.credentials.clientId);
      params.append("client_secret", this.credentials.clientSecret);

      // Get the OAuth URL from environment or use default
      const oauthUrl =
        process.env.SP_API_OAUTH_URL || "https://api.amazon.com/auth/o2/token";

      // Use axios for the request
      const response = await axios.post<TokenResponse>(
        oauthUrl,
        params.toString(),
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
        },
      );

      // Ensure we have a valid access token
      if (!response.data.access_token) {
        throw new Error("No access token received in the response");
      }

      this.accessToken = response.data.access_token;

      // Set expiration time (subtract 5 minutes for safety)
      const expiresIn = (response.data.expires_in - 300) * 1000;
      this.tokenExpiration = new Date(Date.now() + expiresIn);

      logger.info("Successfully refreshed SP-API access token");
      logger.debug(
        `Token expires in ${expiresIn / 1000} seconds (${this.tokenExpiration.toISOString()})`,
      );

      return this.accessToken;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Failed to refresh SP-API access token", { message });
      this.accessToken = null;
      this.tokenExpiration = null;
      throw new Error("Failed to authenticate with SP-API: " + message);
    }
  }

  /**
   * Request a Restricted Data Token (RDT) via Tokens API v2021-03-01 for
   * legacy SP-API operations that require PII access.
   */
  async getRestrictedDataToken(options: {
    baseUrl: string;
    method: string;
    path: string;
    dataElements?: string[];
  }): Promise<string> {
    try {
      const accessToken = await this.getAccessToken();
      const baseUrl = options.baseUrl.replace(/\/+$/, "");
      const rdtUrl = `${baseUrl}/tokens/2021-03-01/restrictedDataToken`;

      const restrictedResource: {
        method: string;
        path: string;
        dataElements?: string[];
      } = {
        method: options.method.toUpperCase(),
        path: options.path,
      };

      if (options.dataElements && options.dataElements.length > 0) {
        restrictedResource.dataElements = options.dataElements;
      }

      logger.debug("Requesting Restricted Data Token (RDT)", {
        method: restrictedResource.method,
        path: restrictedResource.path,
        dataElements: restrictedResource.dataElements,
      });

      const response = await axios.post<RestrictedDataTokenResponse>(
        rdtUrl,
        {
          restrictedResources: [restrictedResource],
        },
        {
          headers: {
            "x-amz-access-token": accessToken,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
        },
      );

      if (!response.data?.restrictedDataToken) {
        throw new Error("No restrictedDataToken received in the response");
      }

      logger.info("Successfully obtained Restricted Data Token (RDT)");
      return response.data.restrictedDataToken;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Failed to obtain Restricted Data Token (RDT)", {
        message,
      });
      throw new Error("Failed to obtain Restricted Data Token: " + message);
    }
  }

  /**
   * Prepare a request with the required SP-API LWA authentication
   * (or a Restricted Data Token when rdtOptions is provided).
   */
  async signRequest(
    request: {
      method: string;
      url: string;
      headers: Record<string, string>;
      body?: any;
    },
    rdtOptions?: RestrictedDataTokenOptions,
  ): Promise<{
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: any;
  }> {
    try {
      // Obtain either a Restricted Data Token or standard LWA access token
      const token = rdtOptions
        ? await this.getRestrictedDataToken({
            baseUrl: rdtOptions.baseUrl,
            method: request.method,
            path: rdtOptions.path,
            dataElements: rdtOptions.dataElements,
          })
        : await this.getAccessToken();

      logger.debug(
        rdtOptions
          ? "Successfully obtained Restricted Data Token for request"
          : "Successfully obtained LWA access token for request",
      );

      // Add access token to headers
      const headers = {
        ...request.headers,
        "x-amz-access-token": token,
      };

      // Log request target without query string or sensitive headers
      let pathname = request.url;
      try {
        pathname = new URL(request.url).pathname;
      } catch {
        // Keep raw value if URL parsing fails
      }
      logger.debug(`Preparing request for ${request.method} ${pathname}`);

      // Return the request with the access token added
      return {
        method: request.method,
        url: request.url,
        headers: headers,
        body: request.body,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Failed to prepare SP-API request", { message });
      throw new Error("Failed to prepare SP-API request: " + message);
    }
  }
}
// Factory to create authenticator from environment variables
export const createAuthenticatorFromEnv = (): SpApiAuthenticator | null => {
  const clientId = process.env.SP_API_CLIENT_ID || "";
  const clientSecret = process.env.SP_API_CLIENT_SECRET;
  const refreshToken = process.env.SP_API_REFRESH_TOKEN;
  const baseUrl = process.env.SP_API_BASE_URL;

  if (!clientId || !clientSecret || !refreshToken) {
    return null;
  }

  return new SpApiAuthenticator({
    clientId,
    clientSecret,
    refreshToken,
    baseUrl,
  });
};
