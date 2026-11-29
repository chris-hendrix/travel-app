import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "@/config/env.js";
import { users } from "@/db/schema/index.js";
import { buildTestApp } from "../helpers.js";
import { createMcpTestAccount, mcpRequest, MCP_TEST_ORIGIN } from "../mcp-helpers.js";

let app: FastifyInstance | undefined;
const originalEnv = { ...env };

beforeEach(() => {
  env.MCP_ENABLED = true;
  env.MCP_PUBLIC_ORIGIN = MCP_TEST_ORIGIN;
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  Object.assign(env, originalEnv);
});

describe("/mcp", () => {
  it("does not mount OAuth discovery or transport while disabled", async () => {
    env.MCP_ENABLED = false;
    app = await buildTestApp();

    expect((await mcpRequest(app, "initialize")).statusCode).toBe(404);
    expect(
      (await app.inject("/.well-known/oauth-protected-resource/mcp")).statusCode,
    ).toBe(404);
  });

  it("advertises the OAuth protected resource when authentication is missing", async () => {
    app = await buildTestApp();
    const response = await mcpRequest(app, "initialize");

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toContain(
      `resource_metadata="${MCP_TEST_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("rejects unrecognized browser origins and mismatched hosts before access token checks", async () => {
    app = await buildTestApp();

    expect(
      (
        await mcpRequest(app, "initialize", {
          headers: { origin: "https://untrusted.example" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await mcpRequest(app, "initialize", { headers: { host: "evil.test" } }))
        .statusCode,
    ).toBe(403);
  });

  it("rejects an Expo session bearer token on the MCP resource", async () => {
    app = await buildTestApp();
    const session = app.jwt.sign({ sub: "11111111-1111-4111-8111-111111111111" });
    const response = await mcpRequest(app, "initialize", { token: session });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toContain('error="invalid_token"');
  });

  it("initializes and discovers tools through the stateless transport", async () => {
    app = await buildTestApp();
    const { token } = await createMcpTestAccount(app);
    const initialize = await mcpRequest(app, "initialize", { token });
    const list = await mcpRequest(app, "tools/list", { token });

    expect(initialize.statusCode).toBe(200);
    expect(initialize.headers["mcp-session-id"]).toBeUndefined();
    expect(initialize.json().result.serverInfo.name).toBe("Journiful");
    expect(list.statusCode).toBe(200);
    expect(list.json().result.tools).toContainEqual(
      expect.objectContaining({
        name: "get_journiful_account",
        annotations: expect.objectContaining({ readOnlyHint: true }),
      }),
    );
  });

  it("returns the signed-in profile without exposing the SMS phone", async () => {
    app = await buildTestApp();
    const { token, user } = await createMcpTestAccount(app);
    const response = await mcpRequest(app, "tools/call", {
      token,
      params: { name: "get_journiful_account", arguments: {} },
    });

    expect(response.json().result.structuredContent).toEqual({
      displayName: user.displayName,
    });
    expect(response.body).not.toContain(user.phoneNumber);
  });

  it("denies access when the requested tool scope is missing", async () => {
    app = await buildTestApp();
    const { token } = await createMcpTestAccount(app, "journiful:write");
    const response = await mcpRequest(app, "tools/call", {
      token,
      params: { name: "get_journiful_account", arguments: {} },
    });

    expect(response.statusCode).toBe(403);
    expect(response.headers["www-authenticate"]).toContain('error="insufficient_scope"');
    expect(response.headers["www-authenticate"]).toContain('scope="journiful:read"');
  });

  it("rechecks bans and profile state after a grant has been issued", async () => {
    app = await buildTestApp();
    const { token, user } = await createMcpTestAccount(app);

    await app.db.update(users).set({ displayName: "" }).where(eq(users.id, user.id));
    expect((await mcpRequest(app, "tools/list", { token })).statusCode).toBe(401);

    await app.db.update(users).set({ status: "banned" }).where(eq(users.id, user.id));
    expect((await mcpRequest(app, "tools/list", { token })).statusCode).toBe(401);
  });
});
