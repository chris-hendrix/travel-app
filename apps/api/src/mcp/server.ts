import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { withoutQueryParameters } from "@/plugins/query-logger.js";
import { McpToolRegistry } from "./tool-registry.js";
import { registerTripTools } from "./trip-tools.js";
import { registerItineraryTools } from "./itinerary-tools.js";
import { registerPlaceTools } from "./place-tools.js";
import { registerTravelTools } from "./travel-tools.js";
import { registerProposalTools } from "./proposal-tools.js";
import { REVIEWER_FIXTURE_IDS } from "./reviewer-fixtures.js";
import type { McpToolApp } from "./tool-registry.js";

interface McpOAuthVerifier {
  resource: string | URL;
  metadataUrl: string | URL;
  verifyAccessToken(token: string): Promise<{
    userId: string;
    displayName: string;
    clientId: string;
    grantId: string;
    scopes: readonly string[];
  } | null>;
}

const MCP_DEFAULT_SCOPE = "journiful:read journiful:write";
const MCP_BODY_LIMIT = 64 * 1024;

export async function registerMcpServer(
  app: FastifyInstance,
  oauth: McpOAuthVerifier,
  registerTools?: (registry: McpToolRegistry) => void,
): Promise<void> {
  const resource = new URL(oauth.resource);
  const allowedOrigins = new Set([
    resource.origin,
    ...app.config.FRONTEND_URL.split(",")
      .map((entry) => new URL(entry.trim()))
      .filter(({ protocol }) => protocol === "http:" || protocol === "https:")
      .map(({ origin }) => origin),
  ]);

  function challenge(reply: FastifyReply, error?: string, scope = MCP_DEFAULT_SCOPE) {
    const attributes = [
      `resource_metadata="${oauth.metadataUrl}"`,
      `scope="${scope}"`,
    ];
    if (error) attributes.push(`error="${error}"`);
    return reply.header("WWW-Authenticate", `Bearer ${attributes.join(", ")}`);
  }

  await app.register(async (route) => {
    route.setErrorHandler((error, request, reply) => {
      const status = error && typeof error === "object" && "statusCode" in error &&
        typeof error.statusCode === "number" && error.statusCode < 500
        ? error.statusCode
        : 500;
      if (status === 500) app.log.error({ requestId: request.id }, "Journiful MCP request failed");
      return reply
        .code(status)
        .send(jsonRpcError(status === 500 ? -32603 : -32600, status === 500
          ? "Journiful could not complete this request."
          : "Invalid MCP request."));
    });

    route.route({
      method: ["GET", "POST", "DELETE"],
      url: "/mcp",
      exposeHeadRoute: false,
      logLevel: "silent",
      bodyLimit: MCP_BODY_LIMIT,
      onRequest(request, reply, done) {
        reply.header("Cache-Control", "no-store");
        const origin = request.headers.origin;
        if (request.host.toLowerCase() !== resource.host ||
          `${request.protocol}:` !== resource.protocol ||
          (origin !== undefined && !allowedOrigins.has(origin))) {
          void reply.code(403).send(jsonRpcError(-32600, "The MCP request origin is forbidden."));
          return;
        }
        withoutQueryParameters(done);
      },
      async handler(request, reply) {
        const authorization = request.headers.authorization;
        const token = authorization?.match(/^Bearer ([A-Za-z0-9._~+/-]+=*)$/i)?.[1];
        if (!token) {
          return challenge(reply, authorization ? "invalid_token" : undefined)
            .code(401)
            .send(jsonRpcError(-32600, "Connect your Journiful account to continue."));
        }

        const principal = await oauth.verifyAccessToken(token);
        if (!principal) {
          return challenge(reply, "invalid_token")
            .code(401)
            .send(jsonRpcError(-32600, "The Journiful connection is no longer valid."));
        }
        if (request.method !== "POST") {
          return reply.header("Allow", "POST").code(405).send();
        }
        if (Array.isArray(request.body)) {
          return reply.code(400).send(jsonRpcError(-32600, "Send one MCP message per request."));
        }

        const accountType = principal.userId === REVIEWER_FIXTURE_IDS.reviewer
          ? "reviewer"
          : "user";
        const reviewerRuntime = accountType === "reviewer"
          ? app.mcpReviewerRuntime
          : undefined;
        if (accountType === "reviewer" &&
          (!reviewerRuntime?.available || !reviewerRuntime.db || !reviewerRuntime.services)) {
          return reply.code(503).send(jsonRpcError(-32603, "The reviewer account is temporarily unavailable."));
        }

        // Tool dependencies are selected only from the verified OAuth account.
        // A reviewer principal with an unavailable isolated database fails
        // closed and never falls back to the live application database.
        const reviewerServices = accountType === "reviewer" ? reviewerRuntime!.services! : undefined;
        const toolApp: McpToolApp = {
          db: reviewerRuntime?.db ?? app.db,
          controlDb: app.db,
          log: app.log,
          config: {
            FRONTEND_URL: app.config.FRONTEND_URL,
            GOOGLE_MAPS_API_KEY: accountType === "reviewer" ? "" : app.config.GOOGLE_MAPS_API_KEY,
          },
          tripService: reviewerServices?.tripService ?? app.tripService,
          eventService: reviewerServices?.eventService ?? app.eventService,
          accommodationService: reviewerServices?.accommodationService ?? app.accommodationService,
          memberTravelService: reviewerServices?.memberTravelService ?? app.memberTravelService,
          savedPlaceService: reviewerServices?.savedPlaceService ?? app.savedPlaceService,
          permissionsService: reviewerServices?.permissionsService ?? app.permissionsService,
          mutualsService: reviewerServices?.mutualsService ?? app.mutualsService,
          placeCache: reviewerServices?.placeCache ?? app.placeCache,
          invitationService: reviewerServices?.invitationService ?? app.invitationService,
          flightService: reviewerServices?.flightService ?? app.flightService,
          ...(app.mcpOAuth ? { mcpOAuth: app.mcpOAuth } : {}),
          isReviewer: accountType === "reviewer",
          reviewerRevision: accountType === "reviewer" ? app.mcpReviewerConfig.revision : null,
          reviewerClientId: accountType === "reviewer" ? app.mcpReviewerConfig.oauthClientId : null,
        };

        const server = new McpServer({ name: "Journiful", version: "1.0.0" }, {
          instructions: "Use Journiful to view and manage your trips. Supply individual reservation details or selected phone numbers only. Keep email messages, attachments, and address books in their source connector. Follow a Journiful approval link when a tool requires browser review.",
          maxToolInputElements: 512,
        });
        const registry = new McpToolRegistry(server, request, {
          app: toolApp,
          userId: principal.userId,
          clientId: principal.clientId,
          grantId: principal.grantId,
          accountType,
        }, principal.scopes);

        registry.register("get_journiful_account", {
          title: "Get Journiful account",
          description: "Show the display name of the Journiful account connected to this client.",
          scope: "journiful:read",
          inputSchema: z.strictObject({}),
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        }, async () => ({
          summary: `Connected to Journiful as ${principal.displayName}.`,
          data: { displayName: principal.displayName },
        }));
        registerTripTools(registry);
        registerItineraryTools(registry);
        registerPlaceTools(registry);
        registerTravelTools(registry);
        registerProposalTools(registry);
        registerTools?.(registry);

        const requiredScope = registry.missingScopeForRequest(request.body);
        if (requiredScope) {
          return challenge(reply, "insufficient_scope", requiredScope)
            .code(403)
            .send(jsonRpcError(-32600, "Reconnect Journiful with the required access."));
        }

        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
        });
        await server.connect(transport);
        try {
          // Fastify already parsed the input. Only the protocol headers are
          // needed by the SDK, so the bearer token remains in this route.
          const response = await transport.handleRequest(toTransportRequest(resource, request), {
            parsedBody: request.body,
          });
          response.headers.forEach((value, key) => reply.header(key, value));
          return reply.code(response.status).send(response.body ? await response.text() : undefined);
        } finally {
          await server.close();
        }
      },
    });
  });
}

function toTransportRequest(resource: URL, request: FastifyRequest): Request {
  const headers = new Headers();
  for (const key of ["accept", "content-type", "mcp-protocol-version"]) {
    const value = request.headers[key];
    if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  return new Request(resource, { method: "POST", headers });
}

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: "2.0", id: null, error: { code, message } };
}
