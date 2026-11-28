import { and, eq } from "drizzle-orm";
import { mcpOAuthRecords, mcpPilotEnrollments } from "@/db/schema/index.js";
import type { AppDatabase } from "@/types/index.js";

type PilotCommand =
  | { operation: "enroll"; phone: string }
  | { operation: "remove"; phone: string }
  | { operation: "revoke"; userId: string };

export async function manageMcpPilot(db: AppDatabase, issuer: string, command: PilotCommand) {
  if (command.operation === "enroll") {
    await db.insert(mcpPilotEnrollments).values({ phoneNumber: command.phone }).onConflictDoNothing();
    return "The phone is enrolled in the MCP pilot.";
  }

  return db.transaction(async (tx) => {
    let userId: string | null;
    if (command.operation === "remove") {
      const [record] = await tx
        .delete(mcpPilotEnrollments)
        .where(eq(mcpPilotEnrollments.phoneNumber, command.phone))
        .returning({ userId: mcpPilotEnrollments.userId });
      if (!record) return "No enrollment was found.";
      userId = record.userId;
    } else {
      userId = command.userId;
    }

    if (userId) {
      await tx.delete(mcpOAuthRecords).where(and(
        eq(mcpOAuthRecords.issuer, issuer),
        eq(mcpOAuthRecords.userId, userId),
      ));
    }

    return command.operation === "remove"
      ? "The pilot enrollment and its MCP grants were removed."
      : "The account's MCP grants were revoked.";
  });
}
