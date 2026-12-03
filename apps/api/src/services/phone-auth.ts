import { createHash, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { users, type User } from "@/db/schema/index.js";
import { AccountLockedError, InvalidCodeError } from "@/errors.js";
import { auditLog } from "@/utils/audit.js";

// These IDs identify the single ordinary user seeded for the private demo.
// They are shared with the idempotent seed script and are not auth credentials.
export const REVIEWER_DEMO_USER_ID = "10000000-0000-4000-8000-000000000001";
export const REVIEWER_DEMO_PHONE = "+12145550100";

/**
 * Resolve the demo password only for the fixed seeded account. The optional
 * environment value is a SHA-256 hex digest of a high-entropy random password;
 * an absent or malformed value disables this path entirely.
 */
export async function verifyReviewerDemoPassword(
  server: Pick<FastifyInstance, "authService" | "config">,
  phoneNumber: string,
  password: string,
): Promise<User | null> {
  if (phoneNumber !== REVIEWER_DEMO_PHONE) return null;

  const configuredHash = server.config.MCP_DEMO_PASSWORD_HASH;
  if (!configuredHash || !/^[a-fA-F0-9]{64}$/.test(configuredHash)) return null;

  const { authService } = server;
  await authService.checkAccountLocked(REVIEWER_DEMO_PHONE);

  // Bound work even if a caller forgets the HTTP schema's length limit.
  const suppliedHash = createHash("sha256").update(password.slice(0, 256)).digest();
  const expectedHash = Buffer.from(configuredHash, "hex");
  const hashMatches = timingSafeEqual(suppliedHash, expectedHash);
  const matches =
    hashMatches && password.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(password);
  if (!matches) {
    const attempt = await authService.recordFailedAttempt(REVIEWER_DEMO_PHONE);
    if (attempt.locked) {
      throw new AccountLockedError(
        "Account is locked due to too many failed attempts. Try again in 15 minute(s).",
      );
    }
    return null;
  }

  const user = await authService.getUserById(REVIEWER_DEMO_USER_ID);
  if (
    !user ||
    user.phoneNumber !== REVIEWER_DEMO_PHONE ||
    user.status !== "active" ||
    user.deletedAt !== null ||
    user.role === "admin"
  ) {
    return null;
  }

  await authService.resetFailedAttempts(REVIEWER_DEMO_PHONE);
  return user;
}

export async function verifyPhoneCode(
  request: FastifyRequest,
  phoneNumber: string,
  code: string,
): Promise<void> {
  const { authService, verificationService } = request.server;
  await authService.checkAccountLocked(phoneNumber);

  if (await verificationService.checkCode(phoneNumber, code)) {
    await authService.resetFailedAttempts(phoneNumber);
    return;
  }

  const attempt = await authService.recordFailedAttempt(phoneNumber);
  auditLog(request, "auth.login_failure");
  if (attempt.locked) {
    throw new AccountLockedError(
      "Account is locked due to too many failed attempts. Try again in 15 minute(s).",
    );
  }
  throw new InvalidCodeError("Invalid or expired verification code");
}

/** Run the shared post-verification effects after the caller's access checks. */
export async function finishSmsSignIn(
  request: FastifyRequest,
  user: User,
  smsConsent: boolean,
): Promise<void> {
  const { authService, config, db, invitationService } = request.server;
  if (
    config.ADMIN_PHONE_NUMBERS.includes(user.phoneNumber) &&
    user.role !== "admin"
  ) {
    await db
      .update(users)
      .set({ role: "admin", updatedAt: new Date() })
      .where(eq(users.id, user.id));
    user.role = "admin";
    auditLog(request, "admin.auto_promotion", {
      metadata: { userId: user.id },
    });
  }

  if (smsConsent) {
    await authService.recordSmsConsent(user.id, "1.0");
  }

  try {
    await invitationService.processPendingInvitations(
      user.id,
      user.phoneNumber,
    );
  } catch (err) {
    request.log.error({ err }, "Failed to process pending invitations");
  }
}
