import type { AppDatabase } from "@/types/index.js";
import { incrementRateLimitCounter } from "@/db/rate-limit-counter.js";

/**
 * Factory that creates a PgRateLimitStore class with a captured Drizzle DB instance.
 *
 * `@fastify/rate-limit` instantiates the store via `new Store(globalParams)` where
 * `globalParams` includes `timeWindow`, `max`, etc. The factory closure provides
 * access to the database without needing it in the constructor signature.
 *
 * IMPORTANT: At runtime, `@fastify/rate-limit` passes 4 args to `incr`:
 *   incr(key, callback, timeWindow, max)
 * where `timeWindow` is in milliseconds. The TypeScript types only declare 2 params.
 */
export function createPgRateLimitStoreClass(db: AppDatabase) {
  return class PgRateLimitStore {
    // Use underscore convention instead of ES private field (#timeWindow)
    // because TS 5.8 disallows private fields on exported anonymous classes (TS4094)
    _timeWindow: number;

    constructor(options: { timeWindow?: number | string }) {
      // timeWindow may be a string like "15 minutes" or number in ms.
      // The safest approach is to use the numeric default since the actual
      // resolved timeWindow is passed as the 3rd arg to incr().
      this._timeWindow =
        typeof options.timeWindow === "number" ? options.timeWindow : 900000; // 15 min default
    }

    /**
     * Increment a rate-limit counter using an atomic UPSERT.
     *
     * If the key does not exist, inserts with count=1.
     * If the key exists but the window has expired, resets to count=1 with a new window.
     * If the key exists and the window is active, increments the count.
     *
     * Returns `{ current, ttl }` where `ttl` is remaining milliseconds in the window.
     */
    incr(
      key: string,
      callback: (
        err: Error | null,
        result?: { current: number; ttl: number },
      ) => void,
      timeWindow?: number,
    ): void {
      const windowMs = timeWindow ?? this._timeWindow;
      incrementRateLimitCounter(db, key, windowMs)
        .then((result) => callback(null, result))
        .catch((err) => callback(err as Error));
    }

    /**
     * Create a child store for a specific route.
     * The child inherits the DB connection but may have a different timeWindow.
     *
     * `@fastify/rate-limit` passes the full merged route options (RouteOptions & { path, prefix }).
     * We accept `object` (supertype of all interfaces) and extract only `timeWindow`.
     */
    child(routeOptions: object): InstanceType<typeof PgRateLimitStore> {
      const tw = (routeOptions as { timeWindow?: number | string }).timeWindow;
      return new PgRateLimitStore({
        timeWindow: tw ?? this._timeWindow,
      });
    }
  };
}

/** Instance type for the dynamically created store class */
export type PgRateLimitStoreInstance = InstanceType<
  ReturnType<typeof createPgRateLimitStoreClass>
>;
