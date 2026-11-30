import { and, eq, inArray } from "drizzle-orm";
import {
  mcpOAuthBrowserStates,
  mcpOAuthRecords,
  mcpWriteProposals,
} from "@/db/schema/index.js";
import type { AppDatabase, AppTransaction } from "@/types/index.js";

/** Revoke every MCP capability owned by one account, without touching trips. */
export async function revokeMcpAccount(
  db: AppDatabase,
  issuer: string | null,
  userId: string,
): Promise<void> {
  await db.transaction((tx) => revokeMcpAccountInTransaction(tx, issuer, userId));
}

export async function revokeMcpAccountInTransaction(
  tx: AppTransaction,
  issuer: string | null,
  userId: string,
): Promise<void> {
  // Keep the interaction state first in the lock order used by account
  // deletion. The final-consent handler also removes its grant if it loses
  // this state while saving, so a racing approval cannot outlive disconnect.
  await tx
    .delete(mcpOAuthBrowserStates)
    .where(eq(mcpOAuthBrowserStates.userId, userId));
  await tx.delete(mcpOAuthRecords).where(
    issuer === null
      ? eq(mcpOAuthRecords.userId, userId)
      : and(
          eq(mcpOAuthRecords.issuer, issuer),
          eq(mcpOAuthRecords.userId, userId),
        ),
  );
  await tx
    .delete(mcpWriteProposals)
    .where(
      and(
        eq(mcpWriteProposals.actorId, userId),
        inArray(mcpWriteProposals.status, ["pending", "approved"]),
      ),
    );
}
