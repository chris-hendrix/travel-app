import { z } from "zod";
import { db, closeDatabase } from "@/config/database.js";
import { env } from "@/config/env.js";
import { withoutQueryParameters } from "@/plugins/query-logger.js";
import { mcpOAuthOptions } from "./oauth.js";
import { revokeMcpAccount } from "./revoke-account.js";

async function run(args: string[]) {
  const [operation, value] = args;
  if (args.length !== 2 || !value || operation !== "revoke") {
    process.stderr.write("Usage:\n  pnpm mcp:admin revoke <user-id>\n");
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
  process.stderr.write("The Journiful MCP access settings could not be updated.\n");
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
