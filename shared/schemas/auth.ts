// Authentication validation schemas for the Journiful platform

import { z } from "zod";
import { stripControlChars } from "../utils/sanitize";

/**
 * Validates phone number for requesting verification code
 * - Length: 10-20 characters
 * - Used for SMS-based authentication
 */
export const requestCodeSchema = z.object({
  phoneNumber: z
    .string()
    .min(10, {
      error: "Phone number must be at least 10 characters",
    })
    .max(20, {
      error: "Phone number must not exceed 20 characters",
    }),
  // Older clients must still present SMS consent. The current app opts in to
  // next-step negotiation so it can ask for consent after the server has
  // identified the phone number, and route the reserved reviewer account to
  // its password step without sending an SMS.
  smsConsent: z.boolean(),
  includeNextStep: z.literal(true).optional(),
}).refine((input) => input.smsConsent || input.includeNextStep === true, {
  error: "SMS consent is required",
  path: ["smsConsent"],
});

const authPhoneNumber = z
  .string()
  .min(10, { error: "Phone number must be at least 10 characters" })
  .max(20, { error: "Phone number must not exceed 20 characters" });

/**
 * Existing SMS verification stays six digits and consent-required. The
 * second shape is only accepted by the existing auth endpoint so the server
 * can route the fixed demo account's 32-byte base64url password without a
 * new session or API route; the controller binds it to that one phone.
 */
export const verifyCodeSchema = z.union([
  z.object({
    phoneNumber: authPhoneNumber,
    code: z.string().length(6, {
      error: "Verification code must be exactly 6 characters",
    }).regex(/^\d{6}$/, {
      error: "Verification code must contain only digits",
    }),
    smsConsent: z.literal(true),
  }),
  z.object({
    phoneNumber: authPhoneNumber,
    code: z.string().length(43).regex(/^[A-Za-z0-9_-]{43}$/),
    smsConsent: z.literal(false),
  }),
]);

/**
 * Validates user profile information during onboarding
 * - Display name: 3-50 characters (required)
 * - Timezone: IANA timezone string (optional)
 */
export const completeProfileSchema = z.object({
  displayName: z
    .string()
    .min(3, {
      error: "Display name must be at least 3 characters",
    })
    .max(50, {
      error: "Display name must not exceed 50 characters",
    })
    .transform(stripControlChars),
  timezone: z.string().max(100).nullable().optional(),
});

// --- Response schemas ---

/** User entity as returned by the API (timestamps serialized as ISO strings) */
export const userResponseSchema = z.object({
  id: z.string(),
  phoneNumber: z.string(),
  displayName: z.string(),
  profilePhotoUrl: z.string().nullable().optional(),
  timezone: z.string().nullable(),
  handles: z.record(z.string(), z.string()).nullable().optional(),
  temperatureUnit: z.enum(["celsius", "fahrenheit"]).nullable().optional(),
  smsConsentAt: z.date().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const requestCodeResponseSchema = z.object({
  success: z.literal(true),
  message: z.string(),
  nextStep: z.enum(["sms_consent", "sms_code", "demo_password"]).optional(),
});

export const requestCodeErrorResponseSchema = z.object({
  success: z.literal(false),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.array(z.unknown()).optional(),
  }).passthrough(),
  requestId: z.string().optional(),
});

export const verifyCodeResponseSchema = z.object({
  success: z.literal(true),
  user: userResponseSchema,
  token: z.string(),
  requiresProfile: z.boolean(),
});

export const completeProfileResponseSchema = z.object({
  success: z.literal(true),
  user: userResponseSchema,
  token: z.string(),
});

export const getMeResponseSchema = z.object({
  success: z.literal(true),
  user: userResponseSchema,
  isAdmin: z.boolean().optional(),
  impersonating: z.boolean().optional(),
  impersonatingUser: z
    .object({
      id: z.string(),
      displayName: z.string(),
    })
    .optional(),
});

export const logoutResponseSchema = z.object({
  success: z.literal(true),
  message: z.string(),
});

// Inferred TypeScript types from schemas
export type RequestCodeInput = z.infer<typeof requestCodeSchema>;
export type VerifyCodeInput = z.infer<typeof verifyCodeSchema>;
export type CompleteProfileInput = z.infer<typeof completeProfileSchema>;
