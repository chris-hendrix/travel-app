import { sql } from "drizzle-orm";
import type { AppTransaction } from "@/types/index.js";

/** Serialize verified phone binding with deletion and reuse of that number. */
export async function lockPhoneAccount(
  tx: AppTransaction,
  phone: string,
): Promise<void> {
  await tx.execute(
    // Keep the advisory key stable while the prior API build may still be
    // serving requests during deployment; it uses this same key for deletion.
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-enrollment:${phone}`}, 0))`,
  );
}
