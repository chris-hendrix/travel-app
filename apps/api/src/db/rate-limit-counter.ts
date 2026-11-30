import { sql } from "drizzle-orm";
import type { AppDatabaseExecutor } from "@/types/index.js";
import { withoutQueryParameters } from "@/plugins/query-logger.js";

/** Atomic PostgreSQL counter shared by HTTP rate limits and provider budgets. */
export async function incrementRateLimitCounter(
  db: AppDatabaseExecutor,
  key: string,
  windowMs: number,
): Promise<{ current: number; ttl: number }> {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + windowMs);
  const result = await withoutQueryParameters(() =>
    db.execute<{ count: number; ttl: number }>(sql`
      INSERT INTO rate_limit_entries (key, count, expires_at)
      VALUES (${key}, 1, ${windowEnd})
      ON CONFLICT (key) DO UPDATE SET
        count = CASE
          WHEN rate_limit_entries.expires_at <= ${now} THEN 1
          ELSE rate_limit_entries.count + 1
        END,
        expires_at = CASE
          WHEN rate_limit_entries.expires_at <= ${now} THEN ${windowEnd}
          ELSE rate_limit_entries.expires_at
        END
      RETURNING count, EXTRACT(EPOCH FROM (expires_at - ${now}::timestamptz)) * 1000 AS ttl
    `),
  );
  const row = result.rows[0] as { count: number; ttl: number };
  return { current: Number(row.count), ttl: Math.max(0, Number(row.ttl)) };
}
