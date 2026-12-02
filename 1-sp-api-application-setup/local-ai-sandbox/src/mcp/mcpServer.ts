/**
 * MCP server exposing the sandbox's data-generation primitives to MCP clients
 * such as Claude Code, so the client itself can act as the test-data generator:
 * read the API model and stored-shape guidance, insert records, read them back.
 *
 * It runs inside the sandbox's own Express process (Streamable HTTP at /mcp)
 * because the database is in-process: a separate stdio server would write to
 * its own, invisible copy of the data.
 *
 * Exposure: /mcp has no authentication and is meant for loopback use only. It
 * is mounted behind localhostHostValidation (DNS-rebinding protection), the
 * server binds 127.0.0.1 by default, and MCP_ENABLED=false removes the route.
 */
import { Router, type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { Api, Context } from "../database/Context.js";
import { CURRENT_MODE } from "../registry/operationRegistry.js";
import { getRegionPrimaryMarketplace, resolveRegion } from "../marketplaceIds.js";
import { domainsWithGuidance } from "../tool/domainGuidance.js";
import { insertEntity, noGuidanceMessage, retrieveGuidance, retrieveModel, snapshotData } from "../tool/dataGenerationCore.js";
import { describeScenario, indexScenarios, seedScenarioById, SCENARIO_SELLER_ID } from "../controller/scenariosController.js";

export const MAX_BATCH_SIZE = 100;

/**
 * The loopback URL the sandbox's SP-API endpoints answer on.
 *
 * Skills and agents need this to turn a scenario's bare step path into a request
 * they can actually send, and hardcoding it in prose would drift from PORT.
 */
export function sandboxBaseUrl(): string {
  return `http://localhost:${process.env.PORT ?? "9001"}`;
}

const apiSchema = z.enum(Api).describe("Sandbox API namespace (see list_apis)");

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function json(value: unknown) {
  return text(JSON.stringify(value, null, 2));
}

function errorText(value: string) {
  return { ...text(value), isError: true };
}

/** Builds a fresh MCP server with the sandbox tools registered. */
export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "sp-api-sandbox", version: "1.0.0" });

  server.registerTool(
    "list_apis",
    {
      description:
        "Lists the sandbox's API namespaces (the 'api' values the other tools accept), which of them have " +
        "stored-shape guidance, and the sandbox's operating MODE and REGION.",
      annotations: { readOnlyHint: true },
    },
    () =>
      json({
        apis: Object.values(Api),
        apisWithGuidance: domainsWithGuidance(),
        mode: CURRENT_MODE,
        region: resolveRegion(),
      }),
  );

  server.registerTool(
    "get_api_model",
    {
      description:
        "Returns the raw OpenAPI model for an Api. It describes the API response shape; check get_generation_guidance for how stored documents differ.",
      inputSchema: { api: apiSchema },
      annotations: { readOnlyHint: true },
    },
    ({ api }) => {
      const model = retrieveModel(api);
      return model ? text(model) : errorText(`No model found for '${api}'.`);
    },
  );

  server.registerTool(
    "get_generation_guidance",
    {
      description:
        "Returns sandbox-specific data-generation guidance for an Api: how the stored document shape differs from the " +
        "API model, which fields the handlers key and filter on, and system-managed fields. Authoritative where it differs from the model.",
      inputSchema: { api: apiSchema },
      annotations: { readOnlyHint: true },
    },
    ({ api }) => text(retrieveGuidance(api) ?? noGuidanceMessage(api)),
  );

  server.registerTool(
    "insert_entities",
    {
      description:
        `Inserts or replaces up to ${String(MAX_BATCH_SIZE)} generated records. Each item is {api, id, entity}; 'id' must match the ` +
        "entity's id. Listings need 'sellerId' and 'sku' in the entity (the key is derived from both); FBA inventory needs 'sellerSku'. " +
        "Writes fire the sandbox's data triggers (e.g. inventory deduction on order insert). Returns a per-item result.",
      inputSchema: {
        items: z
          .array(
            z.object({
              api: apiSchema,
              id: z.string().min(1),
              entity: z.record(z.string(), z.unknown()),
            }),
          )
          .min(1)
          .max(MAX_BATCH_SIZE),
      },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ items }) => {
      const results = items.map(({ api, id, entity }) => ({ api, id, ...insertEntity(api, id, entity) }));
      const failed = results.filter((r) => !r.ok).length;
      return json({ inserted: results.length - failed, failed, results });
    },
  );

  server.registerTool(
    "get_data",
    {
      description:
        "Returns the documents currently stored in the sandbox database, keyed by Api then storage key. Pass 'api' to restrict to one namespace.",
      inputSchema: { api: apiSchema.optional() },
      annotations: { readOnlyHint: true },
    },
    ({ api }) => json(snapshotData(api)),
  );

  server.registerTool(
    "clear_data",
    {
      description: "Deletes ALL data in the sandbox database (every Api namespace). Same as DELETE /data.",
      annotations: { destructiveHint: true },
    },
    () => {
      Context.instance.clear();
      return text("All data has been cleared.");
    },
  );

  server.registerTool(
    "list_scenarios",
    {
      description:
        "Lists the guided scenarios (pre-built, consistent fixture sets with runnable SP-API steps) available in the configured region, " +
        "with one line per scenario and track. Call get_scenario for a chosen scenario's full steps.",
      annotations: { readOnlyHint: true },
    },
    () => json(indexScenarios()),
  );

  server.registerTool(
    "get_scenario",
    {
      description:
        "Returns one guided scenario in full: every track with its ordered steps (method, path, status, note, body). " +
        "Paths are already region-resolved — call them against the sandbox base URL from get_sandbox_context.",
      inputSchema: { scenarioId: z.string().min(1) },
      annotations: { readOnlyHint: true },
    },
    ({ scenarioId }) => {
      const scenario = describeScenario(scenarioId);
      return scenario ? json(scenario) : errorText(`Scenario '${scenarioId}' not found (or not available in this region).`);
    },
  );

  server.registerTool(
    "get_sandbox_context",
    {
      description:
        "Returns the ambient facts needed to call the sandbox: base URL, operating mode, region, the resolved primary " +
        "marketplace and currency, and the seller id that owns the scenario fixtures. Call this before walking a scenario.",
      annotations: { readOnlyHint: true },
    },
    () => {
      const { marketplaceId, currency } = getRegionPrimaryMarketplace();
      return json({
        baseUrl: sandboxBaseUrl(),
        mode: CURRENT_MODE,
        region: resolveRegion(),
        marketplaceId,
        currency,
        scenarioSellerId: SCENARIO_SELLER_ID,
        notes: [
          "Scenario step paths already have {{MARKETPLACE_ID}}, {{CURRENCY}} and {{SELLER_ID}} substituted — send them as given.",
          "Step status 'runnable' works against this sandbox; 'pass-through' is proxied to real SP-API and needs a valid access token; 'planned' is not implemented yet — skip it.",
        ],
      });
    },
  );

  server.registerTool(
    "seed_scenario",
    {
      description: "Seeds a guided scenario's fixture data into the database (see list_scenarios). Does not fire data triggers.",
      inputSchema: { scenarioId: z.string().min(1) },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ scenarioId }) => {
      const result = seedScenarioById(scenarioId);
      return result ? json(result) : errorText(`Scenario '${scenarioId}' not found (or not available in this region).`);
    },
  );

  return server;
}

/** Express router serving the MCP Streamable HTTP endpoint in stateless mode (one server per request). */
export const mcpRouter: Router = Router();

mcpRouter.post("/", async (request: Request, response: Response) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!response.headersSent) {
      response.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  }
});

// Stateless mode keeps no sessions, so there is no SSE stream to open (GET) or session to end (DELETE).
mcpRouter.all("/", (_request: Request, response: Response) => {
  response
    .status(405)
    .set("Allow", "POST")
    .json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
});
