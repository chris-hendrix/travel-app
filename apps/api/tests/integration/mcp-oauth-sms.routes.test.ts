import { createHash, randomBytes, randomInt, scryptSync } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "@/app.js";
import { env } from "@/config/env.js";
import {
  invitations,
  mcpOAuthRecords,
  members,
  rateLimitEntries,
  trips,
  users,
} from "@/db/schema/index.js";
import { registerMcpOAuth } from "@/mcp/oauth.js";
import { REVIEWER_FIXTURE_IDS } from "@/mcp/reviewer-fixtures.js";
import {
  createReviewerSession,
  reviewerSessionCookie,
  verifyReviewerSession,
} from "@/mcp/reviewer-auth.js";
import { UserService } from "@/services/user.service.js";
import {
  consumeMcpSmsBudget,
  registerMcpOAuthInteraction,
} from "@/mcp/oauth-interaction.js";
import { consumeMcpReviewerAuthBudget } from "@/mcp/reviewer-auth.js";
import { generateUniquePhone } from "../test-utils.js";

const issuer = "https://api.mcp.test";
const redirectUri = "http://127.0.0.1:41234/callback";
const smsCode = "246810";
const reviewerPassword = "Reviewer-demo-password-please-paste-2026!";
const reviewerSalt = randomBytes(16);
const reviewerPasswordHash = `scrypt$32768$8$3$${reviewerSalt.toString("hex")}$${scryptSync(
  reviewerPassword,
  reviewerSalt,
  32,
  { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
).toString("hex")}`;

describe("Journiful MCP SMS account linking", () => {
  let app: FastifyInstance;
  let phoneNumber: string;
  let clientId: string;
  let checkCode: ReturnType<
    typeof vi.spyOn<FastifyInstance["verificationService"], "checkCode">
  >;
  const headers = {
    host: "api.mcp.test",
    "x-forwarded-proto": "https",
    "x-forwarded-for": "",
  };
  const cookies = new Map<string, string>();

  async function request(
    method: "GET" | "POST",
    url: string,
    form?: Record<string, string>,
    origin = issuer,
  ) {
    const urlPath = new URL(url, issuer);
    expect(urlPath.origin).toBe(issuer);
    const response = await app.inject({
      method,
      url: urlPath.pathname + urlPath.search,
      headers: {
        ...headers,
        cookie: [...cookies.values()].join("; "),
        ...(form && {
          "content-type": "application/x-www-form-urlencoded",
          origin,
        }),
      },
      ...(form && { payload: new URLSearchParams(form).toString() }),
    });
    for (const cookie of response.cookies) {
      cookies.set(cookie.name, `${cookie.name}=${cookie.value}`);
    }
    return response;
  }

  async function start(scope = "journiful:read journiful:write") {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${issuer}/mcp`,
      scope,
      state: "agent-callback-state",
    });
    const entry = await request("GET", `/mcp/oauth/authorize?${query}`);
    expect(entry.statusCode).toBe(303);
    const interaction = String(entry.headers.location);
    const page = await request("GET", interaction);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Send code");
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)?.[1];
    expect(csrf).toBeTruthy();
    return { interaction, csrf: csrf!, verifier };
  }

  async function setupInvitation() {
    const organizer = await app.authService.getOrCreateUser(
      generateUniquePhone(),
    );
    const [trip] = await app.db
      .insert(trips)
      .values({
        createdBy: organizer.id,
        name: "SMS signup trip",
        destination: "Lisbon",
        preferredTimezone: "Europe/Lisbon",
      })
      .returning({ id: trips.id });
    await app.db.insert(invitations).values({
      tripId: trip!.id,
      inviterId: organizer.id,
      inviteePhone: phoneNumber,
    });
    return trip!.id;
  }

  async function complete(
    interaction: string,
    csrf: string,
    action: "approve" | "decline",
  ) {
    const decision = await request("POST", `${interaction}/${action}`, {
      csrf,
    });
    expect(decision.statusCode).toBe(303);
    const resume = await request("GET", String(decision.headers.location));
    expect(resume.statusCode).toBe(303);
    const redirect = new URL(String(resume.headers.location));
    expect(redirect.origin + redirect.pathname).toBe(redirectUri);
    expect(redirect.searchParams.get("state")).toBe("agent-callback-state");
    return redirect;
  }

  beforeEach(async () => {
    cookies.clear();
    phoneNumber = generateUniquePhone();
    headers["x-forwarded-for"] = `192.0.2.${randomInt(1, 255)}`;
    env.TRUST_PROXY = true;
    app = await buildApp({
      fastify: { logger: false },
      disableUnderPressure: true,
    });
    const oauth = await registerMcpOAuth(app, {
      issuer,
      production: true,
      cookieKeys: [randomBytes(48).toString("base64url")],
    });
    await registerMcpOAuthInteraction(app, oauth);
    vi.spyOn(app.verificationService, "sendCode").mockResolvedValue();
    checkCode = vi
      .spyOn(app.verificationService, "checkCode")
      .mockImplementation(async (_phone, code) => code === smsCode);
    const client = await app.inject({
      method: "POST",
      url: "/mcp/oauth/register",
      headers,
      payload: {
        client_name: "Test <Codex>",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
        response_types: ["code"],
      },
    });
    expect(client.statusCode).toBe(201);
    clientId = client.json().client_id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.db.delete(users).where(eq(users.id, REVIEWER_FIXTURE_IDS.reviewer));
    await app.close();
  });

  it("links an existing account without enrollment only after an explicit decision", async () => {
    const user = await app.authService.getOrCreateUser(phoneNumber);
    await app.authService.updateProfile(user.id, {
      displayName: "Existing Traveler",
    });
    const { interaction, csrf, verifier } = await start();
    expect(
      (
        await request("POST", `${interaction}/sms`, {
          csrf,
          phoneNumber,
          smsConsent: "on",
        })
      ).statusCode,
    ).toBe(303);
    const attempted = await request("POST", `${interaction}/approve`, { csrf });
    expect(attempted.statusCode).toBe(400);
    expect(
      (
        await request("POST", `${interaction}/verify`, {
          csrf,
          code: smsCode,
        })
      ).statusCode,
    ).toBe(303);
    const page = await request("GET", interaction);
    expect(page.body).toContain("Existing Traveler");
    expect(page.body).toContain("Test &lt;Codex&gt;");
    expect(page.body).not.toContain("<Codex>");
    expect(page.body).toContain(
      "Client callback origin: <code>http://127.0.0.1:41234</code>",
    );
    expect(page.body).toContain(
      "With write access, it can also add, change, or remove trip records",
    );
    expect(page.body).toContain(
      "Details the client receives may be handled under that client’s own privacy policy",
    );
    expect(page.body).toContain(
      "You can disconnect Journiful from the client in your Profile",
    );
    expect(page.body).toContain("Declining creates no connection or access grant.");
    expect(page.headers["cache-control"]).toBe("no-store");
    const redirect = await complete(interaction, csrf, "approve");
    const grant = await request("POST", "/mcp/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      code: redirect.searchParams.get("code")!,
      resource: `${issuer}/mcp`,
    });
    expect(grant.statusCode).toBe(200);
    expect(grant.json().access_token).toBeTypeOf("string");
    expect(cookies.has("auth_token")).toBe(false);
  });

  it("blocks verification dispatch after the shared source-network budget is exhausted", async () => {
    const { interaction, csrf } = await start();
    for (let i = 0; i < 20; i++) {
      expect(
        await consumeMcpSmsBudget(app.db, headers["x-forwarded-for"]),
      ).toMatchObject({ allowed: true });
    }
    const [serviceBefore] = await app.db
      .select({ count: rateLimitEntries.count })
      .from(rateLimitEntries)
      .where(eq(rateLimitEntries.key, "mcp-sms:service:global"));
    const response = await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber,
      smsConsent: "on",
    });
    expect(response.statusCode).toBe(429);
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    expect(app.verificationService.sendCode).not.toHaveBeenCalled();
    const [serviceAfter] = await app.db
      .select({ count: rateLimitEntries.count })
      .from(rateLimitEntries)
      .where(eq(rateLimitEntries.key, "mcp-sms:service:global"));
    expect(serviceAfter?.count).toBe(serviceBefore?.count);
  });

  it("blocks verification dispatch when the service-wide SMS budget is exhausted", async () => {
    const { interaction, csrf } = await start();
    await app.db
      .insert(rateLimitEntries)
      .values({
        key: "mcp-sms:service:global",
        count: 300,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      })
      .onConflictDoUpdate({
        target: rateLimitEntries.key,
        set: { count: 300, expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
      });
    try {
      const response = await request("POST", `${interaction}/sms`, {
        csrf,
        phoneNumber,
        smsConsent: "on",
      });
      expect(response.statusCode).toBe(429);
      expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
      expect(app.verificationService.sendCode).not.toHaveBeenCalled();
    } finally {
      await app.db
        .delete(rateLimitEntries)
        .where(eq(rateLimitEntries.key, "mcp-sms:service:global"));
    }
  });

  it("resumes browser signup, processes a pending invitation, and supports declining OAuth consent", async () => {
    const tripId = await setupInvitation();
    const { interaction, csrf } = await start("journiful:read");
    await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber,
      smsConsent: "on",
    });
    expect((await request("GET", interaction)).body).toContain(
      "Verification code",
    );
    const invalid = await request("POST", `${interaction}/verify`, {
      csrf,
      code: "000000",
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toContain("Invalid or expired verification code");
    expect(
      (
        await request("POST", `${interaction}/verify`, {
          csrf,
          code: smsCode,
        })
      ).statusCode,
    ).toBe(303);
    expect((await request("GET", interaction)).body).toContain("Display name");
    const switchedOrigin = await request(
      "POST",
      `${interaction}/profile`,
      {
        csrf,
        displayName: "New Traveler",
      },
      "https://different.test",
    );
    expect(switchedOrigin.statusCode).toBe(403);
    expect(
      (
        await request("POST", `${interaction}/profile`, {
          csrf,
          displayName: "New Traveler",
        })
      ).statusCode,
    ).toBe(303);
    expect((await request("GET", interaction)).body).toContain("New Traveler");
    const consentPage = await request("GET", interaction);
    expect(consentPage.body).toContain("This request is read-only; it cannot change trip records.");
    expect(consentPage.body).not.toContain("With write access");
    expect(consentPage.body).toContain(
      "Client callback origin: <code>http://127.0.0.1:41234</code>",
    );
    const redirect = await complete(interaction, csrf, "decline");
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
    const [user] = await app.db
      .select()
      .from(users)
      .where(eq(users.phoneNumber, phoneNumber));
    expect(user).toBeTruthy();
    const grants = await app.db
      .select()
      .from(mcpOAuthRecords)
      .where(eq(mcpOAuthRecords.userId, user!.id));
    expect(grants).toHaveLength(0);
    expect(user?.displayName).toBe("New Traveler");
    expect(user?.smsConsentAt).toBeInstanceOf(Date);
    const [member] = await app.db
      .select()
      .from(members)
      .where(eq(members.tripId, tripId));
    expect(member?.userId).toBe(user?.id);
    expect(member?.status).toBe("going");
  });

  it("allows a recycled phone to sign up as a new account", async () => {
    const previous = await app.authService.getOrCreateUser(phoneNumber);
    await app.authService.updateProfile(previous.id, {
      displayName: "Previous Owner",
    });
    await new UserService(app.db).deleteAccount(previous.id);
    const tripId = await setupInvitation();
    const { interaction, csrf } = await start();
    await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber,
      smsConsent: "on",
    });
    const denied = await request("POST", `${interaction}/verify`, {
      csrf,
      code: smsCode,
    });
    expect(checkCode).toHaveBeenCalledWith(phoneNumber, smsCode);
    expect(denied.statusCode).toBe(303);
    expect((await request("GET", interaction)).body).toContain("Display name");
    expect(
      (
        await request("POST", `${interaction}/profile`, {
          csrf,
          displayName: "New Owner",
        })
      ).statusCode,
    ).toBe(303);
    expect((await request("GET", interaction)).body).toContain("New Owner");
    const [invitation] = await app.db
      .select()
      .from(invitations)
      .where(eq(invitations.tripId, tripId));
    expect(invitation?.status).toBe("accepted");
    const [newOwner] = await app.db
      .select()
      .from(users)
      .where(eq(users.phoneNumber, phoneNumber));
    expect(newOwner?.id).not.toBe(previous.id);
    expect(newOwner?.displayName).toBe("New Owner");
  });

  it("denies an App Review number before SMS", async () => {
    const reviewPhones = app.config.REVIEW_PHONES;
    app.config.REVIEW_PHONES = [...reviewPhones, phoneNumber];
    try {
      const { interaction, csrf } = await start();
      const denied = await request("POST", `${interaction}/sms`, {
        csrf,
        phoneNumber,
        smsConsent: "on",
      });
      expect(denied.statusCode).toBe(403);
      expect(app.verificationService.sendCode).not.toHaveBeenCalled();
      expect(
        (
          await request("POST", `${interaction}/verify`, {
            csrf,
            code: "123456",
          })
        ).statusCode,
      ).toBe(400);
      expect(checkCode).not.toHaveBeenCalled();
    } finally {
      app.config.REVIEW_PHONES = reviewPhones;
    }
  });

  it("still requires explicit SMS consent for ordinary MCP sign-in", async () => {
    const { interaction, csrf } = await start();
    const response = await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber,
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain("select SMS consent");
    expect(app.verificationService.sendCode).not.toHaveBeenCalled();
  });

  it("uses the password field for the registered reviewer alias without SMS or an app JWT", async () => {
    app.mcpReviewerConfig = {
      enabled: true,
      disabledReason: null,
      passwordHash: reviewerPasswordHash,
      databaseUrl: "postgresql://reviewer:secret@localhost/reviewer",
      migrationUrl: null,
      oauthClientId: clientId,
      oauthRedirectUri: redirectUri,
      revision: createHash("sha256").update(reviewerPasswordHash).digest("hex"),
    };
    await app.db.insert(users).values({
      id: REVIEWER_FIXTURE_IDS.reviewer,
      phoneNumber: "demo:reviewer-account",
      displayName: "Journiful Reviewer",
    }).onConflictDoNothing();
    const { interaction, csrf } = await start();
    expect(
      (await request("POST", `${interaction}/sms`, {
        csrf,
        phoneNumber: "+1 (202) 555-0147",
      })).statusCode,
    ).toBe(303);
    const passwordPage = await request("GET", interaction);
    expect(passwordPage.body).toContain("Demo password");
    expect(passwordPage.body).toContain('type="password"');
    expect(passwordPage.body).toContain('maxlength="256"');
    expect(passwordPage.body).not.toContain('pattern="[0-9]{6}"');
    expect(app.verificationService.sendCode).not.toHaveBeenCalled();
    const forged = await request("POST", `${interaction}/verify`, {
      code: reviewerPassword,
    });
    expect(forged.statusCode).toBe(403);
    expect(cookies.has("mcp_reviewer_session")).toBe(false);
    expect(
      (await request("POST", `${interaction}/verify`, { csrf, code: "123456" })).statusCode,
    ).toBe(400);
    expect(
      (await request("POST", `${interaction}/verify`, {
        csrf,
        code: "wrong-reviewer-password-that-is-long-enough",
      })).statusCode,
    ).toBe(400);

    const verified = await request("POST", `${interaction}/verify`, {
      csrf,
      code: reviewerPassword,
    });
    expect(verified.statusCode).toBe(303);
    expect(cookies.has("auth_token")).toBe(false);
    const reviewerCookie = verified.cookies.find(
      (cookie) => cookie.name === "mcp_reviewer_session",
    );
    expect(reviewerCookie).toMatchObject({
      path: "/api/mcp/reviewer",
      httpOnly: true,
      sameSite: "Lax",
      secure: true,
    });
    expect(
      verifyReviewerSession(
        reviewerCookie?.value,
        REVIEWER_FIXTURE_IDS.reviewer,
        app.mcpReviewerConfig.revision!,
        app.config.JWT_SECRET,
      ),
    ).toBe(true);
    expect(
      verifyReviewerSession(
        reviewerCookie?.value,
        REVIEWER_FIXTURE_IDS.reviewer,
        "rotated-verifier-revision",
        app.config.JWT_SECRET,
      ),
    ).toBe(false);
    const now = Date.now();
    expect(
      verifyReviewerSession(
        createReviewerSession(
          REVIEWER_FIXTURE_IDS.reviewer,
          app.mcpReviewerConfig.revision!,
          app.config.JWT_SECRET,
          now,
        ),
        REVIEWER_FIXTURE_IDS.reviewer,
        app.mcpReviewerConfig.revision!,
        app.config.JWT_SECRET,
        now + (reviewerSessionCookie.maxAge + 1) * 1000,
      ),
    ).toBe(false);
    const consent = await request("GET", interaction);
    expect(consent.body).toContain("Allow Journiful access?");
    expect(consent.body).toContain("Journiful Reviewer");
    expect(app.verificationService.sendCode).not.toHaveBeenCalled();
  });

  it("shares a source-network attempt budget across reviewer sign-in entry points", async () => {
    app.mcpReviewerConfig = {
      enabled: true,
      disabledReason: null,
      passwordHash: reviewerPasswordHash,
      databaseUrl: "postgresql://reviewer:secret@localhost/reviewer",
      migrationUrl: null,
      oauthClientId: clientId,
      oauthRedirectUri: redirectUri,
      revision: createHash("sha256").update(reviewerPasswordHash).digest("hex"),
    };
    const { interaction, csrf } = await start();
    expect((await request("POST", `${interaction}/sms`, { csrf, phoneNumber: "+12025550147" })).statusCode).toBe(303);
    for (let index = 0; index < 20; index++) {
      expect(await consumeMcpReviewerAuthBudget(app.db, headers["x-forwarded-for"])).toMatchObject({ allowed: true });
    }
    const blocked = await request("POST", `${interaction}/verify`, {
      csrf,
      code: reviewerPassword,
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(cookies.has("mcp_reviewer_session")).toBe(false);
  });

  it("clears the reviewer alias and revision when the user resets sign-in", async () => {
    app.mcpReviewerConfig = {
      enabled: true,
      disabledReason: null,
      passwordHash: reviewerPasswordHash,
      databaseUrl: "postgresql://reviewer:secret@localhost/reviewer",
      migrationUrl: null,
      oauthClientId: clientId,
      oauthRedirectUri: redirectUri,
      revision: createHash("sha256").update(reviewerPasswordHash).digest("hex"),
    };
    const { interaction, csrf } = await start();
    expect((await request("POST", `${interaction}/sms`, { csrf, phoneNumber: "+12025550147" })).statusCode).toBe(303);
    expect((await request("GET", interaction)).body).toContain("Demo password");
    expect((await request("POST", `${interaction}/reset`, { csrf })).statusCode).toBe(303);
    const restarted = await request("GET", interaction);
    expect(restarted.body).toContain("Phone number");
    expect(restarted.body).not.toContain("Demo password");
  });

  it("does not accept the reviewer alias from an unregistered OAuth client", async () => {
    const { interaction, csrf } = await start();
    app.mcpReviewerConfig = {
      enabled: true,
      disabledReason: null,
      passwordHash: reviewerPasswordHash,
      databaseUrl: "postgresql://reviewer:secret@localhost/reviewer",
      migrationUrl: null,
      oauthClientId: "different-registered-client",
      oauthRedirectUri: redirectUri,
      revision: createHash("sha256").update(reviewerPasswordHash).digest("hex"),
    };
    const denied = await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber: "+12025550147",
    });
    expect(denied.statusCode).toBe(403);
    expect(app.verificationService.sendCode).not.toHaveBeenCalled();
    expect(denied.body).toContain("can&#39;t connect right now");
  });

  it("does not accept the reviewer alias when the registered client callback differs", async () => {
    app.mcpReviewerConfig = {
      enabled: true,
      disabledReason: null,
      passwordHash: reviewerPasswordHash,
      databaseUrl: "postgresql://reviewer:secret@localhost/reviewer",
      migrationUrl: null,
      oauthClientId: clientId,
      oauthRedirectUri: "http://127.0.0.1:41235/callback",
      revision: createHash("sha256").update(reviewerPasswordHash).digest("hex"),
    };
    const { interaction, csrf } = await start();
    const denied = await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber: "+12025550147",
    });
    expect(denied.statusCode).toBe(403);
    expect(app.verificationService.sendCode).not.toHaveBeenCalled();
  });

  it("shares the REST SMS budget for the normalized phone", async () => {
    const { interaction, csrf } = await start();
    const formattedPhone = `${phoneNumber.slice(0, 5)}-${phoneNumber.slice(5)}`;
    for (let index = 0; index < 4; index++) {
      const sent = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: { phoneNumber: formattedPhone, smsConsent: true },
      });
      expect(sent.statusCode).toBe(200);
    }
    expect(
      (
        await request("POST", `${interaction}/sms`, {
          csrf,
          phoneNumber,
          smsConsent: "on",
        })
      ).statusCode,
    ).toBe(303);
    const limit = await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber,
      smsConsent: "on",
    });
    expect(limit.statusCode).toBe(429);
  });

  it("shares normalized send quotas across REST and MCP without charging verification", async () => {
    const nationalPhone = `(${phoneNumber.slice(2, 5)}) ${phoneNumber.slice(5, 8)}-${phoneNumber.slice(8)}`;
    const { interaction, csrf } = await start();

    for (let index = 0; index < 3; index++) {
      const sent = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: { phoneNumber, smsConsent: true },
      });
      expect(sent.statusCode).toBe(200);
    }

    const firstMcpSend = await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber: nationalPhone,
      smsConsent: "on",
    });
    expect(firstMcpSend.statusCode).toBe(303);

    const invalidVerification = await request(
      "POST",
      `${interaction}/verify`,
      { csrf, code: "000000" },
    );
    expect(invalidVerification.statusCode).toBe(400);
    expect(checkCode).toHaveBeenCalledWith(phoneNumber, "000000");

    const fifthSend = await app.inject({
      method: "POST",
      url: "/api/auth/request-code",
      payload: { phoneNumber, smsConsent: true },
    });
    expect(fifthSend.statusCode).toBe(200);

    const mcpResend = await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber,
      smsConsent: "on",
    });
    expect(mcpResend.statusCode).toBe(429);
    expect(app.verificationService.sendCode).toHaveBeenCalledTimes(5);
  });

  it("shares the REST account lockout for the normalized phone", async () => {
    const { interaction, csrf } = await start();
    const formattedPhone = `${phoneNumber.slice(0, 5)}-${phoneNumber.slice(5)}`;
    await request("POST", `${interaction}/sms`, {
      csrf,
      phoneNumber,
      smsConsent: "on",
    });
    for (let index = 0; index < 4; index++) {
      const invalid = await app.inject({
        method: "POST",
        url: "/api/auth/verify-code",
        payload: {
          phoneNumber: formattedPhone,
          code: "000000",
          smsConsent: true,
        },
      });
      expect(invalid.statusCode).toBe(400);
    }
    const locked = await request("POST", `${interaction}/verify`, {
      csrf,
      code: "000000",
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.headers["retry-after"]).toBe("900");
  });
});
