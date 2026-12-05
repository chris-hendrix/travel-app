import type { FastifyInstance } from "fastify";
import { authController } from "@/controllers/auth.controller.js";
import {
  smsRateLimitConfig,
  verifyCodeRateLimitConfig,
} from "@/middleware/rate-limit.middleware.js";
import { authenticate } from "@/middleware/auth.middleware.js";
import { checkBanned } from "@/middleware/account-state.middleware.js";
import {
  requestCodeSchema,
  verifyCodeSchema,
  completeProfileSchema,
  requestCodeResponseSchema,
  requestCodeErrorResponseSchema,
  verifyCodeResponseSchema,
  completeProfileResponseSchema,
  getMeResponseSchema,
  logoutResponseSchema,
} from "@journiful/shared/schemas";
import type {
  RequestCodeInput,
  VerifyCodeInput,
  CompleteProfileInput,
} from "@journiful/shared/schemas";

/**
 * Authentication Routes
 * Registers all authentication-related endpoints
 *
 * @param fastify - Fastify instance
 */
export async function authRoutes(fastify: FastifyInstance) {
  // Prevent caching of auth responses (tokens, user data)
  fastify.addHook("onSend", async (_request, reply) => {
    reply.header("Cache-Control", "no-store, no-cache, must-revalidate");
    reply.header("Pragma", "no-cache");
  });

  /**
   * POST /request-code
   * Request a verification code via SMS
   * Rate limited to 5 requests per phone number per hour
   */
  fastify.post<{ Body: RequestCodeInput }>(
    "/request-code",
    {
      schema: {
        body: requestCodeSchema,
        response: {
          200: requestCodeResponseSchema,
          400: requestCodeErrorResponseSchema,
        },
      },
      config: { rateLimit: smsRateLimitConfig },
    },
    authController.requestCode,
  );

  /**
   * POST /verify-code
   * Verify a code and authenticate user
   * Rate limited to 10 attempts per phone number per 15 minutes
   */
  fastify.post<{ Body: VerifyCodeInput }>(
    "/verify-code",
    {
      schema: {
        body: verifyCodeSchema,
        response: { 200: verifyCodeResponseSchema },
      },
      config: { rateLimit: verifyCodeRateLimitConfig },
    },
    authController.verifyCode,
  );

  /**
   * POST /complete-profile
   * Complete user profile with display name and timezone
   * Requires authentication via JWT token
   *
   * Carries `checkBanned`, unlike the two routes below. Its handler runs an
   * unconditional `UPDATE users WHERE id = $1` and hands back a fresh 7-day
   * token, so a token left over on a second device could write a displayName
   * back onto a tombstoned row — against the privacy copy that promises the
   * name is removed — and walk away with a new credential.
   *
   * `GET /me` and `POST /logout` deliberately stay on `authenticate` alone:
   * `/me` is already closed by `getUserById`'s `deletedAt` filter, and logout
   * has to stay reachable so a device that has just lost its account can
   * still clear its cookie.
   */
  fastify.post<{ Body: CompleteProfileInput }>(
    "/complete-profile",
    {
      schema: {
        body: completeProfileSchema,
        response: { 200: completeProfileResponseSchema },
      },
      preHandler: [authenticate, checkBanned],
    },
    authController.completeProfile,
  );

  /**
   * GET /me
   * Get current authenticated user's profile information
   * Requires authentication via JWT token
   */
  fastify.get(
    "/me",
    {
      schema: {
        response: { 200: getMeResponseSchema },
      },
      preHandler: authenticate,
    },
    authController.getMe,
  );

  /**
   * POST /logout
   * Logout user by clearing authentication cookie
   * Requires authentication via JWT token
   */
  fastify.post(
    "/logout",
    {
      schema: {
        response: { 200: logoutResponseSchema },
      },
      preHandler: authenticate,
    },
    authController.logout,
  );
}
