import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { db } from "@/config/database.js";
import { env } from "@/config/env.js";
import {
  mcpOAuthRecords,
  mcpOAuthBrowserStates,
  mcpWriteProposals,
  users,
} from "@/db/schema/index.js";
import { issueMcpTestToken } from "../mcp-helpers.js";
import { generateUniquePhone } from "../test-utils.js";
import { registerMcpOAuth } from "@/mcp/oauth.js";
import { userRoutes } from "@/routes/user.routes.js";
import { MCP_TEST_ORIGIN } from "../mcp-helpers.js";
import { createMcpProposal } from "@/mcp/proposal-tools.js";
import { revokeMcpAccount } from "@/mcp/revoke-account.js";

async function makeApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false, trustProxy: true });
  instance.setValidatorCompiler(validatorCompiler);
  instance.setSerializerCompiler(serializerCompiler);
  instance.decorate("config", env);
  instance.decorate("db", db);
  instance.decorate("authService", { isBlacklisted: async () => false } as never);
  await instance.register(cookie);
  await instance.register(jwt, {
    secret: env.JWT_SECRET,
    cookie: { cookieName: "auth_token", signed: false },
  });
  registerMcpOAuth(instance, {
    issuer: MCP_TEST_ORIGIN,
    cookieKeys: ["mcp-oauth-test-cookie-key-over-thirty-two-characters"],
    production: false,
  });
  await instance.register(userRoutes, { prefix: "/api/users" });
  await instance.ready();
  return instance;
}

describe("DELETE /api/users/me/mcp", () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
  });

  it("disconnects only the signed-in account and invalidates its MCP token and unapplied proposals", async () => {
    app = await makeApp();
    const [owner, other] = await db.insert(users).values([
      { phoneNumber: generateUniquePhone(), displayName: "MCP Owner" },
      { phoneNumber: generateUniquePhone(), displayName: "Other Account" },
    ]).returning();
    const owned = await issueMcpTestToken(app, owner!.id);
    const unrelated = await issueMcpTestToken(app, other!.id);
    const client = await app.mcpOAuth!.provider.Client.find(owned.clientId);
    expect(client).toBeTruthy();
    const refreshToken = await new app.mcpOAuth!.provider.RefreshToken({
      accountId: owner!.id,
      client: client!,
      grantId: owned.grantId,
      gty: "authorization_code",
      aud: app.mcpOAuth!.resource,
      scope: "journiful:read journiful:write",
    }).save();
    const session = app.jwt.sign({ sub: owner!.id, name: owner!.displayName });

    const [pending, approved] = await db.insert(mcpWriteProposals).values([
      { actorId: owner!.id, tripId: "00000000-0000-0000-0000-000000000001", kind: "invite", payload: {}, status: "pending", expiresAt: new Date(Date.now() + 60_000) },
      { actorId: owner!.id, tripId: "00000000-0000-0000-0000-000000000001", kind: "import_event", payload: {}, status: "approved", expiresAt: new Date(Date.now() + 60_000) },
    ]).returning();
    await db.insert(mcpOAuthBrowserStates).values({
      uid: `disconnect-${owner!.id}`,
      csrf: "browser-csrf",
      userId: owner!.id,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const csrf = await app.inject({
      method: "DELETE",
      url: "/api/users/me/mcp",
      cookies: { auth_token: session },
      headers: { origin: "https://attacker.invalid" },
    });
    expect(csrf.statusCode).toBe(403);
    expect(await app.mcpOAuth!.verifyAccessToken(owned.token)).not.toBeNull();

    const wrongIdentity = await app.inject({
      method: "DELETE",
      url: "/api/users/me/mcp",
      cookies: { auth_token: app.jwt.sign({ sub: other!.id }) },
    });
    expect(wrongIdentity.statusCode).toBe(200);
    expect(await app.mcpOAuth!.verifyAccessToken(owned.token)).not.toBeNull();
    expect(await app.mcpOAuth!.verifyAccessToken(unrelated.token)).toBeNull();

    const deniedMcpBearer = await app.inject({
      method: "DELETE",
      url: "/api/users/me/mcp",
      headers: { authorization: `Bearer ${owned.token}` },
    });
    expect(deniedMcpBearer.statusCode).toBe(401);

    const issuer = new URL(app.mcpOAuth!.issuer);
    const attemptRefresh = () => app.inject({
      method: "POST",
      url: "/mcp/oauth/token",
      headers: {
        host: issuer.host,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: owned.clientId,
        refresh_token: refreshToken,
        resource: app.mcpOAuth!.resource,
      }).toString(),
    });
    const [ownSessionDisconnect, racingRefresh] = await Promise.all([
      app.inject({
        method: "DELETE",
        url: "/api/users/me/mcp",
        cookies: { auth_token: session },
        headers: { origin: app.config.FRONTEND_URL.split(",")[0] },
      }),
      attemptRefresh(),
    ]);
    expect(ownSessionDisconnect.statusCode).toBe(200);
    expect(await app.mcpOAuth!.verifyAccessToken(owned.token)).toBeNull();
    expect(await app.mcpOAuth!.verifyAccessToken(unrelated.token)).toBeNull();
    if (racingRefresh.statusCode === 200) {
      expect(await app.mcpOAuth!.verifyAccessToken(racingRefresh.json().access_token)).toBeNull();
    }
    expect((await attemptRefresh()).statusCode).not.toBe(200);
    expect(await db.select().from(mcpWriteProposals).where(and(
      eq(mcpWriteProposals.id, pending!.id),
    ))).toHaveLength(0);
    expect(await db.select().from(mcpWriteProposals).where(eq(mcpWriteProposals.id, approved!.id))).toHaveLength(0);
    expect(await db.select().from(mcpOAuthRecords).where(and(
      eq(mcpOAuthRecords.issuer, app.mcpOAuth!.issuer),
      eq(mcpOAuthRecords.userId, owner!.id),
    ))).toHaveLength(0);
    expect(await db.select().from(mcpOAuthBrowserStates).where(eq(mcpOAuthBrowserStates.uid, `disconnect-${owner!.id}`))).toHaveLength(0);
    const reconnected = await issueMcpTestToken(app, owner!.id);
    expect(await app.mcpOAuth!.verifyAccessToken(reconnected.token)).not.toBeNull();
  });

  it("serializes proposal creation with disconnect when access was verified first", async () => {
    app = await makeApp();
    const [owner] = await db.insert(users).values({
      phoneNumber: generateUniquePhone(),
      displayName: "MCP Race Account",
    }).returning();
    const issued = await issueMcpTestToken(app, owner!.id);
    const principal = await app.mcpOAuth!.verifyAccessToken(issued.token);
    expect(principal).not.toBeNull();

    const concurrent = await Promise.allSettled([
      createMcpProposal(
        app,
        principal!.userId,
        principal!.grantId,
        "00000000-0000-0000-0000-000000000001",
        "invite",
        { summary: "Race proposal" },
      ),
      revokeMcpAccount(db, app.mcpOAuth!.issuer, owner!.id),
    ]);
    expect(concurrent[1]!.status).toBe("fulfilled");
    expect(await db.select().from(mcpWriteProposals).where(eq(mcpWriteProposals.actorId, owner!.id))).toHaveLength(0);
    await expect(createMcpProposal(
      app,
      principal!.userId,
      principal!.grantId,
      "00000000-0000-0000-0000-000000000001",
      "invite",
      { summary: "After disconnect" },
    )).rejects.toMatchObject({ code: "MCP_CONNECTION_REVOKED" });
  });
});
