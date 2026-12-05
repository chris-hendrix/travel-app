import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "@/config/env.js";
import { rateLimitEntries, trips, users } from "@/db/schema/index.js";
import { buildTestApp } from "../helpers.js";
import { createMcpTestAccount, issueMcpTestToken, mcpRequest, MCP_TEST_ORIGIN } from "../mcp-helpers.js";
import { UserService } from "@/services/user.service.js";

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
    expect(
      (await app.inject("/.well-known/oauth-authorization-server")).statusCode,
    ).toBe(404);
    expect((await app.inject("/mcp/oauth/authorize")).statusCode).toBe(404);
    expect(
      (await app.inject("/mcp/oauth/interaction/not-a-session/approve", {
        method: "POST",
        payload: "csrf=invalid",
        headers: {
          origin: MCP_TEST_ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
        },
      })).statusCode,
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
    expect(initialize.json().result.instructions).toContain("individual reservation fields selected by the user");
    expect(initialize.json().result.instructions).toContain("keep email messages, attachments");
    expect(list.statusCode).toBe(200);
    const tools = list.json().result.tools;
    expect(tools).toContainEqual(expect.objectContaining({
      name: "get_journiful_account",
      annotations: expect.objectContaining({ readOnlyHint: true }),
    }));
    expect(tools).toContainEqual(expect.objectContaining({
      name: "update_trip",
      annotations: expect.objectContaining({ readOnlyHint: false, destructiveHint: true, idempotentHint: true }),
    }));
    expect(tools).toContainEqual(expect.objectContaining({
      name: "apply_mcp_approval",
      annotations: expect.objectContaining({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }),
      description: expect.stringContaining("send invitations or cancel a trip"),
    }));
    expect(tools).toContainEqual(expect.objectContaining({
      name: "pin_trip_place",
      annotations: expect.objectContaining({ readOnlyHint: false, idempotentHint: true }),
    }));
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

    await new UserService(app.db).deleteAccount(user.id);
    expect((await mcpRequest(app, "tools/list", { token })).statusCode).toBe(401);
  });

  it("shares the 30 per minute write budget by account across clients and source addresses", async () => {
    app = await buildTestApp();
    const firstClient = await createMcpTestAccount(app);
    const secondClient = await issueMcpTestToken(app, firstClient.user.id);
    const otherAccount = await createMcpTestAccount(app);
    const key = `mcp:write:${firstClient.user.id}`;
    await app.db.insert(rateLimitEntries).values({
      key,
      count: 29,
      expiresAt: new Date(Date.now() + 60_000),
    }).onConflictDoUpdate({
      target: rateLimitEntries.key,
      set: { count: 29, expiresAt: new Date(Date.now() + 60_000) },
    });

    const firstWrite = await mcpRequest(app, "tools/call", {
      token: firstClient.token,
      remoteAddress: "198.51.100.10",
      params: { name: "create_trip", arguments: { name: "Within budget", destination: "Lisbon", timezone: "UTC" } },
    });
    expect(firstWrite.json().result.isError).toBeUndefined();

    const createTrip = vi.spyOn(app.tripService, "createTrip");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const exhausted = await mcpRequest(app, "tools/call", {
        token: secondClient.token,
        remoteAddress: "203.0.113.25",
        params: { name: "create_trip", arguments: { name: "Must not exist", destination: "Paris", timezone: "UTC" } },
      });
      expect(exhausted.json().result).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "MCP_WRITE_RATE_LIMITED", retryAfterSeconds: expect.any(Number) } },
      });
      expect(exhausted.json().result.structuredContent.error.retryAfterSeconds).toBeGreaterThan(0);
      expect(exhausted.json().result.content[0].text).toContain("Try again in");
      expect(createTrip).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await app.db.query.trips.findFirst({ where: eq(trips.name, "Must not exist") })).toBeUndefined();

      const read = await mcpRequest(app, "tools/call", {
        token: secondClient.token,
        params: { name: "get_journiful_account", arguments: {} },
      });
      expect(read.json().result.isError).toBeUndefined();

      const otherAccountWrite = await mcpRequest(app, "tools/call", {
        token: otherAccount.token,
        params: { name: "create_trip", arguments: { name: "Other account budget", destination: "Rome", timezone: "UTC" } },
      });
      expect(otherAccountWrite.json().result.isError).toBeUndefined();
      expect((await app.db.query.rateLimitEntries.findFirst({ where: eq(rateLimitEntries.key, `mcp:write:${otherAccount.user.id}`) }))?.count).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      createTrip.mockRestore();
      await app.db.delete(rateLimitEntries).where(eq(rateLimitEntries.key, key));
    }
  });

  it("does not spend the write budget for invalid tool input", async () => {
    app = await buildTestApp();
    const { token, user } = await createMcpTestAccount(app);
    const invalid = await mcpRequest(app, "tools/call", {
      token,
      params: { name: "create_trip", arguments: { name: "", destination: "Lisbon", timezone: "UTC" } },
    });
    expect(invalid.json().result.isError).toBe(true);
    expect(await app.db.query.rateLimitEntries.findFirst({ where: eq(rateLimitEntries.key, `mcp:write:${user.id}`) })).toBeUndefined();
  });
});
