import { z } from "zod";
import { db, closeDatabase } from "@/config/database.js";
import { env } from "@/config/env.js";
import { and, eq, or } from "drizzle-orm";
import { mcpOAuthBrowserStates, mcpOAuthRecords, users } from "@/db/schema/index.js";
import { createReviewerDatabaseRuntime } from "@/mcp/reviewer-runtime.js";
import { assertReviewerResetAllowed, resetReviewerDemoFixture, REVIEWER_FIXTURE_IDS } from "@/mcp/reviewer-fixtures.js";
import { MCP_REVIEWER_PHONE } from "@/utils/phone.js";
import { withoutQueryParameters } from "@/plugins/query-logger.js";
import { mcpOAuthOptions } from "./oauth.js";
import { revokeMcpAccount } from "./revoke-account.js";

const REVIEWER_PHONE_SENTINEL = "demo:reviewer-account";
const REVIEWER_DISPLAY_NAME = "Journiful Reviewer";

async function resetReviewerDemo(confirmedDrained: boolean) {
  assertReviewerResetAllowed(env.MCP_REVIEWER_PASSWORD_HASH, confirmedDrained);

  const [sentinelOwner] = await db.select({ id: users.id })
    .from(users)
    .where(eq(users.phoneNumber, REVIEWER_PHONE_SENTINEL))
    .limit(1);
  if (sentinelOwner && sentinelOwner.id !== REVIEWER_FIXTURE_IDS.reviewer) {
    throw new Error("The non-dialable reviewer sentinel is assigned to another live account.");
  }
  const [existingIdentity] = await db.select({ phoneNumber: users.phoneNumber, deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, REVIEWER_FIXTURE_IDS.reviewer))
    .limit(1);
  const isDeletedReviewerTombstone = !!existingIdentity?.deletedAt
    && existingIdentity?.phoneNumber === `deleted:${REVIEWER_FIXTURE_IDS.reviewer}`;
  if (existingIdentity && existingIdentity.phoneNumber !== REVIEWER_PHONE_SENTINEL && !isDeletedReviewerTombstone) {
    throw new Error("The fixed reviewer control identity does not have its non-dialable sentinel.");
  }

  const runtime = await createReviewerDatabaseRuntime(env.MCP_REVIEWER_DATABASE_URL);
  if (!runtime.available || !runtime.db) {
    throw new Error(`The isolated reviewer database is unavailable (${runtime.reason ?? "unknown"}).`);
  }

  try {
    await db.transaction(async (tx) => {
      const grants = await tx.select({ issuer: mcpOAuthRecords.issuer, key: mcpOAuthRecords.key })
        .from(mcpOAuthRecords)
        .where(and(
          eq(mcpOAuthRecords.model, "Grant"),
          eq(mcpOAuthRecords.userId, REVIEWER_FIXTURE_IDS.reviewer),
        ));
      await tx.delete(mcpOAuthRecords).where(eq(mcpOAuthRecords.userId, REVIEWER_FIXTURE_IDS.reviewer));
      for (const grant of grants) {
        await tx.delete(mcpOAuthRecords).where(and(
          eq(mcpOAuthRecords.issuer, grant.issuer),
          or(
            and(
              eq(mcpOAuthRecords.model, "Grant"),
              eq(mcpOAuthRecords.key, grant.key),
            ),
            eq(mcpOAuthRecords.grantId, grant.key),
          ),
        ));
      }
      await tx.delete(mcpOAuthBrowserStates).where(or(
        eq(mcpOAuthBrowserStates.userId, REVIEWER_FIXTURE_IDS.reviewer),
        eq(mcpOAuthBrowserStates.phoneNumber, MCP_REVIEWER_PHONE),
        eq(mcpOAuthBrowserStates.phoneNumber, "reviewer:return"),
      ));
      await tx.insert(users).values({
        id: REVIEWER_FIXTURE_IDS.reviewer,
        phoneNumber: REVIEWER_PHONE_SENTINEL,
        displayName: REVIEWER_DISPLAY_NAME,
        role: "user",
        status: "active",
        deletedAt: null,
        smsConsentAt: null,
        smsConsentVersion: null,
      }).onConflictDoUpdate({
        target: users.id,
        set: {
          phoneNumber: REVIEWER_PHONE_SENTINEL,
          displayName: REVIEWER_DISPLAY_NAME,
          role: "user",
          status: "active",
          deletedAt: null,
          smsConsentAt: null,
          smsConsentVersion: null,
        },
      });
    });
    await resetReviewerDemoFixture(runtime.db);
  } finally {
    await runtime.close();
  }
}

async function run(args: string[]) {
  const [operation, value] = args;
  if (operation === "reviewer-reset") {
    if (args.length !== 2 || value !== "--confirm-disabled-drained") {
      process.stderr.write(
        "Reviewer reset requires the exact confirmation flag after disabling login and draining all API instances.\n",
      );
      process.exitCode = 1;
      return;
    }
    await resetReviewerDemo(value === "--confirm-disabled-drained");
    process.stdout.write("The isolated reviewer trip was reset and the non-dialable control identity is active.\n");
    return;
  }
  if (args.length !== 2 || !value || operation !== "revoke") {
    process.stderr.write("Usage:\n  pnpm mcp:admin revoke <user-id>\n");
    process.stderr.write("  pnpm mcp:admin reviewer-reset --confirm-disabled-drained\n");
    process.exitCode = 1;
    return;
  }

  const { issuer } = mcpOAuthOptions(env);
  if (!z.uuid().safeParse(value).success) {
    process.stderr.write("Enter a Journiful user ID in UUID format.\n");
    process.exitCode = 1;
    return;
  }
  await revokeMcpAccount(db, issuer, value);
  process.stdout.write("The account's MCP grants were revoked.\n");
}

try {
  await withoutQueryParameters(() => run(process.argv.slice(2)));
} catch {
  process.stderr.write("The MCP administration operation failed; inspect reviewer control and demo data before retrying.\n");
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
