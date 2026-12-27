import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import axios from "axios";
import {
  ExecuteApiTool,
  getRetryDelayMs,
  redactHeaders,
} from "../../src/tools/execute-api-tool";
import { SpApiAuthenticator } from "../../src/auth/sp-api-auth";
import type { ApiCatalog } from "../../src/types/api-catalog";

vi.mock("axios", () => {
  const mockAxios = vi.fn();
  (mockAxios as any).post = vi.fn();
  return { default: mockAxios };
});

const mockedAxios = vi.mocked(axios) as unknown as ReturnType<typeof vi.fn> & {
  post: ReturnType<typeof vi.fn>;
};

const sampleCatalog: ApiCatalog = {
  categories: [
    {
      name: "Orders",
      description: "Orders API",
      endpoints: [
        {
          id: "orders_getOrder",
          originalOperationId: "getOrder",
          name: "getOrder",
          path: "/orders/2026-01-01/orders/{orderId}",
          method: "GET",
          description: "Returns the order you specify.",
          purpose: "Get order details",
          commonUseCases: [],
          parameters: [
            {
              name: "orderId",
              location: "path",
              type: "string",
              required: true,
              description: "Amazon order identifier",
            },
            {
              name: "includedData",
              location: "query",
              type: "array",
              required: false,
              description: "Additional datasets to include",
            },
          ],
          responses: [],
          relatedEndpoints: [],
          version: {
            version: "2026-01-01",
            status: "current",
            releaseDate: "2026-01-01",
          },
          examples: [],
        },
        {
          id: "orders_createShipment",
          originalOperationId: "createShipment",
          name: "createShipment",
          path: "/orders/2026-01-01/orders/{orderId}/shipment",
          method: "POST",
          description: "Updates shipment details.",
          purpose: "Update shipment",
          commonUseCases: [],
          parameters: [
            {
              name: "orderId",
              location: "path",
              type: "string",
              required: true,
              description: "Order ID",
            },
            {
              name: "body",
              location: "body",
              type: "object",
              required: true,
              description: "Shipment body",
            },
          ],
          responses: [],
          relatedEndpoints: [],
          version: {
            version: "2026-01-01",
            status: "current",
            releaseDate: "2026-01-01",
          },
          examples: [],
        },
      ],
    },
  ],
  intentMappings: [],
};

describe("redactHeaders", () => {
  it("redacts sensitive headers while preserving safe headers", () => {
    const result = redactHeaders({
      "x-amz-access-token": "Atza|secret-token",
      Authorization: "Bearer secret",
      "X-API-Key": "my-key",
      "Set-Cookie": "session=123",
      "Content-Type": "application/json",
      "x-amzn-requestid": "req-123",
    });

    expect(result["x-amz-access-token"]).toBe("[REDACTED]");
    expect(result.Authorization).toBe("[REDACTED]");
    expect(result["X-API-Key"]).toBe("[REDACTED]");
    expect(result["Set-Cookie"]).toBe("[REDACTED]");
    expect(result["Content-Type"]).toBe("application/json");
    expect(result["x-amzn-requestid"]).toBe("req-123");
  });
});

describe("getRetryDelayMs", () => {
  it("uses numeric Retry-After seconds when present", () => {
    expect(getRetryDelayMs({ "retry-after": "3" }, 0, 1000, 30000)).toBe(3000);
    expect(getRetryDelayMs({ "Retry-After": "120" }, 0, 1000, 30000)).toBe(
      30000,
    );
  });

  it("respects x-amzn-ratelimit-limit when slower than exponential backoff", () => {
    // 0.2 req/s => 5000ms interval > 1000ms base backoff
    expect(
      getRetryDelayMs({ "x-amzn-ratelimit-limit": "0.2" }, 0, 1000, 30000),
    ).toBe(5000);
  });

  it("uses exponential backoff capped by maxDelayMs when no rate-limit headers are set", () => {
    expect(getRetryDelayMs({}, 0, 1000, 30000)).toBe(1000);
    expect(getRetryDelayMs({}, 1, 1000, 30000)).toBe(2000);
    expect(getRetryDelayMs({}, 2, 1000, 30000)).toBe(4000);
    expect(getRetryDelayMs({}, 10, 1000, 5000)).toBe(5000);
  });
});

describe("ExecuteApiTool", () => {
  const originalLogLevel = process.env.LOG_LEVEL;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let sleepSpy: ReturnType<typeof vi.fn>;
  let authenticator: SpApiAuthenticator;
  let tool: ExecuteApiTool;

  beforeEach(() => {
    vi.clearAllMocks();
    stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    sleepSpy = vi.fn().mockResolvedValue(undefined);
    authenticator = new SpApiAuthenticator({
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      refreshToken: "test-refresh-token",
    });
    tool = new ExecuteApiTool(sampleCatalog, authenticator, {
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      sleep: sleepSpy,
    });
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    if (originalLogLevel === undefined) {
      delete process.env.LOG_LEVEL;
    } else {
      process.env.LOG_LEVEL = originalLogLevel;
    }
  });

  function getStderrOutput(): string {
    return stderrSpy.mock.calls.map((c) => String(c[0])).join("");
  }

  it("never logs request or response bodies or buyer PII to stderr even at debug level", async () => {
    process.env.LOG_LEVEL = "debug";

    mockedAxios.post.mockResolvedValueOnce({
      data: {
        access_token: "Atza|super-secret-lwa-token",
        refresh_token: "test-refresh-token",
        expires_in: 3600,
      },
    });

    mockedAxios.mockResolvedValueOnce({
      status: 200,
      statusText: "OK",
      headers: { "x-amzn-requestid": "req-abc-123" },
      data: {
        order: {
          orderId: "123-4567890-1234567",
          buyer: {
            buyerName: "Jane Confidential Buyer",
            buyerEmail: "jane.confidential@example.com",
          },
        },
      },
    });

    const output = await tool.execute({
      endpoint: "orders_createShipment",
      parameters: {
        orderId: "123-4567890-1234567",
        body: { recipientName: "John Secret Recipient" },
      },
      region: "NA",
      rawMode: false,
      generateCode: false,
      useRdt: false,
    });

    expect(output).toContain("200 OK");

    const stderrText = getStderrOutput();
    expect(stderrText).not.toContain("FULL REQUEST DETAILS");
    expect(stderrText).not.toContain("FULL RESPONSE DETAILS");
    expect(stderrText).not.toContain("Jane Confidential Buyer");
    expect(stderrText).not.toContain("jane.confidential@example.com");
    expect(stderrText).not.toContain("John Secret Recipient");
    expect(stderrText).not.toContain("Atza|super-secret-lwa-token");
    expect(stderrText).toContain("req-abc-123");
  });

  it("generates LWA OAuth Node.js snippet without aws4 or AWS Signature V4", async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: {
        access_token: "Atza|token",
        refresh_token: "test-refresh-token",
        expires_in: 3600,
      },
    });
    mockedAxios.mockResolvedValueOnce({
      status: 200,
      statusText: "OK",
      headers: {},
      data: { order: { orderId: "123-456" } },
    });

    const output = await tool.execute({
      endpoint: "orders_getOrder",
      parameters: { orderId: "123-456" },
      region: "NA",
      rawMode: false,
      generateCode: true,
      useRdt: false,
    });

    expect(output).toContain("## Code Snippet");
    expect(output).toContain("x-amz-access-token");
    expect(output).not.toContain("aws4");
    expect(output).not.toContain("AWS_ACCESS_KEY_ID");
    expect(output).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(output).not.toContain("Signature V4");
  });

  it("requests a Restricted Data Token (RDT) when useRdt or rdtDataElements is provided", async () => {
    mockedAxios.post
      .mockResolvedValueOnce({
        data: {
          access_token: "Atza|standard-lwa-token",
          refresh_token: "test-refresh-token",
          expires_in: 3600,
        },
      })
      .mockResolvedValueOnce({
        data: {
          restrictedDataToken: "Atz.sprdt|restricted-token",
          expiresIn: 3600,
        },
      });

    mockedAxios.mockResolvedValueOnce({
      status: 200,
      statusText: "OK",
      headers: {},
      data: { order: { orderId: "123-456" } },
    });

    const output = await tool.execute({
      endpoint: "orders_getOrder",
      parameters: { orderId: "123-456", includedData: ["BUYER"] },
      region: "EU",
      rawMode: false,
      generateCode: true,
      useRdt: false,
      rdtDataElements: ["buyerInfo", "shippingAddress"],
    });

    expect(output).toContain("200 OK");
    expect(output).toContain("restrictedDataToken");

    // Second POST call must be createRestrictedDataToken with query string stripped
    expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    const [rdtUrl, rdtBody, rdtConfig] = mockedAxios.post.mock.calls[1];
    expect(rdtUrl).toBe(
      "https://sellingpartnerapi-eu.amazon.com/tokens/2021-03-01/restrictedDataToken",
    );
    expect(rdtBody).toEqual({
      restrictedResources: [
        {
          method: "GET",
          path: "/orders/2026-01-01/orders/123-456",
          dataElements: ["buyerInfo", "shippingAddress"],
        },
      ],
    });
    expect(rdtConfig.headers["x-amz-access-token"]).toBe(
      "Atza|standard-lwa-token",
    );

    // Final API call must use the RDT in x-amz-access-token
    const [apiCallConfig] = mockedAxios.mock.calls[0];
    expect(apiCallConfig.headers["x-amz-access-token"]).toBe(
      "Atz.sprdt|restricted-token",
    );
  });

  it("automatically retries 429 responses with backoff and succeeds", async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: {
        access_token: "Atza|token",
        refresh_token: "test-refresh-token",
        expires_in: 3600,
      },
    });

    mockedAxios
      .mockResolvedValueOnce({
        status: 429,
        statusText: "Too Many Requests",
        headers: { "retry-after": "0.5" },
        data: { errors: [{ code: "QuotaExceeded", message: "Throttled" }] },
      })
      .mockResolvedValueOnce({
        status: 429,
        statusText: "Too Many Requests",
        headers: {},
        data: { errors: [{ code: "QuotaExceeded", message: "Throttled" }] },
      })
      .mockResolvedValueOnce({
        status: 200,
        statusText: "OK",
        headers: {},
        data: { order: { orderId: "123-456" } },
      });

    const output = await tool.execute({
      endpoint: "orders_getOrder",
      parameters: { orderId: "123-456" },
      region: "NA",
      rawMode: false,
      generateCode: false,
      useRdt: false,
    });

    expect(output).toContain("200 OK");
    expect(mockedAxios).toHaveBeenCalledTimes(3);
    expect(sleepSpy).toHaveBeenCalledTimes(2);
    expect(sleepSpy).toHaveBeenNthCalledWith(1, 500);
    expect(sleepSpy).toHaveBeenNthCalledWith(2, 200);
  });

  it("returns 429 error after exhausting maxRetries", async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: {
        access_token: "Atza|token",
        refresh_token: "test-refresh-token",
        expires_in: 3600,
      },
    });

    mockedAxios.mockResolvedValue({
      status: 429,
      statusText: "Too Many Requests",
      headers: {},
      data: { errors: [{ code: "QuotaExceeded", message: "Throttled" }] },
    });

    const output = await tool.execute({
      endpoint: "orders_getOrder",
      parameters: { orderId: "123-456" },
      region: "NA",
      rawMode: false,
      generateCode: false,
      useRdt: false,
    });

    expect(output).toContain("429 Too Many Requests");
    expect(output).toContain("failed after 3 automatic retries");
    expect(mockedAxios).toHaveBeenCalledTimes(4);
    expect(sleepSpy).toHaveBeenCalledTimes(3);
  });

  it("does not retry 403 responses and suggests useRdt when RDT was not used", async () => {
    mockedAxios.post.mockResolvedValueOnce({
      data: {
        access_token: "Atza|token",
        refresh_token: "test-refresh-token",
        expires_in: 3600,
      },
    });

    mockedAxios.mockResolvedValueOnce({
      status: 403,
      statusText: "Forbidden",
      headers: {},
      data: { errors: [{ code: "AccessDenied", message: "Forbidden" }] },
    });

    const output = await tool.execute({
      endpoint: "orders_getOrder",
      parameters: { orderId: "123-456" },
      region: "NA",
      rawMode: false,
      generateCode: false,
      useRdt: false,
    });

    expect(output).toContain("403 Forbidden");
    expect(output).toContain("useRdt: true");
    expect(mockedAxios).toHaveBeenCalledTimes(1);
    expect(sleepSpy).not.toHaveBeenCalled();
  });
});
