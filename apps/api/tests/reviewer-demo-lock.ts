import { pool } from "@/config/database.js";

// These tests share fixed account and trip IDs, so serialize only the suites
// that mutate the reviewer fixture. The rest of Vitest remains parallel.
const REVIEWER_DEMO_TEST_LOCK = "2026120201";

export async function acquireReviewerDemoTestLock() {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [
      REVIEWER_DEMO_TEST_LOCK,
    ]);
  } catch (error) {
    client.release();
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await client.query("SELECT pg_advisory_unlock($1::bigint)", [
        REVIEWER_DEMO_TEST_LOCK,
      ]);
    } finally {
      client.release();
    }
  };
}
