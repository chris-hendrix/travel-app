import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { FastifyInstance } from "fastify";
import type { AppDatabase, AppTransaction } from "@/types/index.js";
import { env } from "@/config/env.js";
import { members, mcpOAuthBrowserStates, mcpOAuthRecords, mcpReviewerMetadata, mcpWriteProposals, trips, users } from "@/db/schema/index.js";
import { createReviewerSession, reviewerSessionCookie } from "@/mcp/reviewer-auth.js";
import { createMcpProposal } from "@/mcp/proposal-tools.js";
import { purgeMcpDatabases } from "@/mcp/purge-expired-data.js";
import { createReviewerServices } from "@/mcp/reviewer-runtime.js";
import { createReviewerFixtureIds, REVIEWER_FIXTURE_IDS, seedReviewerDemoFixture } from "@/mcp/reviewer-fixtures.js";
import { buildTestApp } from "../helpers.js";
import { callMcpTool, createMcpTestAccount, MCP_TEST_ORIGIN } from "../mcp-helpers.js";
import { testPool } from "../setup.js";
import * as schema from "@/db/schema/index.js";
import * as relations from "@/db/schema/relations.js";

const originalEnv = { ...env };
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const demoDatabaseName = `mcp_route_demo_${suffix}`;
const demoUserId = REVIEWER_FIXTURE_IDS.reviewer;
const demoTripIds = createReviewerFixtureIds();
demoTripIds.reviewer = demoUserId;
const reviewerPassword = "Journiful-reviewer-password-for-test-2026!";
const reviewerPasswordSalt = randomBytes(16);
const reviewerPasswordHash = `scrypt$32768$8$3$${reviewerPasswordSalt.toString("hex")}$${scryptSync(
  reviewerPassword,
  reviewerPasswordSalt,
  32,
  { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
).toString("hex")}`;
const reviewerClientId = `journiful-reviewer-test-${suffix}`;
const reviewerRedirectUri = "http://127.0.0.1:8081/test-oauth-callback";

let app: FastifyInstance;
let demoPool: Pool;
let demoDb: NodePgDatabase<typeof schema & typeof relations>;
let demoTripId: string;
let reviewerToken: string;
let reviewerGrantId: string;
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
  env.MCP_REVIEWER_PASSWORD_HASH = reviewerPasswordHash;
  env.MCP_REVIEWER_DATABASE_URL = demoDatabaseUrl();
  env.MCP_REVIEWER_MIGRATION_URL = "";
  env.MCP_REVIEWER_OAUTH_CLIENT_ID = reviewerClientId;
  env.MCP_REVIEWER_OAUTH_REDIRECT_URI = reviewerRedirectUri;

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
    phoneNumber: "demo:reviewer-account",
    displayName: "Journiful Reviewer",
    timezone: "UTC",
    status: "active",
    deletedAt: null,
  }).onConflictDoUpdate({
    target: users.id,
    set: {
      phoneNumber: "demo:reviewer-account",
      displayName: "Journiful Reviewer",
      timezone: "UTC",
      status: "active",
      deletedAt: null,
    },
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
  const client = await app.mcpOAuth!.provider.Client.find(reviewerClientId);
  if (!client) throw new Error("The configured reviewer OAuth client was not registered.");
  const grant = new app.mcpOAuth!.provider.Grant({ accountId: demoUserId, clientId: reviewerClientId });
  grant.addResourceScope(app.mcpOAuth!.resource, "journiful:read journiful:write");
  reviewerGrantId = await grant.save();
  reviewerToken = await new app.mcpOAuth!.provider.AccessToken({
    accountId: demoUserId,
    client,
    grantId: reviewerGrantId,
    gty: "authorization_code",
    aud: app.mcpOAuth!.resource,
    scope: "journiful:read journiful:write",
  }).save();
}, 30_000);

async function issueAnotherReviewerToken(scope = "journiful:read journiful:write") {
  const oauth = app.mcpOAuth!;
  const client = await oauth.provider.Client.find(reviewerClientId);
  if (!client) throw new Error("The configured reviewer OAuth client was not registered.");
  const grant = new oauth.provider.Grant({ accountId: demoUserId, clientId: reviewerClientId });
  grant.addResourceScope(oauth.resource, scope);
  const grantId = await grant.save();
  const token = await new oauth.provider.AccessToken({
    accountId: demoUserId,
    client,
    grantId,
    gty: "authorization_code",
    aud: oauth.resource,
    scope,
  }).save();
  return { token, grantId };
}

async function reviewerBrowserSession() {
  return createReviewerSession(
    demoUserId,
    app.mcpReviewerConfig.revision!,
    app.config.JWT_SECRET,
  );
}

afterAll(async () => {
  if (app) {
    await app.db.delete(mcpOAuthBrowserStates).where(eq(mcpOAuthBrowserStates.userId, demoUserId));
    await app.db.delete(trips).where(eq(trips.id, liveDuplicateTripId));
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
    expect(reviewerTrip.json().result.structuredContent.trip.url).toContain(`/mcp/demo-trip?id=${demoTripId}`);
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

  it("serves demo trip and approval data only to the live reviewer session", async () => {
    const session = await reviewerBrowserSession();
    const cookie = `${reviewerSessionCookie.name}=${session}`;
    const tripUrl = `/api/mcp/reviewer/trips/${demoTripId}`;
    const unauthenticated = await app.inject({
      method: "GET",
      url: tripUrl,
      headers: { origin: "http://localhost:8081" },
    });
    expect(unauthenticated.statusCode).toBe(401);

    const ordinary = await createMcpTestAccount(app);
    const ordinaryJwt = await app.jwt.sign({ sub: ordinary.user.id });
    const ordinaryResponse = await app.inject({
      method: "GET",
      url: tripUrl,
      headers: { origin: "http://localhost:8081", authorization: `Bearer ${ordinaryJwt}` },
    });
    expect(ordinaryResponse.statusCode).toBe(401);

    const wrongOrigin = await app.inject({
      method: "GET",
      url: tripUrl,
      headers: { origin: "https://attacker.example", cookie },
    });
    expect(wrongOrigin.statusCode).toBe(403);

    const trip = await app.inject({
      method: "GET",
      url: tripUrl,
      headers: { origin: "http://localhost:8081", cookie },
    });
    expect(trip.statusCode, trip.body).toBe(200);
    expect(trip.json().trip.name).toBe("Portside Weekend");
    expect(trip.json().trip.events.length).toBeGreaterThan(0);
    expect(trip.json().trip.accommodations.length).toBeGreaterThan(0);
    expect(trip.json().trip.travel.length).toBeGreaterThan(0);
    expect(trip.json().trip.savedPlaces.length).toBeGreaterThan(0);

    const activeRevision = app.mcpReviewerConfig.revision;
    app.mcpReviewerConfig.revision = "rotated-reviewer-revision";
    const staleSession = await app.inject({
      method: "GET",
      url: tripUrl,
      headers: { origin: "http://localhost:8081", cookie },
    });
    expect(staleSession.statusCode).toBe(401);
    app.mcpReviewerConfig.revision = activeRevision;
  });

  it("binds browser approval and MCP apply/replay to the same fresh write grant", async () => {
    const session = await reviewerBrowserSession();
    const cookie = `${reviewerSessionCookie.name}=${session}`;
    const response = await callMcpTool(app, reviewerToken, "preview_reservation_import", {
      kind: "event",
      tripId: demoTripId,
      event: { name: "Grant-bound demo event", eventType: "travel", startTime: "2032-07-03T13:00:00.000Z" },
    });
    expect(response.json().result.isError).toBeUndefined();
    const proposal = response.json().result.structuredContent.proposal;
    const proposalId = proposal.id as string;
    expect(proposal.url).toContain("/mcp/demo-approval?id=");
    const stored = await demoDb.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, proposalId) });
    expect(stored?.oauthGrantId).toBe(reviewerGrantId);
    expect(stored?.reviewerRevision).toBe(app.mcpReviewerConfig.revision);

    const approvalPath = `/api/mcp/reviewer/approvals/${proposalId}`;
    const preview = await app.inject({
      method: "GET",
      url: approvalPath,
      headers: { origin: "http://localhost:8081", cookie },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().proposal.summary).toContain("Add this event reservation");

    const blockedDecision = await app.inject({
      method: "POST",
      url: `${approvalPath}/decision`,
      headers: { origin: "http://localhost:8081", cookie },
      payload: { decision: "approve" },
    });
    expect(blockedDecision.statusCode).toBe(403);
    const decision = await app.inject({
      method: "POST",
      url: `${approvalPath}/decision`,
      headers: { origin: "http://localhost:8081", cookie, "x-journiful-approval": "1" },
      payload: { decision: "approve" },
    });
    expect(decision.statusCode, decision.body).toBe(200);

    const applied = await callMcpTool(app, reviewerToken, "apply_mcp_approval", { proposalId });
    expect(applied.json().result.isError).toBeUndefined();
    const replay = await callMcpTool(app, reviewerToken, "apply_mcp_approval", { proposalId });
    expect(replay.json().result.isError).toBeUndefined();
    const anotherGrant = await issueAnotherReviewerToken();
    const wrongGrantReplay = await callMcpTool(app, anotherGrant.token, "apply_mcp_approval", { proposalId });
    expect(wrongGrantReplay.json().result.structuredContent.error.code).toBe("MCP_CONNECTION_REVOKED");
  });

  it("allows a demo write that completed after its fresh grant check", async () => {
    const raceGrant = await issueAnotherReviewerToken();
    const interposingControlDb = {
      transaction: async <T>(callback: (tx: AppTransaction) => Promise<T>): Promise<T> => {
        const binding = await app.db.transaction(callback);
        await app.db.delete(mcpOAuthRecords).where(and(
          eq(mcpOAuthRecords.issuer, app.mcpOAuth!.issuer),
          or(
            eq(mcpOAuthRecords.key, raceGrant.grantId),
            eq(mcpOAuthRecords.grantId, raceGrant.grantId),
          ),
        ));
        return binding;
      },
    } as unknown as AppDatabase;
    const proposal = await createMcpProposal({
      db: demoDb,
      controlDb: interposingControlDb,
      config: { FRONTEND_URL: "http://localhost:8081" },
      isReviewer: true,
      reviewerRevision: app.mcpReviewerConfig.revision,
      reviewerClientId,
      mcpOAuth: { issuer: app.mcpOAuth!.issuer },
    }, demoUserId, raceGrant.grantId, demoTripId, "import_event", {
      summary: "Grant was valid at check time",
      details: {},
      data: {},
    });
    const stored = await demoDb.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, proposal.id) });
    expect(stored?.status).toBe("pending");
    expect(stored?.oauthGrantId).toBe(raceGrant.grantId);
    expect(stored?.reviewerRevision).toBe(app.mcpReviewerConfig.revision);
    expect(await app.db.query.mcpOAuthRecords.findFirst({ where: and(
      eq(mcpOAuthRecords.issuer, app.mcpOAuth!.issuer),
      eq(mcpOAuthRecords.model, "Grant"),
      eq(mcpOAuthRecords.key, raceGrant.grantId),
    ) })).toBeUndefined();
  });

  it("rejects read-only and revoked reviewer grants at browser approval", async () => {
    const session = await reviewerBrowserSession();
    const cookie = `${reviewerSessionCookie.name}=${session}`;
    const readOnly = await issueAnotherReviewerToken("journiful:read");
    const [readOnlyProposal] = await demoDb.insert(mcpWriteProposals).values({
      actorId: demoUserId,
      tripId: demoTripId,
      kind: "import_event",
      payload: { summary: "Read-only proposal", details: {}, data: {} },
      oauthGrantId: readOnly.grantId,
      reviewerRevision: app.mcpReviewerConfig.revision,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    }).returning({ id: mcpWriteProposals.id });
    const readOnlyResponse = await app.inject({
      method: "GET",
      url: `/api/mcp/reviewer/approvals/${readOnlyProposal!.id}`,
      headers: { origin: "http://localhost:8081", cookie },
    });
    expect(readOnlyResponse.statusCode).toBe(401);

    const revokedProposalId = (await callMcpTool(app, reviewerToken, "preview_reservation_import", {
      kind: "event",
      tripId: demoTripId,
      event: { name: "Revoked before decision", eventType: "travel", startTime: "2032-07-04T13:00:00.000Z" },
    })).json().result.structuredContent.proposal.id as string;
    await app.db.delete(mcpOAuthRecords).where(and(
      eq(mcpOAuthRecords.issuer, app.mcpOAuth!.issuer),
      or(
        eq(mcpOAuthRecords.key, reviewerGrantId),
        eq(mcpOAuthRecords.grantId, reviewerGrantId),
      ),
    ));
    const revokedDecision = await app.inject({
      method: "POST",
      url: `/api/mcp/reviewer/approvals/${revokedProposalId}/decision`,
      headers: { origin: "http://localhost:8081", cookie, "x-journiful-approval": "1" },
      payload: { decision: "approve" },
    });
    expect(revokedDecision.statusCode).toBe(401);
    expect((await demoDb.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, revokedProposalId) }))?.status)
      .toBe("pending");
  });

  it("uses a single-use server return state for sign-in from an allowed demo link", async () => {
    const unsafeStart = await app.inject({
      method: "POST",
      url: "/api/mcp/reviewer/session/start",
      headers: { origin: "http://localhost:8081" },
      payload: { returnTo: "https://attacker.example/steal" },
    });
    expect(unsafeStart.statusCode).toBe(400);

    const start = await app.inject({
      method: "POST",
      url: "/api/mcp/reviewer/session/start",
      headers: { origin: "http://localhost:8081" },
      payload: { returnTo: `/mcp/demo-trip?id=${demoTripId}` },
    });
    expect(start.statusCode, start.body).toBe(200);
    const { state, csrf } = start.json<{ state: string; csrf: string }>();
    expect(await app.db.query.mcpOAuthBrowserStates.findFirst({ where: eq(mcpOAuthBrowserStates.uid, state) })).toBeDefined();

    const signedIn = await app.inject({
      method: "POST",
      url: "/api/mcp/reviewer/session",
      headers: { origin: "http://localhost:8081" },
      payload: { password: reviewerPassword, state, csrf },
    });
    expect(signedIn.statusCode, signedIn.body).toBe(200);
    expect(signedIn.json().returnTo).toBe(`/mcp/demo-trip?id=${demoTripId}`);
    const cookie = signedIn.cookies.find((value) => value.name === reviewerSessionCookie.name);
    expect(cookie).toMatchObject({ path: "/api/mcp/reviewer", httpOnly: true, sameSite: "Lax" });
    expect(await app.db.query.mcpOAuthBrowserStates.findFirst({ where: eq(mcpOAuthBrowserStates.uid, state) })).toBeUndefined();

    const replay = await app.inject({
      method: "POST",
      url: "/api/mcp/reviewer/session",
      headers: { origin: "http://localhost:8081" },
      payload: { password: reviewerPassword, state, csrf },
    });
    expect(replay.statusCode).toBe(400);

    const listStart = await app.inject({
      method: "POST",
      url: "/api/mcp/reviewer/session/start",
      headers: { origin: "http://localhost:8081" },
      payload: { returnTo: "/mcp/demo-trip" },
    });
    expect(listStart.statusCode, listStart.body).toBe(200);
    const listState = listStart.json<{ state: string; csrf: string }>();
    const listSignIn = await app.inject({
      method: "POST",
      url: "/api/mcp/reviewer/session",
      headers: { origin: "http://localhost:8081" },
      payload: { password: reviewerPassword, ...listState },
    });
    expect(listSignIn.statusCode, listSignIn.body).toBe(200);
    expect(listSignIn.json().returnTo).toBe("/mcp/demo-trip");
  });

  it("purges expired reviewer and control proposals when reviewer login is disabled", async () => {
    const now = new Date("2000-01-02T00:00:00.000Z");
    const expiredAt = new Date("1999-12-31T00:00:00.000Z");
    const liveAt = new Date("2000-01-03T00:00:00.000Z");
    const controlExpiredId = randomUUID();
    const controlActiveId = randomUUID();
    const reviewerExpiredId = randomUUID();

    await app.db.insert(mcpWriteProposals).values([
      { id: controlExpiredId, actorId: demoUserId, tripId: liveDuplicateTripId, kind: "import_event", payload: { phone: "+12145550123" }, expiresAt: expiredAt },
      { id: controlActiveId, actorId: demoUserId, tripId: liveDuplicateTripId, kind: "import_event", payload: { name: "Keep live proposal" }, expiresAt: liveAt },
    ]);
    await demoDb.insert(mcpWriteProposals).values({
      id: reviewerExpiredId,
      actorId: demoUserId,
      tripId: demoTripId,
      kind: "import_event",
      payload: { reservation: "private reviewer data" },
      expiresAt: expiredAt,
    });

    const wasEnabled = app.mcpReviewerConfig.enabled;
    app.mcpReviewerConfig.enabled = false;
    const result = await purgeMcpDatabases(app.db, app.mcpReviewerRuntime?.db, now);
    app.mcpReviewerConfig.enabled = wasEnabled;

    expect(result.reviewer?.deletedProposals).toBeGreaterThanOrEqual(1);
    expect(await app.db.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, controlExpiredId) })).toBeUndefined();
    expect(await app.db.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, controlActiveId) })).toBeDefined();
    expect(await demoDb.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, reviewerExpiredId) })).toBeUndefined();
  });
});
