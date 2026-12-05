import { describe, it, expect, afterAll, afterEach, beforeAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../helpers.js";
import { generateUniquePhone } from "../test-utils.js";
import { db } from "@/config/database.js";
import { sql } from "drizzle-orm";
import { REVIEWER_DEMO_PHONE } from "@/services/phone-auth.js";
import { acquireReviewerDemoTestLock } from "../reviewer-demo-lock.js";

describe("POST /api/auth/request-code", () => {
  let app: FastifyInstance;
  let releaseReviewerDemoTestLock: (() => Promise<void>) | undefined;
  const testPhones: string[] = [];

  beforeAll(async () => {
    releaseReviewerDemoTestLock = await acquireReviewerDemoTestLock();
  });

  afterAll(async () => {
    await releaseReviewerDemoTestLock?.();
  });

  function newPhone(): string {
    const phone = generateUniquePhone();
    testPhones.push(phone);
    return phone;
  }

  afterEach(async () => {
    // Clean up rate limit entries for test phones
    for (const phone of testPhones) {
      await db.execute(
        sql`DELETE FROM rate_limit_entries WHERE key = ${`sms:${phone}`}`,
      );
    }
    testPhones.length = 0;
    if (app) {
      await app.close();
    }
  });

  describe("Success Cases", () => {
    it("should return 200 and send verification code for valid phone number", async () => {
      app = await buildApp();
      const sendCode = vi.spyOn(app.verificationService, "sendCode");

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {
          phoneNumber: newPhone(),
          smsConsent: true,
        },
      });

      expect(response.statusCode).toBe(200);

      const body = JSON.parse(response.body);
      expect(body).toEqual({
        success: true,
        message: "Verification code sent",
      });
      expect(sendCode).toHaveBeenCalledTimes(1);
    });

    it("returns sms_consent for an opted-in client without sending SMS when consent is false", async () => {
      app = await buildApp();
      const sendCode = vi.spyOn(app.verificationService, "sendCode");

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {
          phoneNumber: newPhone(),
          smsConsent: false,
          includeNextStep: true,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, nextStep: "sms_consent" });
      expect(sendCode).not.toHaveBeenCalled();
    });

    it("returns sms_code and dispatches once for an opted-in client with consent", async () => {
      app = await buildApp();
      const sendCode = vi.spyOn(app.verificationService, "sendCode");

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {
          phoneNumber: newPhone(),
          smsConsent: true,
          includeNextStep: true,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, nextStep: "sms_code" });
      expect(sendCode).toHaveBeenCalledTimes(1);
    });

    it("routes an opted-in reserved demo number to password without sending SMS", async () => {
      app = await buildApp();
      app.config.MCP_DEMO_PASSWORD_HASH = "a".repeat(64);
      testPhones.push(REVIEWER_DEMO_PHONE);
      const sendCode = vi.spyOn(app.verificationService, "sendCode");

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {
          phoneNumber: REVIEWER_DEMO_PHONE,
          smsConsent: false,
          includeNextStep: true,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, nextStep: "demo_password" });
      expect(sendCode).not.toHaveBeenCalled();
    });

    it("should accept phone numbers in various valid formats", async () => {
      app = await buildApp();

      const validPhoneNumbers = [newPhone(), newPhone(), newPhone()];

      for (const phoneNumber of validPhoneNumbers) {
        const response = await app.inject({
          method: "POST",
          url: "/api/auth/request-code",
          payload: {
            phoneNumber,
            smsConsent: true,
          },
        });

        expect(response.statusCode).toBe(200);

        const body = JSON.parse(response.body);
        expect(body.success).toBe(true);
      }
    });

    it("should handle resend for same phone number", async () => {
      app = await buildApp();

      const phoneNumber = newPhone();

      const response1 = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: { phoneNumber, smsConsent: true },
      });

      expect(response1.statusCode).toBe(200);

      const response2 = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: { phoneNumber, smsConsent: true },
      });

      expect(response2.statusCode).toBe(200);
    });
  });

  it("fails closed for disabled or malformed demo configuration and legacy reserved requests", async () => {
    app = await buildApp();
    testPhones.push(REVIEWER_DEMO_PHONE);
    const sendCode = vi.spyOn(app.verificationService, "sendCode");

    for (const configuredHash of [undefined, "not-a-sha256-hash"]) {
      app.config.MCP_DEMO_PASSWORD_HASH = configuredHash;
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {
          phoneNumber: REVIEWER_DEMO_PHONE,
          smsConsent: false,
          includeNextStep: true,
        },
      });
      expect(response.statusCode).toBe(403);
    }

    app.config.MCP_DEMO_PASSWORD_HASH = "a".repeat(64);
    const legacyResponse = await app.inject({
      method: "POST",
      url: "/api/auth/request-code",
      payload: { phoneNumber: REVIEWER_DEMO_PHONE, smsConsent: true },
    });

    expect(legacyResponse.statusCode).toBe(403);
    expect(sendCode).not.toHaveBeenCalled();
  });

  describe("Validation Errors", () => {
    it("should return 400 when phoneNumber is missing", async () => {
      app = await buildApp();

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {},
      });

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body).toMatchObject({
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid request data",
          details: expect.any(Array),
        },
      });
    });

    it("should return 400 when phoneNumber is too short", async () => {
      app = await buildApp();

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {
          phoneNumber: "+123",
          smsConsent: true,
        },
      });

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe("VALIDATION_ERROR");
    });

    it("should return 400 when phoneNumber is too long", async () => {
      app = await buildApp();

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {
          phoneNumber: "+123456789012345678901",
          smsConsent: true,
        },
      });

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe("VALIDATION_ERROR");
    });

    it("should return 400 when phoneNumber has invalid format", async () => {
      app = await buildApp();

      const invalidPhoneNumbers = [
        "not-a-phone-number",
        "abcdefghijkl",
        "+1234567890123",
        "+99999999999999",
      ];

      for (const phoneNumber of invalidPhoneNumbers) {
        const response = await app.inject({
          method: "POST",
          url: "/api/auth/request-code",
          payload: {
            phoneNumber,
            smsConsent: true,
          },
        });

        expect(response.statusCode).toBe(400);

        const body = JSON.parse(response.body);
        expect(body).toMatchObject({
          success: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid phone number format",
          },
        });
      }
    });

    it("should return 400 with proper error structure for validation errors", async () => {
      app = await buildApp();

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: {
          phoneNumber: "invalid",
          smsConsent: true,
        },
      });

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);

      expect(body).toHaveProperty("success", false);
      expect(body).toHaveProperty("error");
      expect(body.error).toHaveProperty("code", "VALIDATION_ERROR");
      expect(body.error).toHaveProperty("message");

      expect(Object.keys(body)).toEqual(["success", "error", "requestId"]);
    });
  });

  describe("Rate Limiting", () => {
    it("should allow 5 requests per phone number within time window", async () => {
      app = await buildApp();

      const phoneNumber = newPhone();

      for (let i = 0; i < 5; i++) {
        const response = await app.inject({
          method: "POST",
          url: "/api/auth/request-code",
          payload: { phoneNumber, smsConsent: true },
        });

        expect(response.statusCode).toBe(200);
        expect(JSON.parse(response.body).success).toBe(true);
      }
    });

    it("should reject 6th request with 429 RATE_LIMIT_EXCEEDED", async () => {
      app = await buildApp();

      const phoneNumber = newPhone();

      for (let i = 0; i < 5; i++) {
        await app.inject({
          method: "POST",
          url: "/api/auth/request-code",
          payload: { phoneNumber, smsConsent: true },
        });
      }

      const response = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: { phoneNumber, smsConsent: true },
      });

      expect(response.statusCode).toBe(429);

      const body = JSON.parse(response.body);
      expect(body).toMatchObject({
        success: false,
        error: {
          code: "RATE_LIMIT_EXCEEDED",
          message:
            "Too many verification code requests. Please try again later.",
        },
      });
    });

    it("should track rate limits independently per phone number", async () => {
      app = await buildApp();

      const phoneNumber1 = newPhone();
      const phoneNumber2 = newPhone();

      for (let i = 0; i < 5; i++) {
        await app.inject({
          method: "POST",
          url: "/api/auth/request-code",
          payload: { phoneNumber: phoneNumber1, smsConsent: true },
        });
      }

      const response1 = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: { phoneNumber: phoneNumber1, smsConsent: true },
      });

      expect(response1.statusCode).toBe(429);

      const response2 = await app.inject({
        method: "POST",
        url: "/api/auth/request-code",
        payload: { phoneNumber: phoneNumber2, smsConsent: true },
      });

      expect(response2.statusCode).toBe(200);
      expect(JSON.parse(response2.body).success).toBe(true);
    });
  });
});
