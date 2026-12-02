import { createHash } from "node:crypto";
import Fastify, { type InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, count, eq } from "drizzle-orm";
import { db } from "@/config/database.js";
import { mcpOAuthRecords, rateLimitEntries, users } from "@/db/schema/index.js";
import { registerMcpOAuth } from "@/mcp/oauth.js";
import { REVIEWER_FIXTURE_IDS } from "@/mcp/reviewer-fixtures.js";
import type { ReviewerConfig } from "@/mcp/reviewer-config.js";
import { generateUniquePhone } from "../test-utils.js";

const redirect = "http://127.0.0.1:50001/callback";
const verifier = "generation-of-a-long-verifier-for-a-protocol-test";
const challenge = createHash("sha256").update(verifier).digest("base64url");
const scopes = "journiful:read journiful:write";

type OAuthFixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(issuer: string, accountId: string, reviewerConfig?: ReviewerConfig) {
  const app = Fastify({ logger: false, trustProxy: true });
  app.decorate("db", db);
  if (reviewerConfig) app.decorate("mcpReviewerConfig", reviewerConfig);
  let interactionAccountId = accountId;
  const oauth = registerMcpOAuth(app, {
    issuer,
    cookieKeys: ["mcp-oauth-test-cookie-key-over-thirty-two-characters"],
    production: false,
  });
  // Substitute only the browser's explicit approval. The real provider handles
  // discovery, registration, authorize/resume, storage, and token exchanges.
  app.post<{ Params: { uid: string } }>(
    "/mcp/oauth/interaction/:uid",
    async (request, reply) => {
      const details = await oauth.provider.interactionDetails(
        request.raw,
        reply.raw,
      );
      if (request.params.uid !== details.uid) return reply.code(400).send();
      const grant = new oauth.provider.Grant({
        accountId: interactionAccountId,
        clientId: String(details.params.client_id),
      });
      grant.addOIDCScope(scopes);
      grant.addResourceScope(oauth.resource, scopes);
      const grantId = await grant.save();
      reply.hijack();
      await oauth.provider.interactionFinished(
        request.raw,
        reply.raw,
        { login: { accountId: interactionAccountId, remember: false }, consent: { grantId } },
        { mergeWithLastSubmission: false },
      );
    },
  );
  await app.ready();
  const host = new URL(issuer);
  return {
    app,
    oauth,
    setInteractionAccountId(userId: string) { interactionAccountId = userId; },
    inject: (options: InjectOptions) =>
      app.inject({
        ...options,
        headers: { host: host.host, ...options.headers },
      }),
  };
}

async function register(
  instance: OAuthFixture,
  redirectUri = redirect,
  clientScope?: string,
) {
  const response = await instance.inject({
    method: "POST",
    url: "/mcp/oauth/register",
    payload: {
      client_name: "OAuth test client",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: [redirectUri],
      ...(clientScope ? { scope: clientScope } : {}),
    },
  });
  return response;
}

function authorizationUrl(
  instance: OAuthFixture,
  clientId: string,
  extras = {},
) {
  return `/mcp/oauth/authorize?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: instance.oauth.resource,
    state: "keep this state unchanged",
    scope: scopes,
    ...extras,
  })}`;
}

async function authorize(instance: OAuthFixture, redirectUri = redirect) {
  const registration = await register(instance);
  expect(registration.statusCode, registration.body).toBe(201);
  const clientId = registration.json<{ client_id: string }>().client_id;
  return authorizeClient(instance, clientId, redirectUri);
}

async function authorizeClient(
  instance: OAuthFixture,
  clientId: string,
  redirectUri = redirect,
) {
  const cookies = new Map<string, string>();
  const request = async (method: "GET" | "POST", url: string) => {
    const response = await instance.inject({
      method,
      url,
      headers: { cookie: [...cookies.values()].join("; ") },
    });
    for (const value of response.cookies) {
      cookies.set(value.name, `${value.name}=${value.value}`);
    }
    expect(response.statusCode, response.body).toBe(303);
    return new URL(String(response.headers.location), instance.oauth.issuer);
  };
  const interaction = await request(
    "GET",
    authorizationUrl(instance, clientId, { redirect_uri: redirectUri }),
  );
  expect(interaction.pathname).toMatch(/^\/mcp\/oauth\/interaction\//);
  const resume = await request("POST", interaction.pathname);
  const result = await request("GET", `${resume.pathname}${resume.search}`);
  expect(result.origin + result.pathname).toBe(redirectUri);
  expect(result.searchParams.get("state")).toBe("keep this state unchanged");
  expect(result.searchParams.get("error")).toBeNull();
  const code = result.searchParams.get("code");
  expect(code).toBeTruthy();
  return { clientId, code: code!, redirectUri };
}

function token(instance: OAuthFixture, payload: Record<string, string>) {
  return instance.inject({
    method: "POST",
    url: "/mcp/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams(payload).toString(),
  });
}

function exchange(
  instance: OAuthFixture,
  attempt: Awaited<ReturnType<typeof authorize>>,
  overrides = {},
) {
  return token(instance, {
    grant_type: "authorization_code",
    client_id: attempt.clientId,
    code: attempt.code,
    redirect_uri: attempt.redirectUri,
    code_verifier: verifier,
    resource: instance.oauth.resource,
    ...overrides,
  });
}

function refresh(
  instance: OAuthFixture,
  clientId: string,
  refreshToken: string,
) {
  return token(instance, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
    resource: instance.oauth.resource,
  });
}

describe("Journiful MCP OAuth", () => {
  let local: OAuthFixture;
  let alternate: OAuthFixture;
  let reviewer: OAuthFixture;
  let reviewerConfig: ReviewerConfig;
  let accountId: string;

  beforeAll(async () => {
    const [user] = await db
      .insert(users)
      .values({
        phoneNumber: generateUniquePhone(),
        displayName: "OAuth Test Account",
        timezone: "America/New_York",
      })
      .returning();
    accountId = user!.id;
    await db.insert(users).values({
      id: REVIEWER_FIXTURE_IDS.reviewer,
      phoneNumber: "demo:reviewer-account",
      displayName: "Journiful Reviewer",
      timezone: "America/New_York",
    }).onConflictDoNothing();
    reviewerConfig = {
      enabled: true,
      disabledReason: null,
      passwordHash: "scrypt$32768$8$3$0123456789abcdef0123456789abcdef$" + "0123456789abcdef".repeat(4),
      databaseUrl: "postgresql://reviewer:secret@localhost/reviewer",
      migrationUrl: null,
      oauthClientId: "journiful-reviewer-test-client",
      oauthRedirectUri: redirect,
      revision: "reviewer-revision-one",
    };
    local = await fixture("http://127.0.0.1:8000", accountId);
    alternate = await fixture("http://127.0.0.1:8010", accountId);
    reviewer = await fixture("http://127.0.0.1:8020", REVIEWER_FIXTURE_IDS.reviewer, reviewerConfig);
  });

  afterAll(async () => {
    await db.delete(mcpOAuthRecords).where(and(
      eq(mcpOAuthRecords.userId, REVIEWER_FIXTURE_IDS.reviewer),
      eq(mcpOAuthRecords.issuer, "http://127.0.0.1:8020"),
    ));
    await Promise.all([local?.app.close(), alternate?.app.close(), reviewer?.app.close()]);
  });

  it("publishes matching protected resource and authorization server metadata", async () => {
    const resource = await local.inject({
      method: "GET",
      url: "/.well-known/oauth-protected-resource/mcp",
    });
    expect(resource.statusCode).toBe(200);
    expect(resource.json()).toMatchObject({
      resource: "http://127.0.0.1:8000/mcp",
      authorization_servers: ["http://127.0.0.1:8000"],
      scopes_supported: ["journiful:read", "journiful:write"],
    });
    const server = await local.inject({
      method: "GET",
      url: "/.well-known/oauth-authorization-server",
    });
    expect(server.statusCode).toBe(200);
    expect(server.json()).toMatchObject({
      issuer: "http://127.0.0.1:8000",
      authorization_endpoint: "http://127.0.0.1:8000/mcp/oauth/authorize",
      registration_endpoint: "http://127.0.0.1:8000/mcp/oauth/register",
      token_endpoint: "http://127.0.0.1:8000/mcp/oauth/token",
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  it("allows the browser OAuth resume form to submit only to registered callback schemes", async () => {
    const registration = await register(local);
    const clientId = registration.json<{ client_id: string }>().client_id;
    const cookies = new Map<string, string>();
    const saveCookies = (response: Awaited<ReturnType<typeof local.inject>>) => {
      for (const cookie of response.cookies) {
        cookies.set(cookie.name, `${cookie.name}=${cookie.value}`);
      }
    };
    const host = new URL(local.oauth.issuer).host;
    const entry = await local.inject({
      method: "GET",
      url: authorizationUrl(local, clientId),
      headers: { host },
    });
    saveCookies(entry);
    expect(entry.statusCode).toBe(303);

    const interaction = await local.inject({
      method: "POST",
      url: String(entry.headers.location),
      headers: { host, cookie: [...cookies.values()].join("; ") },
    });
    saveCookies(interaction);
    expect(interaction.statusCode).toBe(303);

    const resume = await local.inject({
      method: "GET",
      url: String(interaction.headers.location),
      headers: {
        host,
        cookie: [...cookies.values()].join("; "),
        accept: "text/html,application/xhtml+xml",
      },
    });
    expect(resume.statusCode).toBe(303);
    expect(resume.headers["content-security-policy"]).toContain("script-src 'unsafe-inline'");
    expect(resume.headers["content-security-policy"]).toContain(`form-action ${new URL(redirect).origin}`);
    expect(entry.headers["content-security-policy"]).toContain("form-action 'none'");
  });

  it("registers native public clients and permits a different loopback port", async () => {
    const registered = await register(local);
    expect(registered.statusCode, registered.body).toBe(201);
    expect(registered.json()).toMatchObject({
      token_endpoint_auth_method: "none",
      redirect_uris: [redirect],
    });
    expect(registered.json()).not.toHaveProperty("client_secret");
    const attempt = await authorize(local, "http://127.0.0.1:50002/callback");
    const issued = await exchange(local, attempt);
    expect(issued.statusCode).toBe(200);
    const accessToken = issued.json<{ access_token: string }>().access_token;
    expect(await local.oauth.verifyAccessToken(accessToken)).toEqual({
      userId: accountId,
      displayName: "OAuth Test Account",
      clientId: attempt.clientId,
      grantId: expect.any(String),
      scopes: ["journiful:read", "journiful:write"],
    });
  });

  it("accepts the resource scopes MCP clients include in dynamic registration", async () => {
    const registered = await register(local, redirect, scopes);
    expect(registered.statusCode, registered.body).toBe(201);
    expect(registered.json()).toMatchObject({ scope: scopes });
  });

  it("groups IPv6 registration sources and rejects before persisting a client", async () => {
    const prefix = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:7`;
    for (let index = 1; index <= 12; index += 1) {
      const response = await local.inject({
        method: "POST",
        url: "/mcp/oauth/register",
        headers: { "x-forwarded-for": `${prefix}::${index}` },
        payload: {
          client_name: "IPv6 quota client",
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          redirect_uris: [redirect],
        },
      });
      expect(response.statusCode, response.body).toBe(201);
    }

    const [before] = await db
      .select({ total: count() })
      .from(mcpOAuthRecords)
      .where(
        and(
          eq(mcpOAuthRecords.issuer, local.oauth.issuer),
          eq(mcpOAuthRecords.model, "Client"),
        ),
      );
    const denied = await local.inject({
      method: "POST",
      url: "/mcp/oauth/register",
      headers: { "x-forwarded-for": `${prefix}::13` },
      payload: {
        client_name: "IPv6 quota client",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [redirect],
      },
    });
    const [after] = await db
      .select({ total: count() })
      .from(mcpOAuthRecords)
      .where(
        and(
          eq(mcpOAuthRecords.issuer, local.oauth.issuer),
          eq(mcpOAuthRecords.model, "Client"),
        ),
      );

    expect(denied.statusCode).toBe(429);
    expect(after!.total).toBe(before!.total);
  });

  it("enforces the shared registration ceiling before persisting a client", async () => {
    const key = "mcp-oauth:registration:global";
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await db
      .insert(rateLimitEntries)
      .values({ key, count: 500, expiresAt })
      .onConflictDoUpdate({
        target: rateLimitEntries.key,
        set: { count: 500, expiresAt },
      });
    try {
      const [before] = await db
        .select({ total: count() })
        .from(mcpOAuthRecords)
        .where(
          and(
            eq(mcpOAuthRecords.issuer, local.oauth.issuer),
            eq(mcpOAuthRecords.model, "Client"),
          ),
        );
      const denied = await local.inject({
        method: "POST",
        url: "/mcp/oauth/register",
        headers: { "x-forwarded-for": "198.51.100.41" },
        payload: {
          client_name: "OAuth test client",
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          redirect_uris: [redirect],
        },
      });
      const [after] = await db
        .select({ total: count() })
        .from(mcpOAuthRecords)
        .where(
          and(
            eq(mcpOAuthRecords.issuer, local.oauth.issuer),
            eq(mcpOAuthRecords.model, "Client"),
          ),
        );

      expect(denied.statusCode).toBe(429);
      expect(after!.total).toBe(before!.total);
    } finally {
      await db.delete(rateLimitEntries).where(eq(rateLimitEntries.key, key));
    }
  });

  it("rejects invalid redirects and does not send an authorization response to a mismatched path", async () => {
    for (const uri of [
      "http://elsewhere.test/callback",
      "javascript:alert(1)",
      `${redirect}#fragment`,
    ]) {
      const response = await register(local, uri);
      expect(response.statusCode).toBe(400);
    }
    const clientId = (await register(local)).json<{ client_id: string }>()
      .client_id;
    const request = await local.inject({
      method: "GET",
      url: authorizationUrl(local, clientId, {
        redirect_uri: `${redirect}/unregistered`,
      }),
    });
    expect(request.statusCode).toBe(400);
    expect(request.headers.location).toBeUndefined();
  });

  it("requires S256 and rejects missing or invalid code verifiers", async () => {
    const clientId = (await register(local)).json<{ client_id: string }>()
      .client_id;
    const url = new URL(authorizationUrl(local, clientId), local.oauth.issuer);
    url.searchParams.delete("code_challenge");
    url.searchParams.delete("code_challenge_method");
    const missing = await local.inject({
      method: "GET",
      url: `${url.pathname}${url.search}`,
    });
    expect(
      new URL(String(missing.headers.location)).searchParams.get("error"),
    ).toBe("invalid_request");

    const attempt = await authorize(local);
    for (const codeVerifier of [
      "",
      "different-verifier-with-more-than-43-characters",
    ]) {
      const invalid = await exchange(local, attempt, {
        code_verifier: codeVerifier,
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({ error: "invalid_grant" });
    }
    expect((await exchange(local, attempt)).statusCode).toBe(200);
  });

  it("rejects expired codes and prevents concurrent code replay", async () => {
    const expired = await authorize(local);
    await db
      .update(mcpOAuthRecords)
      .set({ expiresAt: new Date(0) })
      .where(
        and(
          eq(mcpOAuthRecords.issuer, local.oauth.issuer),
          eq(mcpOAuthRecords.model, "AuthorizationCode"),
          eq(
            mcpOAuthRecords.key,
            createHash("sha256").update(expired.code).digest("hex"),
          ),
        ),
      );
    const invalid = await exchange(local, expired);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: "invalid_grant" });

    const attempt = await authorize(local);
    const responses = await Promise.all([
      exchange(local, attempt),
      exchange(local, attempt),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([
      200, 400,
    ]);
    const issued = responses.find((response) => response.statusCode === 200)!;
    expect(
      await local.oauth.verifyAccessToken(
        issued.json<{ access_token: string }>().access_token,
      ),
    ).toBeNull();
  });

  it("rotates refresh tokens, revokes replayed grants, and supports explicit revocation", async () => {
    const attempt = await authorize(local);
    const original = (await exchange(local, attempt)).json<{
      access_token: string;
      refresh_token: string;
    }>();
    expect(original.refresh_token).toBeTruthy();
    const next = await refresh(local, attempt.clientId, original.refresh_token);
    expect(next.statusCode).toBe(200);
    const rotated = next.json<{
      access_token: string;
      refresh_token: string;
    }>();
    expect(rotated.refresh_token).not.toBe(original.refresh_token);
    expect(
      (await refresh(local, attempt.clientId, original.refresh_token))
        .statusCode,
    ).toBe(400);
    expect(
      await local.oauth.verifyAccessToken(rotated.access_token),
    ).toBeNull();
    expect(
      (await refresh(local, attempt.clientId, rotated.refresh_token))
        .statusCode,
    ).toBe(400);

    const fresh = await authorize(local);
    const current = (await exchange(local, fresh)).json<{
      access_token: string;
      refresh_token: string;
    }>();
    const revoked = await local.inject({
      method: "POST",
      url: "/mcp/oauth/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        client_id: fresh.clientId,
        token: current.refresh_token,
      }).toString(),
    });
    expect(revoked.statusCode).toBe(200);
    expect(
      await local.oauth.verifyAccessToken(current.access_token),
    ).toBeNull();
  });

  it("does not persist a reviewer grant when access is disabled before pending consent", async () => {
    const host = new URL(reviewer.oauth.issuer).host;
    const entry = await reviewer.inject({
      method: "GET",
      url: authorizationUrl(reviewer, reviewerConfig.oauthClientId!),
      headers: { host },
    });
    expect(entry.statusCode, entry.body).toBe(303);
    const interactionUrl = new URL(String(entry.headers.location), reviewer.oauth.issuer);

    // Simulate the credential being disabled while the browser is reviewing
    // consent. The provider's grant write is a second, server-side guard.
    reviewerConfig.enabled = false;
    reviewerConfig.revision = null;
    const denied = await reviewer.inject({
      method: "POST",
      url: `${interactionUrl.pathname}${interactionUrl.search}`,
      headers: { host },
    });
    expect(denied.statusCode).not.toBe(303);
    const [grantCount] = await db.select({ total: count() }).from(mcpOAuthRecords)
      .where(and(
        eq(mcpOAuthRecords.issuer, reviewer.oauth.issuer),
        eq(mcpOAuthRecords.model, "Grant"),
        eq(mcpOAuthRecords.userId, REVIEWER_FIXTURE_IDS.reviewer),
      ));
    expect(grantCount!.total).toBe(0);

    reviewerConfig.enabled = true;
    reviewerConfig.revision = "reviewer-revision-one";
  });

  it("binds reviewer codes, grants, access tokens, and refresh tokens to the live revision", async () => {
    const reviewerClientId = reviewerConfig.oauthClientId!;
    const pending = await authorizeClient(reviewer, reviewerClientId);

    // A code issued before a rotation cannot be exchanged afterward.
    reviewerConfig.revision = "reviewer-revision-two";
    const staleCode = await exchange(reviewer, pending);
    expect(staleCode.statusCode).toBe(400);
    expect(staleCode.json()).toMatchObject({ error: "invalid_grant" });

    const current = await authorizeClient(reviewer, reviewerClientId);
    const issued = await exchange(reviewer, current);
    expect(issued.statusCode, issued.body).toBe(200);
    const credentials = issued.json<{
      access_token: string;
      refresh_token: string;
    }>();
    expect(await reviewer.oauth.verifyAccessToken(credentials.access_token)).toMatchObject({
      userId: REVIEWER_FIXTURE_IDS.reviewer,
      clientId: reviewerClientId,
    });

    const boundRecords = await db.select({
      model: mcpOAuthRecords.model,
      revision: mcpOAuthRecords.reviewerRevision,
    }).from(mcpOAuthRecords).where(and(
      eq(mcpOAuthRecords.issuer, reviewer.oauth.issuer),
      eq(mcpOAuthRecords.userId, REVIEWER_FIXTURE_IDS.reviewer),
    ));
    expect(boundRecords.length).toBeGreaterThan(0);
    const tokenRecords = boundRecords.filter((record) =>
      record.model === "AccessToken" || record.model === "RefreshToken",
    );
    expect(tokenRecords.length).toBeGreaterThan(0);
    expect(tokenRecords.every((record) => record.revision === "reviewer-revision-two")).toBe(true);
    expect(boundRecords.some((record) =>
      record.model === "AuthorizationCode" && record.revision === "reviewer-revision-one",
    )).toBe(true);

    const rotated = await refresh(reviewer, reviewerClientId, credentials.refresh_token);
    expect(rotated.statusCode, rotated.body).toBe(200);
    const rotatedCredentials = rotated.json<{ access_token: string; refresh_token: string }>();
    const grantRow = (await db.select({ key: mcpOAuthRecords.key })
      .from(mcpOAuthRecords).where(and(
        eq(mcpOAuthRecords.issuer, reviewer.oauth.issuer),
        eq(mcpOAuthRecords.model, "Grant"),
        eq(mcpOAuthRecords.userId, REVIEWER_FIXTURE_IDS.reviewer),
        eq(mcpOAuthRecords.reviewerRevision, "reviewer-revision-two"),
      )).limit(1))[0];
    expect(grantRow).toBeTruthy();

    // loadExistingGrant resolves through the adapter; it must not revive a
    // grant from an earlier credential revision during a later consent.
    reviewerConfig.revision = "reviewer-revision-three";
    expect(await reviewer.oauth.provider.Grant.find(grantRow!.key)).toBeUndefined();
    expect(await reviewer.oauth.verifyAccessToken(rotatedCredentials.access_token)).toBeNull();
    const rotatedRefresh = await refresh(reviewer, reviewerClientId, rotatedCredentials.refresh_token);
    expect(rotatedRefresh.statusCode).toBe(400);
    expect(rotatedRefresh.json()).toMatchObject({ error: "invalid_grant" });

    reviewerConfig.enabled = false;
    reviewerConfig.revision = null;
    expect(await reviewer.oauth.verifyAccessToken(rotatedCredentials.access_token)).toBeNull();
    const disabledRefresh = await refresh(reviewer, reviewerClientId, credentials.refresh_token);
    expect(disabledRefresh.statusCode).toBe(400);
    expect(disabledRefresh.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("keeps ordinary OAuth grants usable when the reviewer credential rotates", async () => {
    reviewer.setInteractionAccountId(accountId);
    const attempt = await authorize(reviewer);
    const issued = await exchange(reviewer, attempt);
    expect(issued.statusCode, issued.body).toBe(200);
    const credentials = issued.json<{
      access_token: string;
      refresh_token: string;
    }>();

    reviewerConfig.revision = "reviewer-revision-after-rotation";
    expect(await reviewer.oauth.verifyAccessToken(credentials.access_token)).toMatchObject({
      userId: accountId,
      clientId: attempt.clientId,
    });
    expect((await refresh(reviewer, attempt.clientId, credentials.refresh_token)).statusCode).toBe(200);
  });

  it("isolates clients and credentials in both directions and rejects another audience", async () => {
    for (const [source, target] of [
      [local, alternate],
      [alternate, local],
    ] as const) {
      const attempt = await authorize(source);
      const wrongAudience = await exchange(source, attempt, {
        resource: target.oauth.resource,
      });
      expect(wrongAudience.statusCode).toBe(400);
      const otherAttempt = await authorize(source);
      const wrongIssuer = await exchange(target, otherAttempt);
      expect(wrongIssuer.statusCode).toBe(401);
      expect(wrongIssuer.json()).toMatchObject({ error: "invalid_client" });
      const targetClientId = (await register(target)).json<{
        client_id: string;
      }>().client_id;
      const wrongCode = await exchange(target, otherAttempt, {
        client_id: targetClientId,
      });
      expect(wrongCode.statusCode).toBe(400);
      expect(wrongCode.json()).toMatchObject({ error: "invalid_grant" });
      const issued = await exchange(source, otherAttempt);
      expect(issued.statusCode).toBe(200);
      const credentials = issued.json<{
        access_token: string;
        refresh_token: string;
      }>();
      expect(
        await target.oauth.verifyAccessToken(credentials.access_token),
      ).toBeNull();
      const wrongRefresh = await refresh(
        target,
        targetClientId,
        credentials.refresh_token,
      );
      expect(wrongRefresh.statusCode).toBe(400);
      expect(wrongRefresh.json()).toMatchObject({ error: "invalid_grant" });
    }
  });
});
