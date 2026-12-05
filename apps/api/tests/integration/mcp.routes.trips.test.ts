import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "@/config/env.js";
import { members, trips, users } from "@/db/schema/index.js";
import { buildTestApp } from "../helpers.js";
import { callMcpTool, createMcpTestAccount, issueMcpTestToken, MCP_TEST_ORIGIN } from "../mcp-helpers.js";
import { REVIEWER_DEMO_PHONE, REVIEWER_DEMO_USER_ID } from "@/services/phone-auth.js";
import { REVIEWER_DEMO_TRIP_ID, seedReviewerDemo } from "../../scripts/seed-reviewer-demo.mts";
import { acquireReviewerDemoTestLock } from "../reviewer-demo-lock.js";

const frontend = "http://localhost:8081";
const originalEnv = { ...env };
const exampleTrip = { name: "Birthday Weekend", destination: "Portland", timezone: "UTC" };

type Account = Awaited<ReturnType<typeof createMcpTestAccount>>;
interface ToolResponse<Data = Record<string, unknown>> {
  result: {
    isError?: boolean;
    structuredContent: Data;
    content: { type: string; text: string }[];
  };
}

let app: FastifyInstance;
let organizer: Account;
let member: Account;
let stranger: Account;
let releaseReviewerDemoTestLock: (() => Promise<void>) | undefined;

beforeAll(async () => {
  releaseReviewerDemoTestLock = await acquireReviewerDemoTestLock();
  env.MCP_ENABLED = true;
  env.MCP_PUBLIC_ORIGIN = MCP_TEST_ORIGIN;
  env.FRONTEND_URL = frontend;
  app = await buildTestApp();
  organizer = await createMcpTestAccount(app);
  member = await createMcpTestAccount(app);
  stranger = await createMcpTestAccount(app);
});

afterAll(async () => {
  await app?.close();
  await releaseReviewerDemoTestLock?.();
  Object.assign(env, originalEnv);
});

async function seedTrip(account: Account, overrides = {}) {
  return app.tripService.createTrip(account.user.id, {
    ...exampleTrip,
    allowMembersToAddEvents: true,
    showAllMembers: false,
    ...overrides,
  });
}

describe("MCP trip tools", () => {
  it("uses the seeded demo user for ordinary MCP CRUD and app links", async () => {
    let demoSeeded = false;
    let createdTripId: string | undefined;
    try {
      await seedReviewerDemo(app.db);
      demoSeeded = true;
      const { token } = await issueMcpTestToken(app, REVIEWER_DEMO_USER_ID);

      const listed = await callMcpTool(app, token, "list_trips");
      const fixtureTrip = listed.json<ToolResponse<{ trips: { id: string; url: string }[] }>>().result.structuredContent.trips.find(({ id }) => id === REVIEWER_DEMO_TRIP_ID);
      expect(fixtureTrip).toMatchObject({
        id: REVIEWER_DEMO_TRIP_ID,
        url: `${frontend}/trips/detail?id=${REVIEWER_DEMO_TRIP_ID}`,
      });

      const created = await callMcpTool(app, token, "create_trip", {
        name: "Demo account MCP CRUD",
        destination: "Portland, Maine",
        timezone: "America/New_York",
        startDate: "2032-08-01",
        endDate: "2032-08-04",
        allowMembersToAddEvents: true,
      });
      const trip = created.json<ToolResponse<{ trip: { id: string; url: string; createdBy?: string } }>>().result.structuredContent.trip;
      createdTripId = trip.id;
      expect(trip.url).toBe(`${frontend}/trips/detail?id=${trip.id}`);
      expect(trip).not.toHaveProperty("createdBy");
      const [storedTrip] = await app.db.select().from(trips).where(eq(trips.id, trip.id));
      expect(storedTrip?.createdBy).toBe(REVIEWER_DEMO_USER_ID);

      const eventResponse = await callMcpTool(app, token, "create_trip_event", {
        tripId: trip.id,
        event: {
          name: "Demo waterfront walk",
          eventType: "outdoors",
          startTime: "2032-08-02T15:00:00.000Z",
          location: "Portland Waterfront",
        },
      });
      const event = eventResponse.json<ToolResponse<{ event: { id: string; createdBy?: string; createdAt?: string; deletedAt?: string } }>>().result.structuredContent.event;
      expect(event).not.toHaveProperty("createdBy");
      expect(event).not.toHaveProperty("createdAt");
      expect(event).not.toHaveProperty("deletedAt");
      expect(eventResponse.json<ToolResponse>().result.isError).toBeUndefined();

      const stayResponse = await callMcpTool(app, token, "create_trip_stay", {
        tripId: trip.id,
        stay: { name: "Demo Old Port stay", address: "Portland, ME" },
      });
      const stay = stayResponse.json<ToolResponse<{ stay: { id: string; createdBy?: string; createdAt?: string; deletedAt?: string } }>>().result.structuredContent.stay;
      expect(stay).not.toHaveProperty("createdBy");
      expect(stay).not.toHaveProperty("createdAt");
      expect(stay).not.toHaveProperty("deletedAt");
      expect(stayResponse.json<ToolResponse>().result.isError).toBeUndefined();

      const [member] = await app.db
        .select({ id: members.id })
        .from(members)
        .where(eq(members.tripId, trip.id));
      expect(member).toBeDefined();
      const travelResponse = await callMcpTool(app, token, "create_trip_travel", {
        tripId: trip.id,
        travel: {
          travelType: "arrival",
          transportMode: "train",
          departureLocation: "Boston, MA",
          arrivalLocation: "Portland, ME",
          arrivalTime: "2032-08-02T15:00:00.000Z",
        },
      });
      expect(travelResponse.json<ToolResponse<{ travel: { tripId: string; memberId: string } }>>().result.structuredContent.travel).toMatchObject({
        tripId: trip.id,
        memberId: member!.id,
      });

      const placeResponse = await callMcpTool(app, token, "save_trip_place", {
        tripId: trip.id,
        place: { name: "Demo East End Beach", address: "Eastern Promenade, Portland, ME", placeType: "outdoors" },
      });
      const place = placeResponse.json<ToolResponse<{ place: { id: string; createdBy?: string } }>>().result.structuredContent.place;
      expect(place).not.toHaveProperty("createdBy");
      const pinned = await callMcpTool(app, token, "pin_trip_place", { placeId: place.id, pinned: true });
      expect(pinned.json<ToolResponse>().result.isError).toBeUndefined();
      expect((await callMcpTool(app, token, "list_trip_places", { tripId: trip.id })).body).toContain(place.id);

      const invitation = await callMcpTool(app, token, "preview_trip_invitation", {
        tripId: trip.id,
        phoneNumbers: ["+15551234567"],
      });
      const invitationProposal = invitation.json<ToolResponse<{ proposal: { id: string; url: string } }>>().result.structuredContent.proposal;
      expect(invitationProposal.url).toBe(`${frontend}/mcp/approval?id=${invitationProposal.id}`);

      const appSession = app.jwt.sign({ sub: REVIEWER_DEMO_USER_ID });
      const appTrip = await app.inject({
        method: "GET",
        url: `/api/trips/${trip.id}`,
        headers: { authorization: `Bearer ${appSession}` },
      });
      expect(appTrip.statusCode).toBe(200);
      expect(appTrip.json()).toMatchObject({ trip: { id: trip.id }, isOrganizer: true });
    } finally {
      if (createdTripId) await app.db.delete(trips).where(eq(trips.id, createdTripId));
      if (demoSeeded) {
        await app.db.delete(trips).where(eq(trips.id, REVIEWER_DEMO_TRIP_ID));
        await app.db
          .update(users)
          .set({
            phoneNumber: REVIEWER_DEMO_PHONE,
            displayName: "Journiful Demo",
            role: "user",
            status: "active",
            deletedAt: null,
          })
          .where(eq(users.id, REVIEWER_DEMO_USER_ID));
      }
    }
  });

  it("searches accessible trips by name or destination before paginating and keeps duplicate names distinct", async () => {
    const first = await seedTrip(organizer, { name: "100% Alps", startDate: "2031-01-01" });
    const second = await seedTrip(organizer, { name: "100% Alps", startDate: "2031-01-02" });
    const third = await seedTrip(organizer, { destination: "100% Alps", startDate: "2031-01-03" });
    const canceled = await seedTrip(organizer, { name: "100% Alps" });
    await app.db.update(trips).set({ cancelled: true }).where(eq(trips.id, canceled.id));
    await seedTrip(stranger, { name: "100% Alps" });
    await seedTrip(organizer, { name: "100X Alps", startDate: "2030-01-01" });

    type List = { trips: { id: string; url: string }[]; nextCursor: string | null };
    const query = "100% alps";
    const firstPage = await callMcpTool(app, organizer.token, "list_trips", { query, limit: 1 });
    expect(firstPage.statusCode).toBe(200);
    const firstResult = firstPage.json<ToolResponse<List>>().result;
    expect(firstResult.isError).toBeUndefined();
    expect(firstResult.structuredContent.trips).toMatchObject([
      { id: first.id, url: `${frontend}/trips/detail?id=${first.id}` },
    ]);
    expect(firstResult.content[0]?.text).toContain(`/trips/detail?id=${first.id}`);
    expect(firstResult.structuredContent.nextCursor).toEqual(expect.any(String));

    const nextPage = await callMcpTool(app, organizer.token, "list_trips", {
      query,
      cursor: firstResult.structuredContent.nextCursor,
    });
    const nextResult = nextPage.json<ToolResponse<List>>().result.structuredContent;
    expect(nextResult.trips.map(({ id }) => id)).toEqual([second.id, third.id]);
    expect(nextResult.nextCursor).toBeNull();
  });

  it("shows preview and full trip data by current RSVP without exposing organizer phone numbers", async () => {
    const trip = await seedTrip(organizer, { description: "Bring a raincoat" });
    const [membership] = await app.db.insert(members).values({
      tripId: trip.id,
      userId: member.user.id,
      status: "maybe",
    }).returning();

    const preview = await callMcpTool(app, member.token, "get_trip", { tripId: trip.id });
    expect(preview.json<ToolResponse>().result.structuredContent).toMatchObject({
      trip: { id: trip.id, description: "Bring a raincoat", preferredTimezone: trip.preferredTimezone },
      isPreview: true,
      userRsvpStatus: "maybe",
      isOrganizer: false,
    });
    expect(preview.body).not.toContain("allowMembersToAddEvents");

    await app.db.update(members).set({ status: "going" }).where(eq(members.id, membership!.id));
    const full = await callMcpTool(app, member.token, "get_trip", { tripId: trip.id });
    expect(full.json<ToolResponse>().result.structuredContent).toMatchObject({
      trip: { id: trip.id, allowMembersToAddEvents: true },
      isPreview: false,
      userRsvpStatus: "going",
    });

    const organizerView = await callMcpTool(app, organizer.token, "get_trip", { tripId: trip.id });
    expect(organizerView.json<ToolResponse>().result.structuredContent).toMatchObject({
      trip: { organizers: [{ displayName: organizer.user.displayName }] },
      isOrganizer: true,
    });
    expect(organizerView.body).not.toContain(organizer.user.phoneNumber);
    expect(organizerView.body).not.toContain("phoneNumber");
  });

  it("creates a trip the ordinary app can read and patches only the supplied fields", async () => {
    const created = await callMcpTool(app, organizer.token, "create_trip", {
      ...exampleTrip,
      allowMembersToAddEvents: true,
      showAllMembers: true,
    });
    const createdResult = created.json<ToolResponse<{ trip: { id: string; url: string } }>>().result;
    expect(createdResult.isError).toBeUndefined();
    const tripId = createdResult.structuredContent.trip.id;
    expect(createdResult.structuredContent.trip.url).toBe(`${frontend}/trips/detail?id=${tripId}`);
    expect((await app.db.query.trips.findFirst({ where: eq(trips.id, tripId) }))?.showAllMembers).toBe(true);

    const updated = await callMcpTool(app, organizer.token, "update_trip", { tripId, name: "Updated Weekend" });
    expect(updated.json<ToolResponse>().result.structuredContent).toMatchObject({
      trip: { id: tripId, name: "Updated Weekend", allowMembersToAddEvents: true },
    });

    const appSession = app.jwt.sign({ sub: organizer.user.id });
    const restView = await app.inject({
      method: "GET",
      url: `/api/trips/${tripId}`,
      headers: { authorization: `Bearer ${appSession}` },
    });
    expect(restView.statusCode).toBe(200);
    expect(restView.json()).toMatchObject({
      trip: { id: tripId, name: "Updated Weekend", allowMembersToAddEvents: true },
      isOrganizer: true,
    });

    const dated = await seedTrip(organizer, { startDate: "2031-02-01", endDate: "2031-02-05" });
    const invalidUpdate = await callMcpTool(app, organizer.token, "update_trip", {
      tripId: dated.id,
      startDate: "2031-02-01",
      endDate: "2031-01-31",
    });
    expect(invalidUpdate.json<ToolResponse>().result.isError).toBe(true);
    expect((await app.db.query.trips.findFirst({ where: eq(trips.id, dated.id) }))?.endDate).toBe("2031-02-05");
  });

  it("lets a newly signed-up account start with its own data and enforces read and write scopes", async () => {
    const fresh = await createMcpTestAccount(app);
    const empty = await callMcpTool(app, fresh.token, "list_trips");
    expect(empty.json<ToolResponse<{ trips: unknown[] }>>().result.structuredContent.trips).toEqual([]);

    const created = await callMcpTool(app, fresh.token, "create_trip", {
      ...exampleTrip,
      name: `Fresh account ${fresh.user.id}`,
    });
    expect(created.json<ToolResponse<{ trip: { id: string } }>>().result.structuredContent.trip.id).toEqual(expect.any(String));

    const readOnly = await createMcpTestAccount(app, "journiful:read");
    const deniedWrite = await callMcpTool(app, readOnly.token, "create_trip", {
      ...exampleTrip,
      name: `Read only ${readOnly.user.id}`,
    });
    expect(deniedWrite.statusCode).toBe(403);
    expect(deniedWrite.headers["www-authenticate"]).toContain('scope="journiful:write"');
    expect(deniedWrite.body).not.toContain(`Read only ${readOnly.user.id}`);
  });

  it("rejects embedded organizer grants and invalid dates on create", async () => {
    const name = `Invalid MCP trip ${organizer.user.id}`;
    for (const input of [
      { coOrganizerPhones: [stranger.user.phoneNumber] },
      { startDate: "2031-02-01", endDate: "2031-01-01" },
    ]) {
      const response = await callMcpTool(app, organizer.token, "create_trip", { ...exampleTrip, name, ...input });
      expect(response.json<ToolResponse>().result.isError).toBe(true);
    }
    expect(await app.db.query.trips.findFirst({ where: eq(trips.name, name) })).toBeUndefined();
  });

  it("denies nonmembers and canceled trips identically and reserves updates for organizers", async () => {
    const trip = await seedTrip(organizer);
    await app.db.insert(members).values({ tripId: trip.id, userId: member.user.id, status: "going" });
    const hiddenView = await callMcpTool(app, stranger.token, "get_trip", { tripId: trip.id });
    const hiddenUpdate = await callMcpTool(app, stranger.token, "update_trip", { tripId: trip.id, name: "Changed" });
    expect(hiddenView.json<ToolResponse>().result.structuredContent).toMatchObject({ error: { code: "TRIP_NOT_FOUND" } });
    expect(hiddenUpdate.json<ToolResponse>().result.structuredContent).toEqual(hiddenView.json<ToolResponse>().result.structuredContent);

    const memberUpdate = await callMcpTool(app, member.token, "update_trip", { tripId: trip.id, name: "Changed" });
    expect(memberUpdate.json<ToolResponse>().result.structuredContent).toMatchObject({ error: { code: "PERMISSION_DENIED" } });

    await app.db.update(trips).set({ cancelled: true }).where(eq(trips.id, trip.id));
    const canceledView = await callMcpTool(app, organizer.token, "get_trip", { tripId: trip.id });
    const canceledUpdate = await callMcpTool(app, organizer.token, "update_trip", { tripId: trip.id, name: "Changed" });
    expect(canceledView.json<ToolResponse>().result.structuredContent).toEqual(hiddenView.json<ToolResponse>().result.structuredContent);
    expect(canceledUpdate.json<ToolResponse>().result.structuredContent).toEqual(hiddenView.json<ToolResponse>().result.structuredContent);
  });
});
