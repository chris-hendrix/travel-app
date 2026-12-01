import { defineConfig } from "drizzle-kit";
import { config } from "dotenv";

config({ quiet: true });

const reviewerMigration = process.env.MCP_REVIEWER_MIGRATION_TARGET === "true";
const reviewerMigrationUrl = process.env.MCP_REVIEWER_MIGRATION_URL;

if (reviewerMigration) {
  if (!reviewerMigrationUrl) {
    throw new Error(
      "MCP_REVIEWER_MIGRATION_URL is required for the reviewer migration target",
    );
  }

  const liveUrl = process.env.DATABASE_URL;
  if (!liveUrl) throw new Error("DATABASE_URL is required to guard reviewer migrations");

  const identity = (value: string) => {
    const parsed = new URL(value);
    return `${parsed.hostname.toLowerCase()}:${parsed.port || "5432"}/${decodeURIComponent(parsed.pathname.replace(/^\//, "")).replace(/\/$/, "")}`;
  };
  if (identity(reviewerMigrationUrl) === identity(liveUrl)) {
    throw new Error("Reviewer migrations cannot target the live application database");
  }
}

// Reviewer migrations require an explicit flag and a separate provisioning
// URL. Normal migrations keep their existing test/live target behavior.
const databaseUrl = reviewerMigration
  ? reviewerMigrationUrl!
  : process.env.TEST_DATABASE_URL || process.env.DATABASE_URL!;

export default defineConfig({
  schema: "./src/db/schema/index.ts",
  out: "./src/db/migrations",
  dialect: "postgresql",
  dbCredentials: {
    url: databaseUrl,
  },
  verbose: true,
  strict: true,
});
