import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { env } from "@/config/env.js";
import { members, mcpReviewerMetadata, mcpWriteProposals, trips, users } from "@/db/schema/index.js";
import { createReviewerServices } from "@/mcp/reviewer-runtime.js";
import { createReviewerFixtureIds, REVIEWER_FIXTURE_IDS, seedReviewerDemoFixture } from "@/mcp/reviewer-fixtures.js";
import { buildTestApp } from "../helpers.js";
import { callMcpTool, createMcpTestAccount, issueMcpTestToken, MCP_TEST_ORIGIN } from "../mcp-helpers.js";
import { testPool } from "../setup.js";
import * as schema from "@/db/schema/index.js";
import * as relations from "@/db/schema/relations.js";

const originalEnv = { ...env };
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const demoDatabaseName = `mcp_route_demo_${suffix}`;
const demoUserId = REVIEWER_FIXTURE_IDS.reviewer;
const demoTripIds = createReviewerFixtureIds();
demoTripIds.reviewer = demoUserId;

let app: FastifyInstance;
let demoPool: Pool;
let demoDb: NodePgDatabase<typeof schema & typeof relations>;
let demoTripId: string;
let reviewerToken: string;
let liveDuplicateTripId: string;

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function demoDatabaseUrl(): string {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${demoDatabaseName}`;
  return url.toString();
}

beforeAll(async () => {
  env.MCP_ENABLED = true;
  env.MCP_PUBLIC_ORIGIN = MCP_TEST_ORIGIN;
  env.FRONTEND_URL = "http://localhost:8081";

  const owner = await testPool.query<{ username: string }>("SELECT current_user AS username");
  const ownerName = owner.rows[0]?.username;
  if (!ownerName) throw new Error("Could not identify the test database owner");
  await testPool.query(`CREATE DATABASE ${quoteIdentifier(demoDatabaseName)} OWNER ${quoteIdentifier(ownerName)}`);
  demoPool = new Pool({ connectionString: demoDatabaseUrl(), max: 4 });
  await migrate(drizzle(demoPool, { schema: { ...schema, ...relations } }), {
    migrationsFolder: "./src/db/migrations",
  });
  demoDb = drizzle(demoPool, { schema: { ...schema, ...relations } });
  await demoDb.insert(mcpReviewerMetadata).values({
    id: "reviewer",
    marker: "journiful-mcp-reviewer-v1",
  });
  const fixture = await seedReviewerDemoFixture(demoDb, demoTripIds);
  demoTripId = fixture.tripId;

  app = await buildTestApp();
  await app.db.insert(users).values({
    id: demoUserId,
    phoneNumber: `demo:route:${suffix}`,
    displayName: "Journiful Reviewer",
    timezone: "UTC",
  });
  liveDuplicateTripId = fixture.tripId;
  await app.db.insert(trips).values({
    id: liveDuplicateTripId,
    name: "Live duplicate must stay hidden",
    destination: "Live only",
    preferredTimezone: "UTC",
    createdBy: demoUserId,
  });
  await app.db.insert(members).values({
    tripId: liveDuplicateTripId,
    userId: demoUserId,
    status: "going",
    isOrganizer: true,
  });

  app.mcpReviewerRuntime = {
    available: true,
    db: demoDb,
    services: createReviewerServices(demoDb),
    close: async () => demoPool.end(),
  };
  reviewerToken = (await issueMcpTestToken(app, demoUserId)).token;
}, 30_000);

afterAll(async () => {
  if (app) {
    await app.db.delete(trips).where(eq(trips.id, liveDuplicateTripId));
    await app.db.delete(users).where(eq(users.id, demoUserId));
    await app.close();
  }
  await demoPool?.end().catch(() => undefined);
  await testPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(demoDatabaseName)} WITH (FORCE)`);
  Object.assign(env, originalEnv);
});

describe("MCP reviewer runtime routing", () => {
  it("routes reads, child writes, and proposals to demo storage only", async () => {
    const reviewerTrip = await callMcpTool(app, reviewerToken, "get_trip", { tripId: demoTripId });
    expect(reviewerTrip.json().result.structuredContent.trip.name).toBe("Portside Weekend");
    expect((await app.db.query.trips.findFirst({ where: eq(trips.id, liveDuplicateTripId) }))?.name)
      .toBe("Live duplicate must stay hidden");

    const childWrite = await callMcpTool(app, reviewerToken, "create_trip_event", {
      tripId: demoTripId,
      event: {
        name: "Reviewer demo event",
        eventType: "travel",
        startTime: "2032-07-01T13:00:00.000Z",
        location: "Portland waterfront",
      },
    });
    expect(childWrite.json().result.isError).toBeUndefined();
    const [liveEvent] = await app.db.select().from(schema.events).where(eq(schema.events.name, "Reviewer demo event")).limit(1);
    const [demoEvent] = await demoDb.select().from(schema.events).where(eq(schema.events.name, "Reviewer demo event")).limit(1);
    expect(liveEvent).toBeUndefined();
    expect(demoEvent?.tripId).toBe(demoTripId);

    const proposal = await callMcpTool(app, reviewerToken, "preview_reservation_import", {
      kind: "event",
      tripId: demoTripId,
      event: { name: "Reviewer reservation", eventType: "travel", startTime: "2032-07-02T13:00:00.000Z" },
    });
    expect(proposal.json().result.isError).toBeUndefined();
    const proposalId = proposal.json().result.structuredContent.proposal.id as string;
    expect(await demoDb.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, proposalId) })).toBeDefined();
    expect(await app.db.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, proposalId) })).toBeUndefined();

    const arbitraryPhone = await callMcpTool(app, reviewerToken, "preview_trip_invitation", {
      tripId: demoTripId,
      phoneNumbers: ["+12145550123"],
    });
    expect(arbitraryPhone.json().result.structuredContent.error.code)
      .toBe("REVIEWER_INVITES_REQUIRE_MUTUALS");
  });

  it("does not expose demo records to ordinary MCP accounts", async () => {
    const ordinary = await createMcpTestAccount(app);
    const response = await callMcpTool(app, ordinary.token, "get_trip", { tripId: demoTripId });
    expect(response.json().result.structuredContent.error.code).toBe("TRIP_NOT_FOUND");
  });
});
