import type { FastifyRequest, FastifyReply } from "fastify";
import type {
  RequestCodeInput,
  VerifyCodeInput,
  CompleteProfileInput,
} from "@journiful/shared/schemas";
import { validatePhoneNumber } from "@/utils/phone.js";
import { auditLog } from "@/utils/audit.js";
import { AccountLockedError, PermissionDeniedError } from "../errors.js";
import { LOCKOUT_DURATION_MINUTES } from "@/services/auth.service.js";
import type { User } from "@/db/schema/index.js";
import {
  finishSmsSignIn,
  REVIEWER_DEMO_PHONE,
  verifyPhoneCode,
  verifyReviewerDemoPassword,
} from "@/services/phone-auth.js";

/**
 * Authentication Controller
 * Handles authentication-related HTTP requests
 */
export const authController = {
  /**
   * Request verification code endpoint
   * Validates phone number, generates code, stores it, and sends SMS
   *
   * @route POST /api/auth/request-code
   * @param request - Fastify request with phoneNumber in body
   * @param reply - Fastify reply object
   * @returns Success response with message
   */
  async requestCode(
    request: FastifyRequest<{ Body: RequestCodeInput }>,
    reply: FastifyReply,
  ) {
    // Body is validated by Fastify route schema
    const { phoneNumber, smsConsent, includeNextStep } = request.body;
    const wantsNextStep = includeNextStep === true;

    // Validate phone number format and get E.164 format
    const phoneValidation = validatePhoneNumber(phoneNumber);

    if (!phoneValidation.isValid || !phoneValidation.e164) {
      return reply.status(400).send({
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: phoneValidation.error || "Invalid phone number format",
        },
      });
    }

    const e164PhoneNumber = phoneValidation.e164;

    if (e164PhoneNumber === REVIEWER_DEMO_PHONE) {
      const configuredHash = request.server.config.MCP_DEMO_PASSWORD_HASH;
      if (
        !wantsNextStep ||
        !configuredHash ||
        !/^[a-fA-F0-9]{64}$/.test(configuredHash)
      ) {
        throw new PermissionDeniedError("This sign-in method is unavailable.");
      }

      return reply.status(200).send({
        success: true,
        message: "Continue with your demo password",
        nextStep: "demo_password",
      });
    }

    if (!smsConsent) {
      if (wantsNextStep) {
        return reply.status(200).send({
          success: true,
          message: "SMS consent is required before we can send a code",
          nextStep: "sms_consent",
        });
      }
      return reply.status(400).send({
        success: false,
        error: {
          code: "SMS_CONSENT_REQUIRED",
          message: "SMS consent is required before we can send a code",
        },
      });
    }

    try {
      const { verificationService } = request.server;

      // Send verification code via verification service
      await verificationService.sendCode(e164PhoneNumber);

      // Return success response
      return reply.status(200).send({
        success: true,
        message: "Verification code sent",
        ...(wantsNextStep && { nextStep: "sms_code" as const }),
      });
    } catch (error) {
      // Re-throw typed errors for error handler
      if (error && typeof error === "object" && "statusCode" in error) {
        throw error;
      }

      // Log error for debugging
      request.log.error(
        { error, phoneNumber: e164PhoneNumber },
        "Failed to process verification code request",
      );

      // Return generic error response
      return reply.status(500).send({
        success: false,
        error: {
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to send verification code",
        },
      });
    }
  },

  /**
   * Verify code endpoint
   * Validates phone number and code, gets or creates user, generates JWT token
   *
   * @route POST /api/auth/verify-code
   * @param request - Fastify request with phoneNumber and code in body
   * @param reply - Fastify reply object
   * @returns Success response with user and requiresProfile flag
   */
  async verifyCode(
    request: FastifyRequest<{ Body: VerifyCodeInput }>,
    reply: FastifyReply,
  ) {
    // Body is validated by Fastify route schema
    const { phoneNumber, code, smsConsent } = request.body;

    // Validate phone number format and get E.164 format
    const phoneValidation = validatePhoneNumber(phoneNumber);

    if (!phoneValidation.isValid || !phoneValidation.e164) {
      return reply.status(400).send({
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: phoneValidation.error || "Invalid phone number format",
        },
      });
    }

    const e164PhoneNumber = phoneValidation.e164;

    try {
      const { authService } = request.server;
      let user: User;
      if (e164PhoneNumber === REVIEWER_DEMO_PHONE) {
        if (smsConsent !== false || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
          throw new PermissionDeniedError(
            "This account cannot use SMS sign-in.",
          );
        }
        const demoUser = await verifyReviewerDemoPassword(
          request.server,
          e164PhoneNumber,
          code,
        );
        if (!demoUser) throw new PermissionDeniedError("Invalid sign-in credential.");
        user = demoUser;
      } else {
        // The shared request schema allows the bounded demo-password shape so
        // it can reuse this endpoint. Keep every other account on six-digit SMS.
        if (smsConsent !== true || !/^\d{6}$/.test(code)) {
          throw new PermissionDeniedError("SMS verification requires a six-digit code.");
        }
        await verifyPhoneCode(request, e164PhoneNumber, code);
        user = await authService.getOrCreateUser(e164PhoneNumber);
        await finishSmsSignIn(request, user, smsConsent);
      }

      // Generate JWT token
      const token = authService.generateToken(user);

      // Set httpOnly cookie with token
      reply.setCookie("auth_token", token, {
        httpOnly: true,
        secure:
          request.server.config.NODE_ENV === "production" ||
          request.server.config.COOKIE_SECURE,
        sameSite: "lax",
        path: "/",
        maxAge: 7 * 24 * 60 * 60, // 7 days in seconds
        ...(request.server.config.COOKIE_DOMAIN && {
          domain: request.server.config.COOKIE_DOMAIN,
        }),
      });

      auditLog(request, "auth.login_success", {
        metadata: { userId: user.id },
      });

      // Determine if user needs to complete profile
      const requiresProfile =
        !user.displayName || user.displayName.trim() === "";

      // Return success response
      return reply.status(200).send({
        success: true,
        user,
        token,
        requiresProfile,
      });
    } catch (error) {
      if (error instanceof AccountLockedError) {
        reply.header("Retry-After", String(LOCKOUT_DURATION_MINUTES * 60));
      }
      if (error && typeof error === "object" && "statusCode" in error) {
        throw error;
      }

      // Log error for debugging
      request.log.error(
        { error, phoneNumber: e164PhoneNumber },
        "Failed to verify code",
      );

      // Return generic error response
      return reply.status(500).send({
        success: false,
        error: {
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to verify code",
        },
      });
    }
  },

  /**
   * Complete profile endpoint
   * Updates user's display name and timezone after initial authentication
   * Requires authentication via JWT token
   *
   * @route POST /api/auth/complete-profile
   * @middleware authenticate
   * @param request - Fastify request with displayName and optional timezone in body
   * @param reply - Fastify reply object
   * @returns Success response with updated user
   */
  async completeProfile(
    request: FastifyRequest<{ Body: CompleteProfileInput }>,
    reply: FastifyReply,
  ) {
    // Body is validated by Fastify route schema
    const { displayName, timezone } = request.body;

    try {
      const { authService } = request.server;

      // Get userId from authenticated user (populated by authenticate middleware)
      const userId = request.user.sub;

      // Update profile via service
      const updatedUser = await authService.updateProfile(userId, {
        displayName,
        ...(timezone !== undefined && { timezone }),
      });

      // Generate new JWT token with updated profile info
      const token = authService.generateToken(updatedUser);

      // Set httpOnly cookie with token
      reply.setCookie("auth_token", token, {
        httpOnly: true,
        secure:
          request.server.config.NODE_ENV === "production" ||
          request.server.config.COOKIE_SECURE,
        sameSite: "lax",
        path: "/",
        maxAge: 7 * 24 * 60 * 60, // 7 days in seconds
        ...(request.server.config.COOKIE_DOMAIN && {
          domain: request.server.config.COOKIE_DOMAIN,
        }),
      });

      auditLog(request, "auth.profile_completed");

      // Return success response
      return reply.status(200).send({
        success: true,
        user: updatedUser,
        token,
      });
    } catch (error) {
      // Re-throw typed errors for error handler
      if (error && typeof error === "object" && "statusCode" in error) {
        throw error;
      }

      // Log error for debugging
      request.log.error(
        { error, userId: request.user.sub },
        "Failed to complete profile",
      );

      // Return generic error response
      return reply.status(500).send({
        success: false,
        error: {
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to complete profile",
        },
      });
    }
  },

  /**
   * Get current user endpoint
   * Returns the authenticated user's profile information
   * Requires authentication via JWT token
   *
   * @route GET /api/auth/me
   * @middleware authenticate
   * @param request - Fastify request with authenticated user
   * @param reply - Fastify reply object
   * @returns Success response with user data
   */
  async getMe(request: FastifyRequest, reply: FastifyReply) {
    try {
      const { authService } = request.server;

      // Get userId from authenticated user (populated by authenticate middleware)
      const userId = request.user.sub;

      // Query database to get full user record
      const result = await authService.getUserById(userId);

      if (!result) {
        return reply.status(401).send({
          success: false,
          error: {
            code: "UNAUTHORIZED",
            message: "User not found",
          },
        });
      }

      // Build response with optional admin context
      const response: Record<string, unknown> = {
        success: true,
        user: result,
      };

      // Include isAdmin flag if user is an admin (check real admin identity)
      const realUserId = request.user.adminId ?? request.user.sub;
      if (request.user.impersonating) {
        // During impersonation, look up admin role from adminId
        const adminUser = await authService.getUserById(realUserId);
        if (adminUser?.role === "admin") {
          response.isAdmin = true;
        }
        response.impersonating = true;
        response.impersonatingUser = {
          id: result.id,
          displayName: result.displayName,
        };
      } else if (result.role === "admin") {
        response.isAdmin = true;
      }

      // Return success response with user data
      return reply.status(200).send(response);
    } catch (error) {
      // Re-throw typed errors for error handler
      if (error && typeof error === "object" && "statusCode" in error) {
        throw error;
      }

      // Log error for debugging
      request.log.error(
        { error, userId: request.user.sub },
        "Failed to get current user",
      );

      // Return generic error response
      return reply.status(500).send({
        success: false,
        error: {
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to get user",
        },
      });
    }
  },

  /**
   * Logout endpoint
   * Clears the authentication token cookie to log out the user
   * Requires authentication via JWT token
   *
   * @route POST /api/auth/logout
   * @middleware authenticate
   * @param request - Fastify request with authenticated user
   * @param reply - Fastify reply object
   * @returns Success response with logout message
   */
  async logout(request: FastifyRequest, reply: FastifyReply) {
    try {
      // Blacklist the token so it cannot be reused
      if (request.user?.jti) {
        await request.server.authService.blacklistToken(
          request.user.jti,
          request.user.sub,
          new Date(request.user.exp * 1000),
        );
      }

      auditLog(request, "auth.logout");

      // Clear the auth_token cookie
      reply.clearCookie("auth_token", {
        path: "/",
        ...(request.server.config.COOKIE_DOMAIN && {
          domain: request.server.config.COOKIE_DOMAIN,
        }),
      });

      // Return success response
      return reply.status(200).send({
        success: true,
        message: "Logged out successfully",
      });
    } catch (error) {
      // Log error for debugging
      request.log.error(
        { error, userId: request.user.sub },
        "Failed to logout",
      );

      // Return generic error response
      return reply.status(500).send({
        success: false,
        error: {
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to logout",
        },
      });
    }
  },
};
