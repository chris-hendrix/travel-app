import { and, asc, eq, lte, ne, or, sql } from "drizzle-orm";
import { mcpOAuthBrowserStates, mcpOAuthRecords, mcpWriteProposals } from "@/db/schema/index.js";
import type { AppDatabase } from "@/types/index.js";
import { mcpApprovalReplayCutoff, minimalMcpOutcome } from "./approval-retention.js";

const LEGACY_OUTCOME_BATCH_SIZE = 100;

export async function purgeExpiredMcpData(db: AppDatabase, now = new Date()) {
  const replayCutoff = mcpApprovalReplayCutoff(now);
  const oldProposals = await db.delete(mcpWriteProposals).where(or(
    and(ne(mcpWriteProposals.status, "completed"), lte(mcpWriteProposals.expiresAt, now)),
    and(eq(mcpWriteProposals.status, "completed"),
      sql`coalesce(${mcpWriteProposals.decidedAt}, ${mcpWriteProposals.expiresAt}) <= ${replayCutoff.toISOString()}::timestamptz`),
  ));
  const oldBrowserStates = await db.delete(mcpOAuthBrowserStates)
    .where(lte(mcpOAuthBrowserStates.expiresAt, now));
  const oldOAuthRecords = await db.delete(mcpOAuthRecords)
    .where(lte(mcpOAuthRecords.expiresAt, now));

  // Rows completed before payload clearing still contain the source details.
  // Shrink them to the same replay representation as newly completed rows.
  const scrubbed = await db.transaction(async (tx) => {
    const legacy = await tx.select({
      id: mcpWriteProposals.id,
      kind: mcpWriteProposals.kind,
      outcome: mcpWriteProposals.outcome,
    }).from(mcpWriteProposals).where(and(
      eq(mcpWriteProposals.status, "completed"),
      lte(mcpWriteProposals.createdAt, now),
      sql`${mcpWriteProposals.payload} <> '{}'::jsonb`,
    )).orderBy(asc(mcpWriteProposals.createdAt)).limit(LEGACY_OUTCOME_BATCH_SIZE).for("update", { skipLocked: true });
    for (const { id, kind, outcome } of legacy) {
      await tx.update(mcpWriteProposals).set({
        payload: {},
        outcome: outcome && minimalMcpOutcome(kind, outcome),
      }).where(eq(mcpWriteProposals.id, id));
    }
    return legacy.length;
  });

  return {
    deletedProposals: oldProposals.rowCount,
    deletedBrowserStates: oldBrowserStates.rowCount,
    deletedOAuthRecords: oldOAuthRecords.rowCount,
    scrubbedProposals: scrubbed,
  };
}

/**
 * Purge the live OAuth/control database and the optional isolated reviewer
 * database. The reviewer DB is supplied by storage availability, not by the
 * password-enabled flag, so retention keeps running while reviewer login is
 * disabled.
 */
export async function purgeMcpDatabases(
  controlDb: AppDatabase,
  reviewerDb: AppDatabase | undefined,
  now = new Date(),
) {
  const control = await purgeExpiredMcpData(controlDb, now);
  const reviewer = reviewerDb && reviewerDb !== controlDb
    ? await purgeExpiredMcpData(reviewerDb, now)
    : null;
  return { control, reviewer };
}
