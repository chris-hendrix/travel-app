import { sql } from "drizzle-orm";
import type { AppTransaction } from "@/types/index.js";

/** Serialize operator enrollment with deletion of the account releasing this phone. */
export async function lockMcpEnrollmentPhone(tx: AppTransaction, phone: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-enrollment:${phone}`}, 0))`);
}
