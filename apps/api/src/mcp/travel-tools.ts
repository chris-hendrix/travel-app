import { members } from "@/db/schema/index.js";
import { and, eq } from "drizzle-orm";
import { createMemberTravelSchema, flightLookupRequestSchema, updateMemberTravelSchema } from "@journiful/shared/schemas";
import { z } from "zod";
import { McpToolError, type McpToolRegistry } from "./tool-registry.js";
import { MemberTravelConflictError } from "@/errors.js";
import { LookupRateLimitError } from "@/services/lookup-budget.service.js";

const id = z.string().uuid();
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { ...read, readOnlyHint: false, idempotentHint: false } as const;

export function registerTravelTools(registry: McpToolRegistry): void {
  registry.register("lookup_flight", { title: "Look up a flight", description: "Look up a flight by number and date to prefill travel details. This calls the external flight provider and does not save a travel leg.", inputSchema: flightLookupRequestSchema, annotations: { ...read, openWorldHint: true }, scope: "journiful:read" }, async ({ flightNumber, date }, { app, userId }) => {
    let result;
    try {
      result = await app.flightService.lookupFlight(flightNumber, date, userId);
    } catch (error) {
      if (error instanceof LookupRateLimitError) throw new McpToolError(error.code, error.message);
      throw error;
    }
    if (!result.available) {
      return { summary: "Flight lookup is currently unavailable.", data: result };
    }
    if (!result.flight) {
      return { summary: `No matching flight was found for ${flightNumber.toUpperCase()} on ${date}.`, data: result };
    }
    return { summary: `Found ${flightNumber.toUpperCase()} on ${date}.`, data: result };
  });

  registry.register("list_trip_travelers", { title: "List trip travelers", description: "Find members and guests by name for an organizer to file travel for. Organizers only on active trips. Contact details are never included.", inputSchema: z.strictObject({ tripId: id }), annotations: read, scope: "journiful:read" }, async ({ tripId }, { app, userId }) => {
    const trip = await app.tripService.getTripById(tripId, userId);
    if (!trip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    if (!trip.isOrganizer) throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can choose another traveler.");
    const members = await app.invitationService.getTripMembers(tripId, userId);
    const travelers = members.map(({ id: memberId, userId: memberUserId, displayName, status, isOrganizer }) => ({
      id: memberId,
      displayName,
      isGuest: memberUserId === null,
      rsvpStatus: status,
      isOrganizer,
    }));
    return { summary: `${travelers.length} traveler(s) available.`, data: { travelers } };
  });

  registry.register("list_trip_travel", { title: "List trip travel", description: "List travel for a trip. Organizers and Going members see all travel; other members see only their own.", inputSchema: z.strictObject({ tripId: id }), annotations: read, scope: "journiful:read" }, async ({ tripId }, { app, userId }) => {
    const trip = await app.tripService.getTripById(tripId, userId);
    if (!trip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const own = await app.db.select({ id: members.id }).from(members).where(and(eq(members.tripId, tripId), eq(members.userId, userId))).limit(1);
    const legs = await app.memberTravelService.getMemberTravelByTrip(tripId);
    const visible = trip.isOrganizer || !trip.isPreview ? legs : legs.filter((leg) => own[0]?.id === leg.memberId);
    return { summary: `${visible.length} travel leg(s) visible.`, data: { travel: visible } };
  });
  registry.register("get_trip_travel", { title: "View trip travel", description: "View a travel leg. Organizers and Going members see all legs; other members see their own.", inputSchema: z.strictObject({ travelId: id }), annotations: read, scope: "journiful:read" }, async ({ travelId }, { app, userId }) => {
    const leg = await app.memberTravelService.getMemberTravel(travelId);
    if (!leg) throw new McpToolError("MEMBER_TRAVEL_NOT_FOUND", "Travel leg not found.");
    const trip = await app.tripService.getTripById(leg.tripId, userId);
    if (!trip) throw new McpToolError("MEMBER_TRAVEL_NOT_FOUND", "Travel leg not found.");
    const own = await app.db.select({ id: members.id }).from(members).where(and(eq(members.tripId, leg.tripId), eq(members.userId, userId))).limit(1);
    if (!trip.isOrganizer && trip.isPreview && own[0]?.id !== leg.memberId) throw new McpToolError("MEMBER_TRAVEL_NOT_FOUND", "Travel leg not found.");
    return { summary: `${leg.travelType} travel`, data: { travel: leg } };
  });
  registry.register("create_trip_travel", { title: "Add trip travel", description: "Add your arrival or departure. Organizers may file travel for another member or guest. Existing legs require a fresh review instead of being overwritten.", inputSchema: z.strictObject({ tripId: id, travel: createMemberTravelSchema }), annotations: write, scope: "journiful:write" }, async ({ tripId, travel }, { app, userId }) => {
    if (!await app.tripService.getTripById(tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const targetMemberId = travel.memberId ?? (await app.db.select({ id: members.id }).from(members).where(and(eq(members.tripId, tripId), eq(members.userId, userId))).limit(1))[0]?.id;
    if (!targetMemberId) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const existing = await app.memberTravelService.getMemberTravelByTrip(tripId);
    if (existing.some((leg) => leg.memberId === targetMemberId && leg.travelType === travel.travelType)) {
      throw new McpToolError("TRAVEL_ALREADY_EXISTS", "This traveler already has a live leg in that direction. Review it before using the update tool.");
    }
    let created;
    try {
      created = await app.memberTravelService.createMemberTravelInsertOnly(userId, tripId, travel);
    } catch (error) {
      if (error instanceof MemberTravelConflictError) throw new McpToolError("TRAVEL_ALREADY_EXISTS", "A travel leg already exists. Review it before updating.");
      throw error;
    }
    return { summary: `Added ${created.memberTravel.travelType} travel.`, data: { travel: created.memberTravel } };
  });
  registry.register("update_trip_travel", { title: "Update trip travel", description: "Update an existing travel leg. Members may update their own leg; organizers may update any member or guest.", inputSchema: z.strictObject({ travelId: id, changes: updateMemberTravelSchema }), annotations: write, scope: "journiful:write" }, async ({ travelId, changes }, { app, userId }) => {
    const current = await app.memberTravelService.getMemberTravel(travelId);
    if (!current) throw new McpToolError("MEMBER_TRAVEL_NOT_FOUND", "Travel leg not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const travel = await app.memberTravelService.updateMemberTravel(userId, travelId, changes);
    return { summary: `Updated ${travel.travelType} travel.`, data: { travel } };
  });
  registry.register("delete_trip_travel", { title: "Delete trip travel", description: "Remove a travel leg. Members may remove their own leg; organizers may remove any member or guest.", inputSchema: z.strictObject({ travelId: id }), annotations: { ...write, destructiveHint: true }, scope: "journiful:write" }, async ({ travelId }, { app, userId }) => {
    const current = await app.memberTravelService.getMemberTravel(travelId);
    if (!current) throw new McpToolError("MEMBER_TRAVEL_NOT_FOUND", "Travel leg not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    await app.memberTravelService.deleteMemberTravel(userId, travelId);
    return { summary: "Removed travel leg.", data: { travelId } };
  });
}
