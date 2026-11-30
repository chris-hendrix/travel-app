import type { FastifyInstance } from "fastify";
import { mcpPilotEnrollments, users } from "@/db/schema/index.js";
import { generateUniquePhone } from "./test-utils.js";

export const MCP_TEST_ORIGIN = "http://127.0.0.1:18000";
const MCP_TEST_HOST = new URL(MCP_TEST_ORIGIN).host;
const MCP_TEST_SCOPES = "journiful:read journiful:write";
const PROTOCOL_VERSION = "2025-11-25";

interface McpRequestOptions {
  token?: string;
  params?: Record<string, unknown>;
  headers?: Record<string, string>;
  remoteAddress?: string;
}

export function mcpRequest(app: FastifyInstance, method: string, options: McpRequestOptions = {}) {
  const params = method === "initialize"
    ? { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "test", version: "1" } }
    : options.params;

  return app.inject({
    method: "POST",
    url: "/mcp",
    ...(options.remoteAddress ? { remoteAddress: options.remoteAddress } : {}),
    headers: {
      host: MCP_TEST_HOST,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    payload: { jsonrpc: "2.0", id: 1, method, params },
  });
}

export function callMcpTool(
  app: FastifyInstance,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  return mcpRequest(app, "tools/call", { token, params: { name, arguments: args } });
}

/** Seed an actual provider grant for transport tests. OAuth route tests cover the browser and token exchange. */
export async function issueMcpTestToken(
  app: FastifyInstance,
  userId: string,
  scope = MCP_TEST_SCOPES,
) {
  const oauth = app.mcpOAuth;
  if (!oauth) throw new Error("The fixture requires the Journiful OAuth server.");

  const protectedResource = await app.inject({
    method: "GET",
    url: new URL(oauth.metadataUrl).pathname,
    headers: { host: MCP_TEST_HOST },
  });
  const issuer = new URL(protectedResource.json().authorization_servers[0]);
  const metadata = await app.inject({
    method: "GET",
    url: `/.well-known/oauth-authorization-server${issuer.pathname === "/" ? "" : issuer.pathname}`,
    headers: { host: MCP_TEST_HOST },
  });
  const registration = await app.inject({
    method: "POST",
    url: new URL(metadata.json().registration_endpoint).pathname,
    headers: { host: MCP_TEST_HOST },
    payload: {
      client_name: "Journiful test client",
      application_type: "native",
      redirect_uris: ["http://127.0.0.1:18765/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  });
  if (registration.statusCode !== 201) {
    throw new Error(`MCP test client registration failed (${registration.statusCode}): ${registration.body}`);
  }

  const client = await oauth.provider.Client.find(registration.json().client_id);
  if (!client) throw new Error("The MCP test client was not persisted.");

  const resource = String(oauth.resource);
  const grant = new oauth.provider.Grant({ accountId: userId, clientId: client.clientId });
  grant.addResourceScope(resource, scope);
  const grantId = await grant.save();
  const token = await new oauth.provider.AccessToken({
    accountId: userId,
    client,
    grantId,
    gty: "authorization_code",
    aud: resource,
    scope,
  }).save();
  return { token, grantId, clientId: client.clientId };
}

export async function createMcpTestAccount(app: FastifyInstance, scope = MCP_TEST_SCOPES) {
  const [user] = await app.db.insert(users).values({
    phoneNumber: generateUniquePhone(),
    displayName: "Journiful Tester",
    timezone: "UTC",
  }).returning();
  if (!user) throw new Error("Could not seed the Journiful MCP test account.");

  await app.db.insert(mcpPilotEnrollments).values({ phoneNumber: user.phoneNumber, userId: user.id });
  return { user, ...await issueMcpTestToken(app, user.id, scope) };
}
