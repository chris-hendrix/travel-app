import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { config } from "dotenv";
import * as schema from "../src/db/schema/index.js";
import * as relations from "../src/db/schema/relations.js";

config({ quiet: true });

const liveUrl = process.env.DATABASE_URL;
const reviewerUrl = process.env.MCP_REVIEWER_DATABASE_URL;
const migrationUrl = process.env.MCP_REVIEWER_MIGRATION_URL;

if (!liveUrl || !reviewerUrl || !migrationUrl) {
  throw new Error(
    "Set DATABASE_URL, MCP_REVIEWER_DATABASE_URL, and MCP_REVIEWER_MIGRATION_URL before migrating reviewer storage",
  );
}

const livePool = new Pool({ connectionString: liveUrl, max: 1, connectionTimeoutMillis: 2_000 });
const runtimePool = new Pool({ connectionString: reviewerUrl, max: 1, connectionTimeoutMillis: 2_000 });
const migrationPool = new Pool({ connectionString: migrationUrl, max: 1, connectionTimeoutMillis: 2_000 });

try {
  const liveIdentity = await livePool.query<{ database: string; username: string }>(
    "SELECT current_database() AS database, current_user AS username",
  );
  const live = liveIdentity.rows[0];
  if (!live) throw new Error("Could not identify the application database");

  const [reviewerIdentity, migrationIdentity] = await Promise.all([
    runtimePool.query<{
      database: string;
      username: string;
      privileged: boolean;
      can_connect_live: boolean;
      can_create_schema_objects: boolean;
    }>(
      `SELECT current_database() AS database,
              current_user AS username,
              (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls
                 FROM pg_roles WHERE rolname = current_user)
                OR pg_get_userbyid((SELECT datdba FROM pg_database WHERE datname = current_database())) = current_user
                OR has_database_privilege(current_user, current_database(), 'CREATE') AS privileged,
              COALESCE((SELECT has_database_privilege(current_user, datname, 'CONNECT')
                          FROM pg_database WHERE datname = $1), false) AS can_connect_live,
              has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_schema_objects`,
      [live.database],
    ),
    migrationPool.query<{ database: string; username: string }>(
      "SELECT current_database() AS database, current_user AS username",
    ),
  ]);

  const reviewer = reviewerIdentity.rows[0];
  const migrator = migrationIdentity.rows[0];
  if (!live || !reviewer || !migrator) throw new Error("Could not identify configured databases");
  if (reviewer.database === live.database || migrator.database === live.database) {
    throw new Error("Reviewer migration target resolves to the live application database");
  }
  if (reviewer.database !== migrator.database) {
    throw new Error("Reviewer runtime and migration credentials must target the same database");
  }
  if (reviewer.username === live.username || reviewer.username === migrator.username) {
    throw new Error("Reviewer runtime must use a separate low-privilege database role");
  }
  if (reviewer.privileged || reviewer.can_create_schema_objects) {
    throw new Error("Reviewer runtime role must not own the database or create schema objects");
  }
  if (reviewer.can_connect_live) {
    throw new Error("Reviewer runtime role can connect to the live application database");
  }

  const migrationDb = drizzle(migrationPool, { schema: { ...schema, ...relations } });
  await migrate(migrationDb, { migrationsFolder: "./src/db/migrations" });

  const role = `"${reviewer.username.replaceAll('"', '""')}"`;
  await migrationPool.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await migrationPool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await migrationPool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  await migrationPool.query(`REVOKE INSERT, UPDATE, DELETE ON mcp_reviewer_metadata FROM ${role}`);
  const migratorRole = `"${migrator.username.replaceAll('"', '""')}"`;
  await migrationPool.query(
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorRole} IN SCHEMA public
     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
  );
  await migrationPool.query(
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorRole} IN SCHEMA public
     GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
  );
  await migrationPool.query(
    `INSERT INTO mcp_reviewer_metadata (id, marker)
     VALUES ('reviewer', 'journiful-mcp-reviewer-v1')
     ON CONFLICT (id) DO UPDATE SET marker = EXCLUDED.marker`,
  );

  console.log(`Reviewer database ${reviewer.database} is migrated and marked.`);
} finally {
  await Promise.all([livePool.end(), runtimePool.end(), migrationPool.end()]);
}
