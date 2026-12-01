import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createReviewerDatabaseRuntime } from "@/mcp/reviewer-runtime.js";
import { expectedMigrationWhen } from "@/lib/schema-state.js";
import { testPool } from "../setup.js";

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const liveDatabase = `mcp_live_${suffix}`;
const reviewerDatabase = `mcp_demo_${suffix}`;
const reviewerRole = `mcp_runtime_${suffix}`;
const reviewerPassword = randomUUID();

let livePool: Pool;
let reviewerAdminPool: Pool;
let reviewerPool: Pool;
let reviewerUrl: string;

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function urlForDatabase(database: string, username?: string, password?: string): string {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${database}`;
  if (username) url.username = username;
  if (password) url.password = password;
  return url.toString();
}

async function setMigrationTimestamp(value: number): Promise<void> {
  await reviewerAdminPool.query("DELETE FROM drizzle.__drizzle_migrations");
  await reviewerAdminPool.query(
    "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('test-reviewer-schema', $1)",
    [value],
  );
}

describe("MCP reviewer database runtime", () => {
  beforeAll(async () => {
    const owner = await testPool.query<{ username: string }>("SELECT current_user AS username");
    const ownerName = owner.rows[0]?.username;
    if (!ownerName) throw new Error("Could not identify the test database owner");

    await testPool.query(
      `CREATE ROLE ${quoteIdentifier(reviewerRole)} LOGIN PASSWORD '${reviewerPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
    );
    await testPool.query(`CREATE DATABASE ${quoteIdentifier(liveDatabase)} OWNER ${quoteIdentifier(ownerName)}`);
    await testPool.query(`CREATE DATABASE ${quoteIdentifier(reviewerDatabase)} OWNER ${quoteIdentifier(ownerName)}`);

    // The live test database is disposable, so removing PUBLIC CONNECT here
    // proves the reviewer role cannot open it without changing the suite DB.
    await testPool.query(`REVOKE CONNECT ON DATABASE ${quoteIdentifier(liveDatabase)} FROM PUBLIC`);
    await testPool.query(
      `REVOKE CONNECT ON DATABASE ${quoteIdentifier(reviewerDatabase)} FROM PUBLIC`,
    );
    await testPool.query(
      `GRANT CONNECT ON DATABASE ${quoteIdentifier(reviewerDatabase)} TO ${quoteIdentifier(reviewerRole)}`,
    );

    livePool = new Pool({ connectionString: urlForDatabase(liveDatabase), max: 1 });
    reviewerAdminPool = new Pool({ connectionString: urlForDatabase(reviewerDatabase), max: 1 });
    reviewerUrl = urlForDatabase(reviewerDatabase, reviewerRole, reviewerPassword);
    reviewerPool = new Pool({ connectionString: reviewerUrl, max: 1 });

    await reviewerAdminPool.query("CREATE SCHEMA drizzle");
    await reviewerAdminPool.query(
      "CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL)",
    );
    await reviewerAdminPool.query(
      "CREATE TABLE public.mcp_reviewer_metadata (id varchar(32) PRIMARY KEY, marker varchar(64) NOT NULL, created_at timestamptz NOT NULL DEFAULT now())",
    );
    await reviewerAdminPool.query(
      `GRANT USAGE ON SCHEMA public, drizzle TO ${quoteIdentifier(reviewerRole)}`,
    );
    await reviewerAdminPool.query(
      `GRANT SELECT ON public.mcp_reviewer_metadata, drizzle.__drizzle_migrations TO ${quoteIdentifier(reviewerRole)}`,
    );
  }, 15_000);

  afterAll(async () => {
    await Promise.allSettled([livePool?.end(), reviewerAdminPool?.end(), reviewerPool?.end()]);
    await testPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(reviewerDatabase)} WITH (FORCE)`);
    await testPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(liveDatabase)} WITH (FORCE)`);
    await testPool.query(`DROP ROLE IF EXISTS ${quoteIdentifier(reviewerRole)}`);
  }, 15_000);

  it("disables access when the demo marker is missing or invalid", async () => {
    await setMigrationTimestamp(expectedMigrationWhen()!);

    let runtime = await createReviewerDatabaseRuntime(reviewerUrl, livePool);
    expect(runtime).toMatchObject({ available: false, reason: "marker-missing" });

    await reviewerAdminPool.query(
      "INSERT INTO public.mcp_reviewer_metadata (id, marker) VALUES ('reviewer', 'wrong-marker')",
    );
    runtime = await createReviewerDatabaseRuntime(reviewerUrl, livePool);
    expect(runtime).toMatchObject({ available: false, reason: "marker-invalid" });
  });

  it("disables access when the reviewer schema is behind", async () => {
    await reviewerAdminPool.query(
      "INSERT INTO public.mcp_reviewer_metadata (id, marker) VALUES ('reviewer', 'journiful-mcp-reviewer-v1') ON CONFLICT (id) DO UPDATE SET marker = EXCLUDED.marker",
    );
    await setMigrationTimestamp(expectedMigrationWhen()! - 1);

    const runtime = await createReviewerDatabaseRuntime(reviewerUrl, livePool);
    expect(runtime).toMatchObject({ available: false, reason: "schema-behind" });
  });

  it("serves the demo when its restricted role cannot connect to live storage", async () => {
    await reviewerAdminPool.query(
      "INSERT INTO public.mcp_reviewer_metadata (id, marker) VALUES ('reviewer', 'journiful-mcp-reviewer-v1') ON CONFLICT (id) DO UPDATE SET marker = EXCLUDED.marker",
    );
    await setMigrationTimestamp(expectedMigrationWhen()!);

    const permission = await reviewerPool.query<{ allowed: boolean }>(
      "SELECT has_database_privilege(current_user, $1, 'CONNECT') AS allowed",
      [liveDatabase],
    );
    expect(permission.rows[0]?.allowed).toBe(false);

    const deniedLivePool = new Pool({
      connectionString: urlForDatabase(liveDatabase, reviewerRole, reviewerPassword),
      max: 1,
      connectionTimeoutMillis: 1_500,
    });
    try {
      await expect(deniedLivePool.query("SELECT 1")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await deniedLivePool.end();
    }

    const runtime = await createReviewerDatabaseRuntime(reviewerUrl, livePool);
    try {
      expect(runtime.available).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});
