import { eq, inArray } from "drizzle-orm";
import { expect, it } from "vitest";
import { db } from "@/config/database.js";
import { mcpOAuthBrowserStates, mcpOAuthRecords, mcpWriteProposals, users } from "@/db/schema/index.js";
import { purgeExpiredMcpData } from "@/mcp/purge-expired-data.js";
import { generateUniquePhone } from "../test-utils.js";

it("purges expired MCP data and keeps only the identifiers needed to replay an older approval", async () => {
  const phoneNumber = generateUniquePhone();
  const [actor] = await db.insert(users).values({ phoneNumber, displayName: "Retention tester" }).returning();
  const actorId = actor!.id;
  // Use a historical clock so this global purge fixture cannot consume or
  // delete proposals created by other tests running against the shared DB.
  const now = new Date("2000-01-02T00:00:00.000Z");
  const expired = new Date("1999-12-31T00:00:00.000Z");
  const active = new Date("2000-01-03T00:00:00.000Z");
  const tooOld = new Date("1990-01-01T00:00:00.000Z");
  const uidOld = `expired-${actorId}`;
  const uidActive = `active-${actorId}`;
  const outcome = { event: { id: actorId, description: "private reservation detail" } };

  try {
    await db.insert(mcpOAuthBrowserStates).values([
      { uid: uidOld, userId: actorId, phoneNumber, csrf: "fixture-csrf", expiresAt: expired },
      { uid: uidActive, userId: actorId, phoneNumber, csrf: "fixture-csrf", expiresAt: active },
    ]);
    await db.insert(mcpOAuthRecords).values({
      issuer: "https://mcp-test.journiful.app",
      model: "Interaction",
      key: uidOld,
      expiresAt: expired,
      userId: actorId,
      payload: {},
    });
    const [pending, legacy, oldCompletion] = await db.insert(mcpWriteProposals).values([
      { actorId, tripId: actorId, kind: "import_event", payload: { data: outcome }, expiresAt: expired, createdAt: expired },
      { actorId, tripId: actorId, kind: "import_event", status: "completed", payload: { details: outcome }, outcome, decidedAt: expired, expiresAt: expired, createdAt: expired },
      { actorId, tripId: actorId, kind: "import_event", status: "completed", payload: {}, outcome, decidedAt: tooOld, expiresAt: tooOld, createdAt: tooOld },
    ]).returning({ id: mcpWriteProposals.id });

    await purgeExpiredMcpData(db, now);

    const states = await db.select({ uid: mcpOAuthBrowserStates.uid }).from(mcpOAuthBrowserStates)
      .where(inArray(mcpOAuthBrowserStates.uid, [uidOld, uidActive]));
    expect(states).toEqual([{ uid: uidActive }]);
    expect(await db.query.mcpOAuthRecords.findFirst({ where: eq(mcpOAuthRecords.key, uidOld) })).toBeUndefined();
    const proposals = await db.select({ id: mcpWriteProposals.id, payload: mcpWriteProposals.payload, outcome: mcpWriteProposals.outcome })
      .from(mcpWriteProposals).where(inArray(mcpWriteProposals.id, [pending!.id, legacy!.id, oldCompletion!.id]));
    expect(proposals).toEqual([{ id: legacy!.id, payload: {}, outcome: { event: { id: actorId } } }]);
  } finally {
    await db.delete(users).where(eq(users.id, actorId));
  }
});
