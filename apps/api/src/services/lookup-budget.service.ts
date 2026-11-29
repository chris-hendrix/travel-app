import { incrementRateLimitCounter } from "@/db/rate-limit-counter.js";
import type { AppDatabase } from "@/types/index.js";

export type LookupFamily = "places" | "flight";
const LOOKUP_LIMITS: Record<LookupFamily, number> = { places: 100, flight: 30 };
const LOOKUP_WINDOW_MS = 60_000;

export class LookupRateLimitError extends Error {
  readonly statusCode = 429;
  readonly code = "LOOKUP_RATE_LIMITED";

  constructor() {
    super("The lookup limit has been reached. Try again shortly.");
    this.name = "LookupRateLimitError";
  }
}

/** Shared per-account, per-provider-family budget for REST and MCP lookups. */
export async function consumeLookupBudget(
  db: AppDatabase,
  userId: string,
  family: LookupFamily,
): Promise<void> {
  const { current } = await incrementRateLimitCounter(
    db,
    `lookup:${family}:${userId}`,
    LOOKUP_WINDOW_MS,
  );
  if (current > LOOKUP_LIMITS[family]) throw new LookupRateLimitError();
}
