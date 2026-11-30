import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "@/config/env.js";
import { invitations, members, mcpWriteProposals, rateLimitEntries, trips, userBlocks } from "@/db/schema/index.js";
import { InvitationService } from "@/services/invitation.service.js";
import { incrementRateLimitCounter } from "@/db/rate-limit-counter.js";
import { buildTestApp } from "../helpers.js";
import { callMcpTool, createMcpTestAccount, MCP_TEST_ORIGIN } from "../mcp-helpers.js";
import { generateUniquePhone } from "../test-utils.js";

type Account = Awaited<ReturnType<typeof createMcpTestAccount>>;
// MCP structured results are dynamic JSON; these assertions inspect several tool-specific shapes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolResponse = { result: { isError?: boolean; structuredContent: Record<string, any> } };
const originalEnv = { ...env };
const frontend = "http://localhost:8081";
let app: FastifyInstance;
let organizer: Account;
let member: Account;
let outsider: Account;

beforeAll(async () => {
  env.MCP_ENABLED = true;
  env.MCP_PUBLIC_ORIGIN = MCP_TEST_ORIGIN;
  env.FRONTEND_URL = "http://localhost:8081";
  app = await buildTestApp();
  organizer = await createMcpTestAccount(app);
  member = await createMcpTestAccount(app);
  outsider = await createMcpTestAccount(app);
});

afterAll(async () => {
  await app?.close();
  Object.assign(env, originalEnv);
});

async function seedTrip() {
  const trip = await app.tripService.createTrip(organizer.user.id, {
    name: `MCP itinerary ${randomUUID()}`,
    destination: "Lisbon",
    timezone: "Europe/Lisbon",
    allowMembersToAddEvents: true,
  });
  await app.db.insert(members).values({ tripId: trip.id, userId: member.user.id, status: "maybe" });
  return trip;
}

describe("MCP itinerary, travel, and place tools", () => {
  it("returns an owner-specific expired response without revealing approvals to other accounts", async () => {
    const trip = await seedTrip();
    const preview = await callMcpTool(app, organizer.token, "propose_trip_cancellation", { tripId: trip.id });
    const proposalId = preview.json<ToolResponse>().result.structuredContent.proposal.id as string;
    await app.db.update(mcpWriteProposals).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(mcpWriteProposals.id, proposalId));
    const owner = await app.inject({ method: "GET", url: `/api/mcp/approvals/${proposalId}`, headers: { authorization: `Bearer ${app.jwt.sign({ sub: organizer.user.id })}` } });
    const other = await app.inject({ method: "GET", url: `/api/mcp/approvals/${proposalId}`, headers: { authorization: `Bearer ${app.jwt.sign({ sub: outsider.user.id })}` } });
    expect(owner.statusCode).toBe(410);
    expect(owner.json().error.code).toBe("APPROVAL_EXPIRED");
    expect(other.statusCode).toBe(404);
  });

  it("applies parent access to event and stay lists and direct reads", async () => {
    const trip = await seedTrip();
    const event = await app.eventService.createEvent(organizer.user.id, trip.id, {
      name: "Dinner", eventType: "food_and_drink", startTime: "2032-05-01T18:00:00.000Z",
    });
    const stay = await app.accommodationService.createAccommodation(organizer.user.id, trip.id, { name: "Hotel" });

    for (const [tool, input] of [["list_trip_events", { tripId: trip.id }], ["get_trip_event", { eventId: event.id }], ["list_trip_stays", { tripId: trip.id }], ["get_trip_stay", { stayId: stay.id }]] as const) {
      const denied = await callMcpTool(app, member.token, tool, input);
      expect(denied.json<ToolResponse>().result.structuredContent.error.code).toBe("PREVIEW_ACCESS_ONLY");
      const hidden = await callMcpTool(app, outsider.token, tool, input);
      expect(hidden.json<ToolResponse>().result.isError).toBe(true);
    }

    await app.db.update(members).set({ status: "going" }).where(and(eq(members.tripId, trip.id), eq(members.userId, member.user.id)));
    const events = await callMcpTool(app, member.token, "list_trip_events", { tripId: trip.id });
    expect(events.json<ToolResponse>().result.structuredContent.events).toHaveLength(1);

    const travel = await app.memberTravelService.createMemberTravel(organizer.user.id, trip.id, { travelType: "arrival", arrivalTime: "2032-05-03T18:00:00.000Z", memberId: (await app.db.query.members.findFirst({ where: and(eq(members.tripId, trip.id), eq(members.userId, member.user.id)) }))!.id });
    const place = await app.savedPlaceService.createSavedPlace(organizer.user.id, trip.id, { name: "Cafe" });
    await app.db.update(trips).set({ cancelled: true }).where(eq(trips.id, trip.id));
    for (const [tool, input] of [
      ["list_trip_events", { tripId: trip.id }], ["get_trip_event", { eventId: event.id }],
      ["list_trip_stays", { tripId: trip.id }], ["get_trip_stay", { stayId: stay.id }],
      ["list_trip_travel", { tripId: trip.id }], ["get_trip_travel", { travelId: travel.memberTravel.id }],
      ["list_trip_places", { tripId: trip.id }], ["suggest_trip_mutuals", { tripId: trip.id }],
    ] as const) {
      expect((await callMcpTool(app, organizer.token, tool, input)).json<ToolResponse>().result.isError).toBe(true);
    }
    expect((await callMcpTool(app, organizer.token, "pin_trip_place", { placeId: place.id, pinned: true })).json<ToolResponse>().result.isError).toBe(true);
  });

  it("creates and edits events and stays through the existing service policies", async () => {
    const trip = await seedTrip();
    const createdEvent = await callMcpTool(app, organizer.token, "create_trip_event", {
      tripId: trip.id,
      event: { name: "Gallery", eventType: "arts_and_entertainment", startTime: "2032-05-02T18:00:00.000Z", allDay: true },
    });
    const eventId = createdEvent.json<ToolResponse>().result.structuredContent.event.id;
    expect(createdEvent.json<ToolResponse>().result.isError).toBeUndefined();
    expect((await callMcpTool(app, organizer.token, "update_trip_event", { eventId, changes: { name: "Museum" } })).json<ToolResponse>().result.structuredContent.event).toMatchObject({ name: "Museum", allDay: true });
    expect((await callMcpTool(app, outsider.token, "update_trip_event", { eventId, changes: { name: "Hidden" } })).json<ToolResponse>().result.isError).toBe(true);
    expect((await callMcpTool(app, organizer.token, "delete_trip_event", { eventId })).json<ToolResponse>().result.isError).toBeUndefined();

    const createdStay = await callMcpTool(app, organizer.token, "create_trip_stay", { tripId: trip.id, stay: { name: "Casa" } });
    const stayId = createdStay.json<ToolResponse>().result.structuredContent.stay.id;
    expect((await callMcpTool(app, organizer.token, "update_trip_stay", { stayId, changes: { name: "Casa Nova" } })).json<ToolResponse>().result.structuredContent.stay.name).toBe("Casa Nova");
    expect((await callMcpTool(app, organizer.token, "delete_trip_stay", { stayId })).json<ToolResponse>().result.isError).toBeUndefined();
  });

  it("lets members manage their own travel and places while reserving pins for organizers", async () => {
    const trip = await seedTrip();
    const membership = await app.db.query.members.findFirst({ where: and(eq(members.tripId, trip.id), eq(members.userId, member.user.id)) });
    const travel = await callMcpTool(app, member.token, "create_trip_travel", {
      tripId: trip.id,
      travel: { travelType: "arrival", arrivalTime: "2032-05-03T18:00:00.000Z", arrivalLocation: "LIS" },
    });
    const travelId = travel.json<ToolResponse>().result.structuredContent.travel.id;
    expect(travel.json<ToolResponse>().result.isError).toBeUndefined();
    expect((await callMcpTool(app, member.token, "list_trip_travel", { tripId: trip.id })).json<ToolResponse>().result.structuredContent.travel).toHaveLength(1);
    expect((await callMcpTool(app, outsider.token, "get_trip_travel", { travelId })).json<ToolResponse>().result.isError).toBe(true);
    const [otherMember] = await app.db.insert(members).values({ tripId: trip.id, userId: outsider.user.id, status: "going" }).returning({ id: members.id });
    expect((await callMcpTool(app, outsider.token, "update_trip_travel", { travelId, changes: { arrivalLocation: "Not theirs" } })).json<ToolResponse>().result.isError).toBe(true);
    expect((await app.memberTravelService.getMemberTravel(travelId))?.arrivalLocation).toBe("LIS");
    expect((await callMcpTool(app, outsider.token, "delete_trip_travel", { travelId })).json<ToolResponse>().result.isError).toBe(true);
    const duplicate = await callMcpTool(app, member.token, "create_trip_travel", { tripId: trip.id, travel: { travelType: "arrival", arrivalTime: "2032-05-04T18:00:00.000Z" } });
    expect(duplicate.json<ToolResponse>().result.structuredContent.error.code).toBe("TRAVEL_ALREADY_EXISTS");
    expect((await callMcpTool(app, member.token, "update_trip_travel", { travelId, changes: { arrivalLocation: "T1" } })).json<ToolResponse>().result.isError).toBeUndefined();
    expect((await callMcpTool(app, member.token, "delete_trip_travel", { travelId })).json<ToolResponse>().result.isError).toBeUndefined();
    expect(membership).toBeDefined();

    const place = await callMcpTool(app, member.token, "save_trip_place", { tripId: trip.id, place: { name: "Cafe A", placeType: "food_and_drink" } });
    const placeId = place.json<ToolResponse>().result.structuredContent.place.id;
    expect((await callMcpTool(app, member.token, "pin_trip_place", { placeId, pinned: true })).json<ToolResponse>().result.isError).toBe(true);
    expect((await callMcpTool(app, organizer.token, "pin_trip_place", { placeId, pinned: true })).json<ToolResponse>().result.structuredContent.place.pinnedAt).toBeTruthy();
    expect((await callMcpTool(app, member.token, "update_trip_place", { placeId, changes: { notes: "Try the pastries" } })).json<ToolResponse>().result.structuredContent.place).toMatchObject({ notes: "Try the pastries", placeType: "food_and_drink" });
    await app.db.delete(members).where(eq(members.id, otherMember!.id));
    expect((await callMcpTool(app, outsider.token, "list_trip_places", { tripId: trip.id })).json<ToolResponse>().result.isError).toBe(true);
    expect((await callMcpTool(app, member.token, "delete_trip_place", { placeId })).json<ToolResponse>().result.isError).toBeUndefined();
  });

  it("uses current app trip roles for reads, writes, and already approved proposals", async () => {
    const trip = await seedTrip();
    const membership = await app.db.query.members.findFirst({ where: and(eq(members.tripId, trip.id), eq(members.userId, member.user.id)) });
    const memberBeforePromotion = await callMcpTool(app, member.token, "update_trip", { tripId: trip.id, name: "Member edit" });
    expect(memberBeforePromotion.json<ToolResponse>().result.structuredContent.error.code).toBe("PERMISSION_DENIED");

    await app.db.update(members).set({ isOrganizer: true }).where(eq(members.id, membership!.id));
    expect((await callMcpTool(app, member.token, "get_trip", { tripId: trip.id })).json<ToolResponse>().result.structuredContent.isOrganizer).toBe(true);
    const promotedWrite = await callMcpTool(app, member.token, "update_trip", { tripId: trip.id, name: "Promoted organizer" });
    expect(promotedWrite.json<ToolResponse>().result.structuredContent.trip.name).toBe("Promoted organizer");

    const cancelPreview = await callMcpTool(app, member.token, "propose_trip_cancellation", { tripId: trip.id });
    const proposalId = cancelPreview.json<ToolResponse>().result.structuredContent.proposal.id as string;
    const session = app.jwt.sign({ sub: member.user.id });
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${proposalId}/decision`, headers: { authorization: `Bearer ${session}`, origin: frontend, "x-journiful-approval": "1" }, payload: { decision: "approve" } });

    await app.db.update(members).set({ isOrganizer: false }).where(eq(members.id, membership!.id));
    expect((await callMcpTool(app, member.token, "get_trip", { tripId: trip.id })).json<ToolResponse>().result.structuredContent.isOrganizer).toBe(false);
    const demotedWrite = await callMcpTool(app, member.token, "update_trip", { tripId: trip.id, name: "Demoted edit" });
    expect(demotedWrite.json<ToolResponse>().result.structuredContent.error.code).toBe("PERMISSION_DENIED");
    const demotedApproval = await callMcpTool(app, member.token, "apply_mcp_approval", { proposalId });
    expect(demotedApproval.json<ToolResponse>().result.structuredContent.error.code).toBe("PERMISSION_DENIED");
    expect((await app.db.query.trips.findFirst({ where: eq(trips.id, trip.id) }))?.cancelled).toBe(false);
  });

  it("lets only active-trip organizers resolve travelers without exposing contact details", async () => {
    const trip = await seedTrip();
    const memberRow = await app.db.query.members.findFirst({
      where: and(eq(members.tripId, trip.id), eq(members.userId, member.user.id)),
    });
    const blocked = await createMcpTestAccount(app);
    const blockedMember = await app.db.insert(members).values({
      tripId: trip.id,
      userId: blocked.user.id,
      status: "going",
    }).returning();
    const guest = await app.guestMemberService.createGuest(trip.id, organizer.user.id, {
      displayName: "Guest Traveler",
    });
    await app.db.insert(userBlocks).values({ blockerId: organizer.user.id, blockedId: blocked.user.id });

    const listed = await callMcpTool(app, organizer.token, "list_trip_travelers", { tripId: trip.id });
    expect(listed.json<ToolResponse>().result.isError).toBeUndefined();
    const travelers = listed.json<ToolResponse>().result.structuredContent.travelers;
    expect(travelers).toEqual(expect.arrayContaining([
      { id: memberRow!.id, displayName: member.user.displayName, isGuest: false, rsvpStatus: "maybe", isOrganizer: false },
      { id: guest.id, displayName: "Guest Traveler", isGuest: true, rsvpStatus: "no_response", isOrganizer: false },
    ]));
    expect(travelers).toHaveLength(3); // Organizer and the two visible travelers.
    expect(travelers.map((traveler: Record<string, unknown>) => traveler.id)).not.toContain(blockedMember[0]!.id);
    expect(JSON.stringify(travelers)).not.toMatch(/phone|email|handle/i);

    const memberDenied = await callMcpTool(app, member.token, "list_trip_travelers", { tripId: trip.id });
    expect(memberDenied.json<ToolResponse>().result.structuredContent.error.code).toBe("PERMISSION_DENIED");
    const outsiderDenied = await callMcpTool(app, outsider.token, "list_trip_travelers", { tripId: trip.id });
    expect(outsiderDenied.json<ToolResponse>().result.structuredContent.error.code).toBe("TRIP_NOT_FOUND");

    await app.db.update(trips).set({ cancelled: true }).where(eq(trips.id, trip.id));
    const cancelled = await callMcpTool(app, organizer.token, "list_trip_travelers", { tripId: trip.id });
    expect(cancelled.json<ToolResponse>().result.structuredContent.error.code).toBe("TRIP_NOT_FOUND");
  });

  it("requires the proposal owner to approve a structured import in the browser and replays the result", async () => {
    const trip = await seedTrip();
    const proposed = await callMcpTool(app, organizer.token, "preview_reservation_import", {
      kind: "event", tripId: trip.id,
      event: { name: "Flight arrival", eventType: "travel", startTime: "2032-06-01T12:00:00.000Z", location: "LIS" },
    });
    const proposalId = proposed.json<ToolResponse>().result.structuredContent.proposal.id as string;
    expect(proposed.json<ToolResponse>().result.isError).toBeUndefined();
    const beforeApproval = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId });
    expect(beforeApproval.json<ToolResponse>().result.structuredContent.error.code).toBe("APPROVAL_REQUIRED");

    const organizerSession = app.jwt.sign({ sub: organizer.user.id });
    const strangerSession = app.jwt.sign({ sub: outsider.user.id });
    const wrongAccount = await app.inject({ method: "GET", url: `/api/mcp/approvals/${proposalId}`, headers: { authorization: `Bearer ${strangerSession}` } });
    expect(wrongAccount.statusCode).toBe(404);
    const details = await app.inject({ method: "GET", url: `/api/mcp/approvals/${proposalId}`, headers: { authorization: `Bearer ${organizerSession}` } });
    expect(details.statusCode).toBe(200);
    expect(details.json().proposal.details.event.name).toBe("Flight arrival");
    const noOrigin = await app.inject({ method: "POST", url: `/api/mcp/approvals/${proposalId}/decision`, headers: { authorization: `Bearer ${organizerSession}`, "x-journiful-approval": "1" }, payload: { decision: "approve" } });
    expect(noOrigin.statusCode).toBe(403);
    const decision = await app.inject({ method: "POST", url: `/api/mcp/approvals/${proposalId}/decision`, headers: { authorization: `Bearer ${organizerSession}`, origin: "http://localhost:8081", "x-journiful-approval": "1" }, payload: { decision: "approve" } });
    expect(decision.statusCode).toBe(200);

    const [applied, replay] = await Promise.all([
      callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId }),
      callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId }),
    ]);
    expect(applied.json<ToolResponse>().result.structuredContent.event).toEqual({ id: expect.any(String) });
    expect(replay.json<ToolResponse>().result.structuredContent).toEqual(applied.json<ToolResponse>().result.structuredContent);
    expect((await app.eventService.getEventsByTrip(trip.id)).filter((event) => event.name === "Flight arrival")).toHaveLength(1);
    const completed = await app.db.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, proposalId) });
    expect(completed?.status).toBe("completed");
    expect(completed?.payload).toEqual({});
    const completedBrowserView = await app.inject({ method: "GET", url: `/api/mcp/approvals/${proposalId}`, headers: { authorization: `Bearer ${app.jwt.sign({ sub: organizer.user.id })}` } });
    expect(completedBrowserView.json().proposal).toMatchObject({ summary: "This approved change was already applied.", details: {} });
    await app.db.update(mcpWriteProposals).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(mcpWriteProposals.id, proposalId));
    const replayAfterExpiry = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId });
    expect(replayAfterExpiry.json<ToolResponse>().result.structuredContent).toEqual(applied.json<ToolResponse>().result.structuredContent);
    await app.db.update(mcpWriteProposals).set({ decidedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) }).where(eq(mcpWriteProposals.id, proposalId));
    const expiredReplay = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId });
    expect(expiredReplay.json<ToolResponse>().result.structuredContent.error.code).toBe("APPROVAL_EXPIRED");
  });

  it("previews invitations and cancellation, refuses unapproved commits, then applies approvals", async () => {
    const trip = await seedTrip();
    const undisclosed = await callMcpTool(app, organizer.token, "preview_trip_invitation", {
      tripId: trip.id, userIds: [outsider.user.id],
    });
    expect(undisclosed.json<ToolResponse>().result.structuredContent.error).toEqual({
      code: "RECIPIENTS_UNAVAILABLE", message: "One or more selected recipients are unavailable.",
    });
    expect(JSON.stringify(undisclosed.json<ToolResponse>().result.structuredContent)).not.toContain(outsider.user.displayName);

    const sharedTrip = await app.tripService.createTrip(organizer.user.id, { name: `Mutual context ${randomUUID()}`, destination: "Porto", timezone: "Europe/Lisbon" });
    await app.db.insert(members).values({ tripId: sharedTrip.id, userId: outsider.user.id, status: "going" });
    const mutualPreview = await callMcpTool(app, organizer.token, "preview_trip_invitation", { tripId: trip.id, userIds: [outsider.user.id] });
    const mutualProposalId = mutualPreview.json<ToolResponse>().result.structuredContent.proposal.id as string;
    const mutualApproval = await app.inject({ method: "GET", url: `/api/mcp/approvals/${mutualProposalId}`, headers: { authorization: `Bearer ${app.jwt.sign({ sub: organizer.user.id })}` } });
    expect(mutualApproval.json().proposal.details.recipients).toEqual([{ displayName: outsider.user.displayName }]);
    const persistedMutualProposal = await app.db.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, mutualProposalId) });
    expect(persistedMutualProposal?.payload.data.userIds).toEqual([outsider.user.id]);

    const invite = await callMcpTool(app, organizer.token, "preview_trip_invitation", {
      tripId: trip.id, phoneNumbers: [outsider.user.phoneNumber],
    });
    const inviteId = invite.json<ToolResponse>().result.structuredContent.proposal.id as string;
    expect(invite.json<ToolResponse>().result.isError).toBeUndefined();
    expect(await app.db.query.invitations.findFirst({ where: and(eq(invitations.tripId, trip.id), eq(invitations.inviteePhone, outsider.user.phoneNumber)) })).toBeUndefined();
    const invitationDispatch = vi.spyOn(app.invitationService, "createInvitations");
    const invitePreview = await app.inject({ method: "GET", url: `/api/mcp/approvals/${inviteId}`, headers: { authorization: `Bearer ${app.jwt.sign({ sub: organizer.user.id })}` } });
    expect(invitePreview.json().proposal.details.phoneNumbers).toEqual([`•••${outsider.user.phoneNumber.slice(-4)}`]);
    const session = app.jwt.sign({ sub: organizer.user.id });
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${inviteId}/decision`, headers: { authorization: `Bearer ${session}`, origin: "http://localhost:8081", "x-journiful-approval": "1" }, payload: { decision: "approve" } });
    const sent = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId: inviteId });
    expect(sent.json<ToolResponse>().result.isError).toBeUndefined();
    expect(sent.json<ToolResponse>().result.structuredContent.skippedCount).toBe(0);
    const inviteReplay = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId: inviteId });
    expect(inviteReplay.json<ToolResponse>().result.isError).toBeUndefined();
    expect(invitationDispatch).toHaveBeenCalledTimes(1);
    invitationDispatch.mockRestore();

    const cancel = await callMcpTool(app, organizer.token, "propose_trip_cancellation", { tripId: trip.id });
    const cancelId = cancel.json<ToolResponse>().result.structuredContent.proposal.id as string;
    const rejected = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId: cancelId });
    expect(rejected.json<ToolResponse>().result.structuredContent.error.code).toBe("APPROVAL_REQUIRED");
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${cancelId}/decision`, headers: { authorization: `Bearer ${session}`, origin: "http://localhost:8081", "x-journiful-approval": "1" }, payload: { decision: "approve" } });
    const cancelled = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId: cancelId });
    expect(cancelled.json<ToolResponse>().result.structuredContent).toMatchObject({ tripId: trip.id, cancelled: true });
    const repeated = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId: cancelId });
    expect(repeated.json<ToolResponse>().result.structuredContent).toMatchObject({ tripId: trip.id, cancelled: true });
  });

  it("reviews travel updates against a saved record version and refuses a stale approval", async () => {
    const trip = await seedTrip();
    const invalidTarget = await callMcpTool(app, organizer.token, "preview_reservation_import", {
      kind: "travel", tripId: trip.id,
      travel: { travelType: "arrival", memberId: randomUUID(), arrivalTime: "2032-07-01T12:00:00.000Z" },
    });
    expect(invalidTarget.json<ToolResponse>().result.structuredContent.error.code).toBe("TRIP_NOT_FOUND");
    const delegatedMember = await app.db.insert(members).values({ tripId: trip.id, userId: outsider.user.id, status: "going" }).returning({ id: members.id });
    const deniedDelegation = await callMcpTool(app, member.token, "preview_reservation_import", {
      kind: "travel", tripId: trip.id,
      travel: { travelType: "departure", memberId: delegatedMember[0]!.id, departureTime: "2032-07-01T08:00:00.000Z", departureLocation: "must not be read" },
    });
    expect(deniedDelegation.json<ToolResponse>().result.structuredContent.error.code).toBe("PERMISSION_DENIED");
    const memberRow = await app.db.query.members.findFirst({ where: and(eq(members.tripId, trip.id), eq(members.userId, member.user.id)) });
    const existing = await app.memberTravelService.createMemberTravel(member.user.id, trip.id, { travelType: "arrival", arrivalTime: "2032-07-01T12:00:00.000Z", arrivalLocation: "LIS" });
    const first = await callMcpTool(app, member.token, "preview_reservation_import", { kind: "travel", tripId: trip.id, travel: { travelType: "arrival", memberId: memberRow!.id, arrivalTime: "2032-07-01T13:00:00.000Z", arrivalLocation: "LIS T1" } });
    const firstId = first.json<ToolResponse>().result.structuredContent.proposal.id as string;
    const session = app.jwt.sign({ sub: member.user.id });
    const preview = await app.inject({ method: "GET", url: `/api/mcp/approvals/${firstId}`, headers: { authorization: `Bearer ${session}` } });
    expect(preview.json().proposal.details).toMatchObject({ travelerName: member.user.displayName, timeZone: "Europe/Lisbon" });
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${firstId}/decision`, headers: { authorization: `Bearer ${session}`, origin: frontend, "x-journiful-approval": "1" }, payload: { decision: "approve" } });
    await app.memberTravelService.updateMemberTravel(member.user.id, existing.memberTravel.id, { arrivalLocation: "REST edit" });
    const stale = await callMcpTool(app, member.token, "apply_mcp_approval", { proposalId: firstId });
    expect(stale.json<ToolResponse>().result.structuredContent.error.code).toBe("MEMBER_TRAVEL_CHANGED");
    expect((await app.memberTravelService.getMemberTravel(existing.memberTravel.id))?.arrivalLocation).toBe("REST edit");
    const released = await app.db.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, firstId) });
    expect(released?.status).toBe("approved");

    const refreshed = await callMcpTool(app, member.token, "preview_reservation_import", { kind: "travel", tripId: trip.id, travel: { travelType: "arrival", arrivalTime: "2032-07-01T14:00:00.000Z", arrivalLocation: "LIS arrivals" } });
    const refreshedId = refreshed.json<ToolResponse>().result.structuredContent.proposal.id as string;
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${refreshedId}/decision`, headers: { authorization: `Bearer ${session}`, origin: frontend, "x-journiful-approval": "1" }, payload: { decision: "approve" } });
    const applied = await callMcpTool(app, member.token, "apply_mcp_approval", { proposalId: refreshedId });
    expect(applied.json<ToolResponse>().result.structuredContent.travel).toEqual({ id: existing.memberTravel.id });

    // PostgreSQL's default timestamp can carry microseconds; an untouched
    // freshly inserted row must still match the version shown in preview.
    const fresh = await app.memberTravelService.createMemberTravel(member.user.id, trip.id, { travelType: "departure", departureTime: "2032-07-04T12:00:00.000Z", departureLocation: "LIS" });
    const freshProposal = await callMcpTool(app, member.token, "preview_reservation_import", { kind: "travel", tripId: trip.id, travel: { travelType: "departure", departureTime: "2032-07-04T13:00:00.000Z", departureLocation: "LIS T1" } });
    const freshId = freshProposal.json<ToolResponse>().result.structuredContent.proposal.id as string;
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${freshId}/decision`, headers: { authorization: `Bearer ${session}`, origin: frontend, "x-journiful-approval": "1" }, payload: { decision: "approve" } });
    const freshApplied = await callMcpTool(app, member.token, "apply_mcp_approval", { proposalId: freshId });
    expect(freshApplied.json<ToolResponse>().result.structuredContent.travel).toEqual({ id: fresh.memberTravel.id });

    const delegated = await callMcpTool(app, organizer.token, "preview_reservation_import", {
      kind: "travel", tripId: trip.id,
      travel: { travelType: "departure", memberId: delegatedMember[0]!.id, departureTime: "2032-07-05T12:00:00.000Z", departureLocation: "LIS" },
    });
    const delegatedId = delegated.json<ToolResponse>().result.structuredContent.proposal.id as string;
    const delegatedPreview = await app.inject({ method: "GET", url: `/api/mcp/approvals/${delegatedId}`, headers: { authorization: `Bearer ${app.jwt.sign({ sub: organizer.user.id })}` } });
    expect(delegatedPreview.json().proposal.details.travelerName).toBe(outsider.user.displayName);
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${delegatedId}/decision`, headers: { authorization: `Bearer ${app.jwt.sign({ sub: organizer.user.id })}`, origin: frontend, "x-journiful-approval": "1" }, payload: { decision: "approve" } });
    const delegatedApplied = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId: delegatedId });
    expect(delegatedApplied.json<ToolResponse>().result.structuredContent.travel.id).toEqual(expect.any(String));
    expect((await app.memberTravelService.getMemberTravelByTrip(trip.id)).find(({ id }) => id === delegatedApplied.json<ToolResponse>().result.structuredContent.travel.id)?.memberId).toBe(delegatedMember[0]!.id);
  });

  it("rolls back invitation writes when durable SMS queue insertion fails", async () => {
    const trip = await seedTrip();
    const phoneNumber = generateUniquePhone();
    const insert = vi.fn().mockRejectedValue(new Error("queue unavailable"));
    const service = new InvitationService(
      app.db, app.permissionsService, app.smsService, app.notificationService,
      app.log, { insert } as never, frontend, app.guestMemberService,
    );
    await expect(service.createInvitations(organizer.user.id, trip.id, [phoneNumber])).rejects.toThrow("queue unavailable");
    expect(insert).toHaveBeenCalledWith(
      expect.any(String),
      [expect.objectContaining({ id: expect.any(String), singletonKey: expect.any(String), data: expect.objectContaining({ phoneNumber }) })],
      expect.objectContaining({ db: expect.any(Object) }),
    );
    expect(await app.db.query.invitations.findFirst({ where: and(eq(invitations.tripId, trip.id), eq(invitations.inviteePhone, phoneNumber)) })).toBeUndefined();
  });

  it("rolls back an approved MCP invite and its outcome when durable SMS insertion fails", async () => {
    const trip = await seedTrip();
    const phoneNumber = generateUniquePhone();
    const preview = await callMcpTool(app, organizer.token, "preview_trip_invitation", { tripId: trip.id, phoneNumbers: [phoneNumber] });
    const proposalId = preview.json<ToolResponse>().result.structuredContent.proposal.id as string;
    const session = app.jwt.sign({ sub: organizer.user.id });
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${proposalId}/decision`, headers: { authorization: `Bearer ${session}`, origin: frontend, "x-journiful-approval": "1" }, payload: { decision: "approve" } });

    const originalService = app.invitationService;
    const insert = vi.fn().mockRejectedValue(new Error("queue unavailable"));
    app.invitationService = new InvitationService(
      app.db, app.permissionsService, app.smsService, app.notificationService,
      app.log, { insert } as never, frontend, app.guestMemberService,
    );
    try {
      const applied = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId });
      expect(applied.json<ToolResponse>().result.isError).toBe(true);
      const persisted = await app.db.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, proposalId) });
      expect(persisted?.status).toBe("approved");
      expect(persisted?.outcome).toBeNull();
      expect(await app.db.query.invitations.findFirst({ where: and(eq(invitations.tripId, trip.id), eq(invitations.inviteePhone, phoneNumber)) })).toBeUndefined();
    } finally {
      app.invitationService = originalService;
    }
  });

  it("keeps an approved MCP invitation retryable when the shared SMS budget is exhausted", async () => {
    const trip = await seedTrip();
    const phoneNumber = generateUniquePhone();
    const proposal = await callMcpTool(app, organizer.token, "preview_trip_invitation", { tripId: trip.id, phoneNumbers: [phoneNumber] });
    const proposalId = proposal.json<ToolResponse>().result.structuredContent.proposal.id as string;
    const session = app.jwt.sign({ sub: organizer.user.id });
    await app.inject({ method: "POST", url: `/api/mcp/approvals/${proposalId}/decision`, headers: { authorization: `Bearer ${session}`, origin: frontend, "x-journiful-approval": "1" }, payload: { decision: "approve" } });

    const key = `invitation:recipient:${createHash("sha256").update(phoneNumber).digest("hex")}`;
    for (let i = 0; i < 3; i++) await incrementRateLimitCounter(app.db, key, 24 * 60 * 60 * 1000);
    await app.db.insert(rateLimitEntries).values({
      key: `mcp:write:${organizer.user.id}`,
      count: 0,
      expiresAt: new Date(Date.now() + 60_000),
    }).onConflictDoUpdate({
      target: rateLimitEntries.key,
      set: { count: 0, expiresAt: new Date(Date.now() + 60_000) },
    });
    const originalService = app.invitationService;
    const insert = vi.fn();
    app.invitationService = new InvitationService(
      app.db, app.permissionsService, app.smsService, app.notificationService,
      app.log, { insert } as never, frontend, app.guestMemberService,
    );
    try {
      const result = await callMcpTool(app, organizer.token, "apply_mcp_approval", { proposalId });
      expect(result.json<ToolResponse>().result.structuredContent.error.code).toBe("INVITATION_RATE_LIMIT_EXCEEDED");
      expect(insert).not.toHaveBeenCalled();
      const persisted = await app.db.query.mcpWriteProposals.findFirst({ where: eq(mcpWriteProposals.id, proposalId) });
      expect(persisted?.status).toBe("approved");
      expect(persisted?.outcome).toBeNull();
      expect(await app.db.query.invitations.findFirst({ where: and(eq(invitations.tripId, trip.id), eq(invitations.inviteePhone, phoneNumber)) })).toBeUndefined();
    } finally {
      app.invitationService = originalService;
    }
  });
});
