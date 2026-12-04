import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/config/database.js";
import {
  accommodations,
  events,
  memberTravel,
  members,
  savedPlaces,
  trips,
  users,
} from "@/db/schema/index.js";
import {
  REVIEWER_DEMO_PHONE,
  REVIEWER_DEMO_EVENT_ID,
  REVIEWER_DEMO_TRIP_ID,
  REVIEWER_DEMO_USER_ID,
  resetReviewerDemo,
  seedReviewerDemo,
} from "../../scripts/seed-reviewer-demo.mts";
import { generateUniquePhone } from "../test-utils.js";
import { acquireReviewerDemoTestLock } from "../reviewer-demo-lock.js";

let releaseReviewerDemoTestLock: (() => Promise<void>) | undefined;

beforeAll(async () => {
  releaseReviewerDemoTestLock = await acquireReviewerDemoTestLock();
});

afterAll(async () => {
  await releaseReviewerDemoTestLock?.();
});

async function removeDemoFixture() {
  const [trip] = await db
    .select({ id: trips.id, createdBy: trips.createdBy })
    .from(trips)
    .where(eq(trips.id, REVIEWER_DEMO_TRIP_ID))
    .limit(1);
  if (trip?.createdBy === REVIEWER_DEMO_USER_ID) {
    await db.delete(trips).where(eq(trips.id, REVIEWER_DEMO_TRIP_ID));
  }

  const [user] = await db
    .select({ id: users.id, phoneNumber: users.phoneNumber })
    .from(users)
    .where(eq(users.id, REVIEWER_DEMO_USER_ID))
    .limit(1);
  if (user?.phoneNumber === REVIEWER_DEMO_PHONE) {
    await db
      .update(users)
      .set({
        displayName: "Journiful Demo",
        role: "user",
        status: "active",
        deletedAt: null,
      })
      .where(eq(users.id, REVIEWER_DEMO_USER_ID));
  }
}

describe("reviewer demo seed", () => {
  beforeEach(removeDemoFixture);
  afterEach(removeDemoFixture);

  it("seeds one ordinary account with a trip, event, stay, travel leg, and pinned place idempotently", async () => {
    await seedReviewerDemo(db);
    await seedReviewerDemo(db);

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, REVIEWER_DEMO_USER_ID))
      .limit(1);
    expect(user).toMatchObject({
      id: REVIEWER_DEMO_USER_ID,
      phoneNumber: REVIEWER_DEMO_PHONE,
      role: "user",
      status: "active",
      deletedAt: null,
    });

    const [trip] = await db
      .select()
      .from(trips)
      .where(eq(trips.id, REVIEWER_DEMO_TRIP_ID))
      .limit(1);
    expect(trip).toMatchObject({
      id: REVIEWER_DEMO_TRIP_ID,
      createdBy: REVIEWER_DEMO_USER_ID,
      name: "Portside Weekend",
    });

    const [memberRows, eventRows, stayRows, travelRows, placeRows] =
      await Promise.all([
        db.select().from(members).where(eq(members.tripId, REVIEWER_DEMO_TRIP_ID)),
        db.select().from(events).where(eq(events.tripId, REVIEWER_DEMO_TRIP_ID)),
        db.select().from(accommodations).where(eq(accommodations.tripId, REVIEWER_DEMO_TRIP_ID)),
        db.select().from(memberTravel).where(eq(memberTravel.tripId, REVIEWER_DEMO_TRIP_ID)),
        db.select().from(savedPlaces).where(eq(savedPlaces.tripId, REVIEWER_DEMO_TRIP_ID)),
      ]);

    expect(memberRows).toHaveLength(1);
    expect(memberRows[0]).toMatchObject({ userId: REVIEWER_DEMO_USER_ID, isOrganizer: true });
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]).toMatchObject({ createdBy: REVIEWER_DEMO_USER_ID, name: "Harbor Walk" });
    expect(stayRows).toHaveLength(1);
    expect(stayRows[0]).toMatchObject({ createdBy: REVIEWER_DEMO_USER_ID, name: "Old Port Guesthouse" });
    expect(travelRows).toHaveLength(1);
    expect(travelRows[0]).toMatchObject({ memberId: memberRows[0]!.id, travelType: "arrival" });
    expect(placeRows).toHaveLength(1);
    expect(placeRows[0]).toMatchObject({ createdBy: REVIEWER_DEMO_USER_ID, name: "East End Beach", pinnedBy: REVIEWER_DEMO_USER_ID });
  });

  it("resets only the fixed fixture trip and leaves other users and demo-owned trips intact", async () => {
    const [otherUser] = await db
      .insert(users)
      .values({ phoneNumber: generateUniquePhone(), displayName: "Unrelated User" })
      .returning();
    const unrelatedTripId = "10000000-0000-4000-8000-000000000099";
    const demoUserTripId = "10000000-0000-4000-8000-000000000098";

    try {
      await seedReviewerDemo(db);
      const [demoUserTrip] = await db
        .insert(trips)
        .values({
          id: demoUserTripId,
          name: "A trip created during the demo",
          destination: "Boston",
          preferredTimezone: "America/New_York",
          createdBy: REVIEWER_DEMO_USER_ID,
        })
        .returning();
      const [unrelatedTrip] = await db
        .insert(trips)
        .values({
          id: unrelatedTripId,
          name: "Unrelated trip",
          destination: "Chicago",
          preferredTimezone: "America/Chicago",
          createdBy: otherUser!.id,
        })
        .returning();

      await resetReviewerDemo(db);

      const remainingTrips = await db
        .select({ id: trips.id })
        .from(trips)
        .where(inArray(trips.id, [demoUserTrip!.id, unrelatedTrip!.id]));
      expect(remainingTrips.map(({ id }) => id).sort()).toEqual(
        [demoUserTrip!.id, unrelatedTrip!.id].sort(),
      );

      const [seedTripAfterReset] = await db
        .select({ id: trips.id, createdBy: trips.createdBy })
        .from(trips)
        .where(eq(trips.id, REVIEWER_DEMO_TRIP_ID))
        .limit(1);
      expect(seedTripAfterReset).toMatchObject({
        id: REVIEWER_DEMO_TRIP_ID,
        createdBy: REVIEWER_DEMO_USER_ID,
      });
      const [preservedUser] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, otherUser!.id))
        .limit(1);
      expect(preservedUser?.id).toBe(otherUser!.id);
    } finally {
      await db.delete(trips).where(eq(trips.id, demoUserTripId));
      await db.delete(trips).where(eq(trips.id, unrelatedTripId));
      await db.delete(users).where(eq(users.id, otherUser!.id));
    }
  });

  it("refuses to reset a trip with the fixed fixture ID owned by another account", async () => {
    const [otherUser] = await db
      .insert(users)
      .values({ phoneNumber: generateUniquePhone(), displayName: "Fixture Collision User" })
      .returning();

    try {
      await db.insert(trips).values({
        id: REVIEWER_DEMO_TRIP_ID,
        name: "Do not delete this trip",
        destination: "Seattle",
        preferredTimezone: "America/Los_Angeles",
        createdBy: otherUser!.id,
      });

      await expect(resetReviewerDemo(db)).rejects.toThrow(/owned by the demo account/);

      const [trip] = await db
        .select({ createdBy: trips.createdBy, name: trips.name })
        .from(trips)
        .where(eq(trips.id, REVIEWER_DEMO_TRIP_ID))
        .limit(1);
      expect(trip).toMatchObject({
        createdBy: otherUser!.id,
        name: "Do not delete this trip",
      });
    } finally {
      await db.delete(trips).where(
        and(eq(trips.id, REVIEWER_DEMO_TRIP_ID), eq(trips.createdBy, otherUser!.id)),
      );
      await db.delete(users).where(eq(users.id, otherUser!.id));
    }
  });

  it("refuses to overwrite a fixed child fixture ID owned by another trip", async () => {
    const [otherUser] = await db
      .insert(users)
      .values({ phoneNumber: generateUniquePhone(), displayName: "Child Collision User" })
      .returning();
    const unrelatedTripId = "10000000-0000-4000-8000-000000000097";

    try {
      await db.insert(trips).values({
        id: unrelatedTripId,
        name: "Unrelated trip",
        destination: "Chicago",
        preferredTimezone: "America/Chicago",
        createdBy: otherUser!.id,
      });
      await db.insert(events).values({
        id: REVIEWER_DEMO_EVENT_ID,
        tripId: unrelatedTripId,
        createdBy: otherUser!.id,
        name: "Preserve this event",
        eventType: "misc",
        startTime: new Date("2027-01-01T15:00:00Z"),
      });

      await expect(seedReviewerDemo(db)).rejects.toThrow(/Fixed demo event ID belongs to another record/);

      const [event] = await db
        .select({ tripId: events.tripId, createdBy: events.createdBy, name: events.name })
        .from(events)
        .where(eq(events.id, REVIEWER_DEMO_EVENT_ID))
        .limit(1);
      expect(event).toMatchObject({
        tripId: unrelatedTripId,
        createdBy: otherUser!.id,
        name: "Preserve this event",
      });
    } finally {
      await db.delete(events).where(eq(events.id, REVIEWER_DEMO_EVENT_ID));
      await db.delete(trips).where(eq(trips.id, unrelatedTripId));
      await db.delete(users).where(eq(users.id, otherUser!.id));
    }
  });
});
