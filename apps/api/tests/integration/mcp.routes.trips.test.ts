import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "@/config/env.js";
import { members, trips } from "@/db/schema/index.js";
import { buildTestApp } from "../helpers.js";
import { callMcpTool, createMcpTestAccount, MCP_TEST_ORIGIN } from "../mcp-helpers.js";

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

beforeAll(async () => {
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
      trip: { organizers: [{ id: organizer.user.id, displayName: organizer.user.displayName }] },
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
