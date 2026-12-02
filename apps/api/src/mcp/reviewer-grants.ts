import { and, eq, gt, isNull } from "drizzle-orm";
import {
  mcpOAuthRecords,
  users,
} from "@/db/schema/index.js";
import type { AppDatabaseExecutor } from "@/types/index.js";

export interface ReviewerGrantBinding {
  grantId: string;
  revision: string;
}

function grantScopes(payload: unknown): Set<string> {
  if (!payload || typeof payload !== "object") return new Set();
  const record = payload as Record<string, unknown>;
  const values: unknown[] = [];
  for (const key of ["scope", "oidcScopes", "resourceScopes", "resources"]) {
    const value = record[key];
    if (typeof value === "string") values.push(...value.split(" "));
    else if (Array.isArray(value)) values.push(...value);
    else if (value && typeof value === "object") {
      for (const nested of Object.values(value as Record<string, unknown>)) {
        if (typeof nested === "string") values.push(...nested.split(" "));
        else if (Array.isArray(nested)) values.push(...nested);
      }
    }
  }
  return new Set(values.filter((value): value is string => typeof value === "string"));
}

/**
 * Recheck a reviewer OAuth grant using the control database. Callers do this
 * before opening a transaction in the isolated reviewer database.
 */
export async function reviewerGrantIsActive(
  db: AppDatabaseExecutor,
  options: {
    issuer: string;
    actorId: string;
    grantId: string;
    revision: string;
    clientId: string;
    requiredScope: "journiful:read" | "journiful:write";
  },
): Promise<boolean> {
  const now = new Date();
  const [account] = await db.select({ id: users.id })
    .from(users)
    .where(and(
      eq(users.id, options.actorId),
      eq(users.status, "active"),
      isNull(users.deletedAt),
    ))
    .limit(1);
  if (!account) return false;

  const [grant] = await db.select({
    payload: mcpOAuthRecords.payload,
    reviewerRevision: mcpOAuthRecords.reviewerRevision,
  })
    .from(mcpOAuthRecords)
    .where(and(
      eq(mcpOAuthRecords.issuer, options.issuer),
      eq(mcpOAuthRecords.model, "Grant"),
      eq(mcpOAuthRecords.key, options.grantId),
      eq(mcpOAuthRecords.userId, options.actorId),
      eq(mcpOAuthRecords.reviewerRevision, options.revision),
      gt(mcpOAuthRecords.expiresAt, now),
    ))
    .limit(1);
  if (!grant) return false;

  const payload = grant.payload as Record<string, unknown>;
  if (payload.clientId !== options.clientId) return false;
  return grantScopes(payload).has(options.requiredScope);
}
