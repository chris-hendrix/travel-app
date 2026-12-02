import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/config/database.js";
import {
  members,
  memberTravel,
  mcpReviewerMetadata,
  trips,
  users,
} from "@/db/schema/index.js";
import { createReviewerServices } from "@/mcp/reviewer-runtime.js";
import {
  assertReviewerResetAllowed,
  createReviewerFixtureIds,
  resetReviewerDemoFixture,
  seedReviewerDemoFixture,
} from "@/mcp/reviewer-fixtures.js";

const services = createReviewerServices(db);
const fixtureIds = createReviewerFixtureIds();
const fixtureTripIds = [fixtureIds.trip, fixtureIds.connectionTrip];
let createdTripId: string | undefined;

function dateOnly(daysFromToday: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + daysFromToday);
  return date.toISOString().slice(0, 10);
}

function dateTime(daysFromToday: number, hour: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + daysFromToday);
  date.setUTCHours(hour, 0, 0, 0);
  return date.toISOString();
}

describe("MCP reviewer fixture and domain services", () => {
  beforeAll(async () => {
    await db
      .insert(mcpReviewerMetadata)
      .values({ id: "reviewer", marker: "journiful-mcp-reviewer-v1" })
      .onConflictDoUpdate({
        target: mcpReviewerMetadata.id,
        set: { marker: "journiful-mcp-reviewer-v1" },
      });
  });

  afterAll(async () => {
    await db
      .delete(trips)
      .where(inArray(trips.id, createdTripId ? [...fixtureTripIds, createdTripId] : fixtureTripIds));
    await db.delete(users).where(inArray(users.id, [
      fixtureIds.reviewer,
      fixtureIds.travelerOne,
      fixtureIds.travelerTwo,
      fixtureIds.mutual,
    ]));
    await db.delete(mcpReviewerMetadata).where(eq(mcpReviewerMetadata.id, "reviewer"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requires disabled login and an explicit drain confirmation before reset", () => {
    expect(() => assertReviewerResetAllowed("scrypt$hash", true)).toThrow(/Remove MCP_REVIEWER_PASSWORD_HASH/);
    expect(() => assertReviewerResetAllowed("  ", false)).toThrow(/drained/);
    expect(() => assertReviewerResetAllowed("  ", true)).not.toThrow();
  });

  it("seeds a ready-to-use trip and eligible synthetic mutual", async () => {
    const fixture = await seedReviewerDemoFixture(db, fixtureIds);

    const trip = await services.tripService.getTripById(fixture.tripId, fixture.userId);
    const tripEvents = await services.eventService.getEventsByTrip(fixture.tripId);
    const stays = await services.accommodationService.getAccommodationsByTrip(fixture.tripId);
    const traveler = await db.query.members.findFirst({
      where: eq(members.id, fixtureIds.reviewerMember),
    });
    const travel = await db.query.memberTravel.findMany({
      where: eq(memberTravel.memberId, fixtureIds.reviewerMember),
    });
    const places = await services.savedPlaceService.getSavedPlacesByTrip(
      fixture.tripId,
      services.placeCache,
      "list",
      fixture.userId,
    );
    const suggestions = await services.mutualsService.getMutualSuggestions({
      userId: fixture.userId,
      tripId: fixture.tripId,
    });

    expect(trip?.name).toBe("Portside Weekend");
    expect(tripEvents.map(({ name }) => name)).toEqual([
      "Harbor walk and coffee",
      "Casco Bay boat tour",
    ]);
    expect(stays.map(({ name }) => name)).toEqual(["Harbor House Inn"]);
    expect(traveler?.isOrganizer).toBe(true);
    expect(travel.map(({ travelType }) => travelType).sort()).toEqual(["arrival", "departure"]);
    expect(places).toHaveLength(1);
    expect(places[0]?.pinnedAt).toBeInstanceOf(Date);
    expect(suggestions.mutuals.map(({ id }) => id)).toContain(fixture.mutualUserId);
    expect(suggestions.mutuals.find(({ id }) => id === fixture.mutualUserId)?.displayName).toBe("Avery Shore");
  });

  it("uses the existing services for demo writes without external effects", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const fixture = await seedReviewerDemoFixture(db, fixtureIds);
    const trip = await services.tripService.createTrip(fixture.userId, {
      name: "MCP-created harbor days",
      destination: "Portland, Maine",
      timezone: "America/New_York",
      startDate: dateOnly(110),
      endDate: dateOnly(112),
      allowMembersToAddEvents: true,
      showAllMembers: true,
      destinationLat: 43.6591,
      destinationLon: -70.2568,
    });
    createdTripId = trip.id;

    const event = await services.eventService.createEvent(fixture.userId, trip.id, {
      name: "MCP-created lunch",
      eventType: "food_and_drink",
      startTime: dateTime(110, 16),
      allDay: false,
    });
    const stay = await services.accommodationService.createAccommodation(fixture.userId, trip.id, {
      name: "MCP-created inn",
      checkIn: dateTime(110, 20),
      checkOut: dateTime(112, 15),
    });
    const travelResult = await services.memberTravelService.createMemberTravel(fixture.userId, trip.id, {
      travelType: "arrival",
      arrivalTime: dateTime(110, 12),
      arrivalLocation: "Portland, ME",
    });
    const place = await services.savedPlaceService.createSavedPlace(fixture.userId, trip.id, {
      name: "MCP-created cafe",
      placeType: "food_and_drink",
    });
    const pinnedPlace = await services.savedPlaceService.setSavedPlacePinned(
      fixture.userId,
      place.id,
      true,
    );

    expect(event.tripId).toBe(trip.id);
    expect(stay.tripId).toBe(trip.id);
    expect(travelResult.memberTravel.tripId).toBe(trip.id);
    expect(pinnedPlace.pinnedAt).toBeInstanceOf(Date);
    expect(services.externalEffects).toEqual({
      notificationAttempts: 0,
      storageAttempts: 0,
      placeProviderCalls: 0,
      smsAttempts: 0,
      localQueueStubCalls: 0,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("resets only the marked fixture records and reseeds idempotently", async () => {
    await seedReviewerDemoFixture(db, fixtureIds);
    await resetReviewerDemoFixture(db, fixtureIds);
    await resetReviewerDemoFixture(db, fixtureIds);

    const seededTrips = await db.select({ id: trips.id, name: trips.name }).from(trips)
      .where(inArray(trips.id, fixtureTripIds));
    expect(seededTrips).toHaveLength(2);
    expect(seededTrips.find(({ id }) => id === fixtureIds.trip)?.name).toBe("Portside Weekend");
    if (createdTripId) {
      expect(await db.query.trips.findFirst({ where: eq(trips.id, createdTripId) })).toBeUndefined();
    }
  });
});
