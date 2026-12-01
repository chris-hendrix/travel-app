import { eq, inArray, sql } from "drizzle-orm";
import type { AppDatabase } from "@/types/index.js";
import {
  accommodations,
  events,
  members,
  memberTravel,
  mcpReviewerMetadata,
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

export interface ReviewerDemoFixture {
  userId: string;
  tripId: string;
  mutualUserId: string;
  travelerIds: [string, string];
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
): Promise<ReviewerDemoFixture> {
  const [marker] = await database
    .select({ marker: mcpReviewerMetadata.marker })
    .from(mcpReviewerMetadata)
    .where(eq(mcpReviewerMetadata.id, "reviewer"))
    .limit(1);
  if (marker?.marker !== REVIEWER_MARKER) {
    throw new Error("Reviewer fixture refused an unmarked database.");
  }

  const fixtureTripIds = [REVIEWER_FIXTURE_IDS.trip, REVIEWER_FIXTURE_IDS.connectionTrip];
  const startDate = dateOnly(90);
  const endDate = dateOnly(93);

  await database.transaction(async (tx) => {
    await tx.delete(trips).where(inArray(trips.id, fixtureTripIds));

    await tx
      .insert(users)
      .values([
        {
          id: REVIEWER_FIXTURE_IDS.reviewer,
          phoneNumber: "demo:reviewer-account",
          displayName: "Journiful Reviewer",
        },
        {
          id: REVIEWER_FIXTURE_IDS.travelerOne,
          phoneNumber: "demo:traveler-one",
          displayName: "Morgan Reed",
        },
        {
          id: REVIEWER_FIXTURE_IDS.travelerTwo,
          phoneNumber: "demo:traveler-two",
          displayName: "Taylor Quinn",
        },
        {
          id: REVIEWER_FIXTURE_IDS.mutual,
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
        id: REVIEWER_FIXTURE_IDS.trip,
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
        createdBy: REVIEWER_FIXTURE_IDS.reviewer,
        allowMembersToAddEvents: true,
        showAllMembers: true,
      },
      {
        id: REVIEWER_FIXTURE_IDS.connectionTrip,
        name: "Demo connection fixture",
        destination: "Boston, Massachusetts",
        preferredTimezone: "America/New_York",
        startDate: dateOnly(-30),
        endDate: dateOnly(-28),
        createdBy: REVIEWER_FIXTURE_IDS.reviewer,
        cancelled: true,
      },
    ]);

    await tx.insert(members).values([
      {
        id: REVIEWER_FIXTURE_IDS.reviewerMember,
        tripId: REVIEWER_FIXTURE_IDS.trip,
        userId: REVIEWER_FIXTURE_IDS.reviewer,
        status: "going",
        isOrganizer: true,
      },
      {
        id: REVIEWER_FIXTURE_IDS.travelerOneMember,
        tripId: REVIEWER_FIXTURE_IDS.trip,
        userId: REVIEWER_FIXTURE_IDS.travelerOne,
        status: "going",
      },
      {
        id: REVIEWER_FIXTURE_IDS.travelerTwoMember,
        tripId: REVIEWER_FIXTURE_IDS.trip,
        userId: REVIEWER_FIXTURE_IDS.travelerTwo,
        status: "maybe",
      },
      {
        id: REVIEWER_FIXTURE_IDS.connectionReviewerMember,
        tripId: REVIEWER_FIXTURE_IDS.connectionTrip,
        userId: REVIEWER_FIXTURE_IDS.reviewer,
        status: "going",
        isOrganizer: true,
      },
      {
        id: REVIEWER_FIXTURE_IDS.mutualMember,
        tripId: REVIEWER_FIXTURE_IDS.connectionTrip,
        userId: REVIEWER_FIXTURE_IDS.mutual,
        status: "going",
      },
    ]);

    await tx.insert(events).values([
      {
        id: REVIEWER_FIXTURE_IDS.eventOne,
        tripId: REVIEWER_FIXTURE_IDS.trip,
        createdBy: REVIEWER_FIXTURE_IDS.reviewer,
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
        id: REVIEWER_FIXTURE_IDS.eventTwo,
        tripId: REVIEWER_FIXTURE_IDS.trip,
        createdBy: REVIEWER_FIXTURE_IDS.travelerOne,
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
      id: REVIEWER_FIXTURE_IDS.stay,
      tripId: REVIEWER_FIXTURE_IDS.trip,
      createdBy: REVIEWER_FIXTURE_IDS.reviewer,
      name: "Harbor House Inn",
      address: "12 Wharf Street, Portland, ME",
      description: "Fictional demo lodging near the Old Port.",
      checkIn: new Date(dateTime(90, 20)),
      checkOut: new Date(dateTime(93, 15)),
    });

    await tx.insert(memberTravel).values([
      {
        id: REVIEWER_FIXTURE_IDS.arrival,
        tripId: REVIEWER_FIXTURE_IDS.trip,
        memberId: REVIEWER_FIXTURE_IDS.reviewerMember,
        travelType: "arrival",
        transportMode: "train",
        departureLocation: "Boston, MA",
        departureTime: new Date(dateTime(90, 9)),
        arrivalLocation: "Portland, ME",
        arrivalTime: new Date(dateTime(90, 12)),
        details: "Demo arrival plan.",
      },
      {
        id: REVIEWER_FIXTURE_IDS.departure,
        tripId: REVIEWER_FIXTURE_IDS.trip,
        memberId: REVIEWER_FIXTURE_IDS.reviewerMember,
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
      id: REVIEWER_FIXTURE_IDS.pinnedPlace,
      tripId: REVIEWER_FIXTURE_IDS.trip,
      createdBy: REVIEWER_FIXTURE_IDS.reviewer,
      name: "Portside Coffee Roasters",
      address: "48 Commercial Street, Portland, ME",
      placeType: "food_and_drink",
      notes: "Fictional pinned place for the demo.",
      pinnedAt: new Date(),
      pinnedBy: REVIEWER_FIXTURE_IDS.reviewer,
    });
  });

  return {
    userId: REVIEWER_FIXTURE_IDS.reviewer,
    tripId: REVIEWER_FIXTURE_IDS.trip,
    mutualUserId: REVIEWER_FIXTURE_IDS.mutual,
    travelerIds: [REVIEWER_FIXTURE_IDS.travelerOne, REVIEWER_FIXTURE_IDS.travelerTwo],
  };
}
