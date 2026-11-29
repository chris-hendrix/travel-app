import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { users, type User } from "@/db/schema/index.js";
import { AccountLockedError, InvalidCodeError } from "@/errors.js";
import { auditLog } from "@/utils/audit.js";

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
