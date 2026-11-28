import { z } from "zod";
import { db, closeDatabase } from "@/config/database.js";
import { env } from "@/config/env.js";
import { validatePhoneNumber } from "@/utils/phone.js";
import { withoutQueryParameters } from "@/plugins/query-logger.js";
import { mcpOAuthOptions } from "./oauth.js";
import { manageMcpPilot } from "./pilot-access.js";

async function run(args: string[]) {
  const [operation, value] = args;
  if (args.length !== 2 || !value || (operation !== "enroll" && operation !== "remove" && operation !== "revoke")) {
    process.stderr.write("Usage:\n  pnpm mcp:admin enroll <phone>\n  pnpm mcp:admin remove <phone>\n  pnpm mcp:admin revoke <user-id>\n");
    process.exitCode = 1;
    return;
  }

  const { issuer } = mcpOAuthOptions(env);
  if (operation === "revoke") {
    if (!z.uuid().safeParse(value).success) {
      process.stderr.write("Enter a Journiful user ID in UUID format.\n");
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${await manageMcpPilot(db, issuer, { operation, userId: value })}\n`);
    return;
  }

  const { e164 } = validatePhoneNumber(value);
  if (!e164 || (operation === "enroll" && env.NODE_ENV === "production" && env.REVIEW_PHONES.includes(e164))) {
    process.stderr.write("Enter an eligible phone number in international format.\n");
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`${await manageMcpPilot(db, issuer, { operation, phone: e164 })}\n`);
}

try {
  await withoutQueryParameters(() => run(process.argv.slice(2)));
} catch {
  process.stderr.write("The Journiful MCP pilot settings could not be updated.\n");
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
