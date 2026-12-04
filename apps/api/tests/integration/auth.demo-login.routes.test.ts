import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "@/config/env.js";
import { authAttempts, trips, users } from "@/db/schema/index.js";
import { REVIEWER_DEMO_PHONE, REVIEWER_DEMO_USER_ID } from "@/services/phone-auth.js";
import { buildApp } from "../helpers.js";
import { REVIEWER_DEMO_TRIP_ID, seedReviewerDemo } from "../../scripts/seed-reviewer-demo.mts";
import { acquireReviewerDemoTestLock } from "../reviewer-demo-lock.js";

const password = randomBytes(32).toString("base64url");
const passwordHash = createHash("sha256").update(password).digest("hex");

describe("POST /api/auth/verify-code demo-password branch", () => {
  let app: FastifyInstance;
  let releaseLock: (() => Promise<void>) | undefined;
  const originalHash = env.MCP_DEMO_PASSWORD_HASH;

  beforeAll(async () => {
    releaseLock = await acquireReviewerDemoTestLock();
  });

  afterAll(async () => {
    await releaseLock?.();
  });

  beforeEach(async () => {
    env.MCP_DEMO_PASSWORD_HASH = passwordHash;
    app = await buildApp({ fastify: { logger: false } });
    await app.db
      .update(users)
      .set({
        phoneNumber: REVIEWER_DEMO_PHONE,
        displayName: "Journiful Demo",
        role: "user",
        status: "active",
        deletedAt: null,
      })
      .where(eq(users.id, REVIEWER_DEMO_USER_ID));
    await seedReviewerDemo(app.db);
  });

  afterEach(async () => {
    await app.db.delete(trips).where(eq(trips.id, REVIEWER_DEMO_TRIP_ID));
    await app.db
      .update(users)
      .set({
        phoneNumber: REVIEWER_DEMO_PHONE,
        displayName: "Journiful Demo",
        role: "user",
        status: "active",
        deletedAt: null,
      })
      .where(eq(users.id, REVIEWER_DEMO_USER_ID));
    await app.db.delete(authAttempts).where(eq(authAttempts.phoneNumber, REVIEWER_DEMO_PHONE));
    await app.db.execute(
      sql`DELETE FROM rate_limit_entries WHERE key = ${`verify:${REVIEWER_DEMO_PHONE}`}`,
    );
    env.MCP_DEMO_PASSWORD_HASH = originalHash;
    await app.close();
  });

  it("issues a normal app JWT for the fixed user without SMS-only sign-in effects", async () => {
    const sendCode = vi.spyOn(app.verificationService, "sendCode");
    const checkCode = vi.spyOn(app.verificationService, "checkCode");
    const recordSmsConsent = vi.spyOn(app.authService, "recordSmsConsent");
    const processInvitations = vi.spyOn(app.invitationService, "processPendingInvitations");
    app.config.ADMIN_PHONE_NUMBERS = [REVIEWER_DEMO_PHONE];

    const response = await app.inject({
      method: "POST",
      url: "/api/auth/verify-code",
      payload: {
        phoneNumber: REVIEWER_DEMO_PHONE,
        code: password,
        smsConsent: false,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      user: {
        id: REVIEWER_DEMO_USER_ID,
        phoneNumber: REVIEWER_DEMO_PHONE,
        smsConsentAt: null,
      },
      requiresProfile: false,
    });
    expect(response.json().token).toEqual(expect.any(String));
    expect(response.cookies.some(({ name }) => name === "auth_token")).toBe(true);
    expect(sendCode).not.toHaveBeenCalled();
    expect(checkCode).not.toHaveBeenCalled();
    expect(recordSmsConsent).not.toHaveBeenCalled();
    expect(processInvitations).not.toHaveBeenCalled();

    const [user] = await app.db.select().from(users).where(eq(users.id, REVIEWER_DEMO_USER_ID));
    expect(user).toMatchObject({ role: "user", smsConsentAt: null, deletedAt: null });
  });

  it("fails closed when the password hash is missing or malformed", async () => {
    for (const invalidHash of [undefined, "not-a-hash"]) {
      app.config.MCP_DEMO_PASSWORD_HASH = invalidHash;
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/verify-code",
        payload: { phoneNumber: REVIEWER_DEMO_PHONE, code: password, smsConsent: false },
      });
      expect(response.statusCode).toBe(403);
      expect(response.cookies).toHaveLength(0);
    }

    const [user] = await app.db.select().from(users).where(eq(users.id, REVIEWER_DEMO_USER_ID));
    expect(user?.id).toBe(REVIEWER_DEMO_USER_ID);
  });

  it("rejects wrong passwords and never creates an account for another number", async () => {
    const wrong = await app.inject({
      method: "POST",
      url: "/api/auth/verify-code",
      payload: { phoneNumber: REVIEWER_DEMO_PHONE, code: randomBytes(32).toString("base64url"), smsConsent: false },
    });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.cookies).toHaveLength(0);

    const otherPhone = "+15550000998";
    const other = await app.inject({
      method: "POST",
      url: "/api/auth/verify-code",
      payload: { phoneNumber: otherPhone, code: password, smsConsent: false },
    });
    expect(other.statusCode).not.toBe(200);
    const [otherUser] = await app.db.select().from(users).where(eq(users.phoneNumber, otherPhone));
    expect(otherUser).toBeUndefined();
  });

  it("continues to reject six-digit OTP sign-in for the reserved phone", async () => {
    const checkCode = vi.spyOn(app.verificationService, "checkCode");
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/verify-code",
      payload: { phoneNumber: REVIEWER_DEMO_PHONE, code: "123456", smsConsent: true },
    });

    expect(response.statusCode).toBe(403);
    expect(response.cookies).toHaveLength(0);
    expect(checkCode).not.toHaveBeenCalled();
  });
});
