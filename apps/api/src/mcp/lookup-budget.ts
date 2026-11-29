import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { McpToolError } from "./tool-registry.js";

const LOOKUP_WINDOW_MS = 60_000;

/** Charge one upstream lookup against a per-account, per-provider-family budget. */
export async function consumeMcpLookupBudget(
  app: FastifyInstance,
  userId: string,
  family: "places" | "flight",
  limit: number,
): Promise<void> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + LOOKUP_WINDOW_MS);
  const key = `mcp:lookup:${family}:${userId}`;
  const result = await app.db.execute<{ count: number }>(sql`
    INSERT INTO rate_limit_entries (key, count, expires_at)
    VALUES (${key}, 1, ${expiresAt})
    ON CONFLICT (key) DO UPDATE SET
      count = CASE
        WHEN rate_limit_entries.expires_at <= ${now} THEN 1
        ELSE rate_limit_entries.count + 1
      END,
      expires_at = CASE
        WHEN rate_limit_entries.expires_at <= ${now} THEN ${expiresAt}
        ELSE rate_limit_entries.expires_at
      END
    RETURNING count
  `);
  const count = Number(result.rows[0]?.count ?? 0);
  if (count > limit) {
    throw new McpToolError("LOOKUP_RATE_LIMITED", "The lookup limit has been reached. Try again shortly.");
  }
}
