import { randomUUID } from "node:crypto";
import { eq, inArray, or, sql } from "drizzle-orm";
import type { AppDatabase } from "@/types/index.js";
import {
  accommodations,
  events,
  members,
  memberTravel,
  mcpReviewerMetadata,
  mcpWriteProposals,
  savedPlaces,
  trips,
  users,
} from "@/db/schema/index.js";

const REVIEWER_MARKER = "journiful-mcp-reviewer-v1";

export const REVIEWER_FIXTURE_IDS = {
  reviewer: "00000000-0000-4000-8000-000000000101",
  travelerOne: "00000000-0000-4000-8000-000000000102",
  travelerTwo: "00000000-0000-4000-8000-000000000103",
  mutual: "00000000-0000-4000-8000-000000000104",
  trip: "00000000-0000-4000-8000-000000000201",
  connectionTrip: "00000000-0000-4000-8000-000000000202",
  reviewerMember: "00000000-0000-4000-8000-000000000301",
  connectionReviewerMember: "00000000-0000-4000-8000-000000000305",
  travelerOneMember: "00000000-0000-4000-8000-000000000302",
  travelerTwoMember: "00000000-0000-4000-8000-000000000303",
  mutualMember: "00000000-0000-4000-8000-000000000304",
  arrival: "00000000-0000-4000-8000-000000000401",
  departure: "00000000-0000-4000-8000-000000000402",
  eventOne: "00000000-0000-4000-8000-000000000501",
  eventTwo: "00000000-0000-4000-8000-000000000502",
  stay: "00000000-0000-4000-8000-000000000601",
  pinnedPlace: "00000000-0000-4000-8000-000000000701",
} as const;

export type ReviewerFixtureIds = Record<keyof typeof REVIEWER_FIXTURE_IDS, string>;

/** Build isolated fixture identities for integration tests that share a DB. */
export function createReviewerFixtureIds(): ReviewerFixtureIds {
  return Object.fromEntries(
    Object.keys(REVIEWER_FIXTURE_IDS).map((key) => [key, randomUUID()]),
  ) as ReviewerFixtureIds;
}

export interface ReviewerDemoFixture {
  userId: string;
  tripId: string;
  mutualUserId: string;
  travelerIds: [string, string];
  ids: ReviewerFixtureIds;
}

export function assertReviewerResetAllowed(passwordHash: string, confirmedDrained: boolean): void {
  if (passwordHash.trim()) {
    throw new Error("Remove MCP_REVIEWER_PASSWORD_HASH before resetting reviewer data.");
  }
  if (!confirmedDrained) {
    throw new Error("Confirm reviewer login is disabled and all API instances have drained.");
  }
}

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

/**
 * Idempotently seed one fictional reviewer trip. The marker check ensures a
 * mistaken operator command cannot seed an ordinary Journiful database.
 */
export async function seedReviewerDemoFixture(
  database: AppDatabase,
  ids: ReviewerFixtureIds = REVIEWER_FIXTURE_IDS,
): Promise<ReviewerDemoFixture> {
  const [marker] = await database
    .select({ marker: mcpReviewerMetadata.marker })
    .from(mcpReviewerMetadata)
    .where(eq(mcpReviewerMetadata.id, "reviewer"))
    .limit(1);
  if (marker?.marker !== REVIEWER_MARKER) {
    throw new Error("Reviewer fixture refused an unmarked database.");
  }

  const fixtureTripIds = [ids.trip, ids.connectionTrip];
  const reviewerPhoneNumber = ids.reviewer === REVIEWER_FIXTURE_IDS.reviewer
    ? "demo:reviewer-account"
    : `demo:r:${ids.reviewer.replaceAll("-", "").slice(0, 8)}`;
  const startDate = dateOnly(90);
  const endDate = dateOnly(93);

  await database.transaction(async (tx) => {
    await tx.delete(trips).where(inArray(trips.id, fixtureTripIds));

    await tx
      .insert(users)
      .values([
        {
          id: ids.reviewer,
          phoneNumber: reviewerPhoneNumber,
          displayName: "Journiful Reviewer",
        },
        {
          id: ids.travelerOne,
          phoneNumber: "demo:traveler-one",
          displayName: "Morgan Reed",
        },
        {
          id: ids.travelerTwo,
          phoneNumber: "demo:traveler-two",
          displayName: "Taylor Quinn",
        },
        {
          id: ids.mutual,
          phoneNumber: "demo:mutual",
          displayName: "Avery Shore",
        },
      ])
      .onConflictDoUpdate({
        target: users.id,
        set: {
          phoneNumber: sql`excluded.phone_number`,
          displayName: sql`excluded.display_name`,
          status: "active",
          deletedAt: null,
        },
      });

    await tx.insert(trips).values([
      {
        id: ids.trip,
        name: "Portside Weekend",
        destination: "Portland, Maine",
        destinationLat: 43.6591,
        destinationLon: -70.2568,
        placeName: "Portland",
        placeAddress: "Portland, ME, USA",
        startDate,
        endDate,
        preferredTimezone: "America/New_York",
        description: "A long weekend by the harbor with time for good food and a boat tour.",
        createdBy: ids.reviewer,
        allowMembersToAddEvents: true,
        showAllMembers: true,
      },
      {
        id: ids.connectionTrip,
        name: "Demo connection fixture",
        destination: "Boston, Massachusetts",
        preferredTimezone: "America/New_York",
        startDate: dateOnly(-30),
        endDate: dateOnly(-28),
        createdBy: ids.reviewer,
        cancelled: true,
      },
    ]);

    await tx.insert(members).values([
      {
        id: ids.reviewerMember,
        tripId: ids.trip,
        userId: ids.reviewer,
        status: "going",
        isOrganizer: true,
      },
      {
        id: ids.travelerOneMember,
        tripId: ids.trip,
        userId: ids.travelerOne,
        status: "going",
      },
      {
        id: ids.travelerTwoMember,
        tripId: ids.trip,
        userId: ids.travelerTwo,
        status: "maybe",
      },
      {
        id: ids.connectionReviewerMember,
        tripId: ids.connectionTrip,
        userId: ids.reviewer,
        status: "going",
        isOrganizer: true,
      },
      {
        id: ids.mutualMember,
        tripId: ids.connectionTrip,
        userId: ids.mutual,
        status: "going",
      },
    ]);

    await tx.insert(events).values([
      {
        id: ids.eventOne,
        tripId: ids.trip,
        createdBy: ids.reviewer,
        name: "Harbor walk and coffee",
        description: "Start the weekend along the working waterfront.",
        eventType: "outdoors",
        location: "Portland waterfront",
        locationLat: 43.6572,
        locationLon: -70.2501,
        startTime: new Date(dateTime(90, 14)),
        endTime: new Date(dateTime(90, 16)),
        allDay: false,
      },
      {
        id: ids.eventTwo,
        tripId: ids.trip,
        createdBy: ids.travelerOne,
        name: "Casco Bay boat tour",
        description: "A fictional, preplanned harbor cruise.",
        eventType: "arts_and_entertainment",
        location: "Casco Bay Lines terminal",
        locationLat: 43.6557,
        locationLon: -70.2506,
        startTime: new Date(dateTime(91, 15)),
        endTime: new Date(dateTime(91, 17)),
        allDay: false,
      },
    ]);

    await tx.insert(accommodations).values({
      id: ids.stay,
      tripId: ids.trip,
      createdBy: ids.reviewer,
      name: "Harbor House Inn",
      address: "12 Wharf Street, Portland, ME",
      description: "Fictional demo lodging near the Old Port.",
      checkIn: new Date(dateTime(90, 20)),
      checkOut: new Date(dateTime(93, 15)),
    });

    await tx.insert(memberTravel).values([
      {
        id: ids.arrival,
        tripId: ids.trip,
        memberId: ids.reviewerMember,
        travelType: "arrival",
        transportMode: "train",
        departureLocation: "Boston, MA",
        departureTime: new Date(dateTime(90, 9)),
        arrivalLocation: "Portland, ME",
        arrivalTime: new Date(dateTime(90, 12)),
        details: "Demo arrival plan.",
      },
      {
        id: ids.departure,
        tripId: ids.trip,
        memberId: ids.reviewerMember,
        travelType: "departure",
        transportMode: "train",
        departureLocation: "Portland, ME",
        departureTime: new Date(dateTime(93, 11)),
        arrivalLocation: "Boston, MA",
        arrivalTime: new Date(dateTime(93, 14)),
        details: "Demo departure plan.",
      },
    ]);

    await tx.insert(savedPlaces).values({
      id: ids.pinnedPlace,
      tripId: ids.trip,
      createdBy: ids.reviewer,
      name: "Portside Coffee Roasters",
      address: "48 Commercial Street, Portland, ME",
      placeType: "food_and_drink",
      notes: "Fictional pinned place for the demo.",
      pinnedAt: new Date(),
      pinnedBy: ids.reviewer,
    });
  });

  return {
    userId: ids.reviewer,
    tripId: ids.trip,
    mutualUserId: ids.mutual,
    travelerIds: [ids.travelerOne, ids.travelerTwo],
    ids,
  };
}

/**
 * Restore the dedicated reviewer database to its original sample state.
 * Caller must verify that login is disabled and in-flight requests have
 * drained. The marker check makes this destructive operation refuse an
 * unmarked database; the runtime separately verifies isolation from live DB.
 */
export async function resetReviewerDemoFixture(
  database: AppDatabase,
  ids: ReviewerFixtureIds = REVIEWER_FIXTURE_IDS,
): Promise<ReviewerDemoFixture> {
  const [marker] = await database
    .select({ marker: mcpReviewerMetadata.marker })
    .from(mcpReviewerMetadata)
    .where(eq(mcpReviewerMetadata.id, "reviewer"))
    .limit(1);
  if (marker?.marker !== REVIEWER_MARKER) {
    throw new Error("Reviewer reset refused an unmarked database.");
  }

  const fixtureTripIds = [ids.trip, ids.connectionTrip];
  const fixtureUserIds = [ids.reviewer, ids.travelerOne, ids.travelerTwo, ids.mutual];
  await database.transaction(async (tx) => {
    const ownedTrips = await tx.select({ id: trips.id }).from(trips)
      .where(or(
        inArray(trips.id, fixtureTripIds),
        inArray(trips.createdBy, fixtureUserIds),
      ));
    const ownedTripIds = ownedTrips.map(({ id }) => id);
    await tx.delete(mcpWriteProposals).where(or(
      inArray(mcpWriteProposals.actorId, fixtureUserIds),
      inArray(mcpWriteProposals.tripId, ownedTripIds.length ? ownedTripIds : fixtureTripIds),
    ));
    await tx.delete(trips).where(or(
      inArray(trips.id, fixtureTripIds),
      inArray(trips.createdBy, fixtureUserIds),
    ));
    await tx.delete(users).where(inArray(users.id, [
      ids.reviewer,
      ids.travelerOne,
      ids.travelerTwo,
      ids.mutual,
    ]));
  });
  return seedReviewerDemoFixture(database, ids);
}
