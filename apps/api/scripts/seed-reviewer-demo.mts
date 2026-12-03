import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { db, pool } from "../src/config/database.js";
import * as schema from "../src/db/schema/index.js";
import {
  REVIEWER_DEMO_PHONE,
  REVIEWER_DEMO_USER_ID,
} from "../src/services/phone-auth.js";

export const REVIEWER_DEMO_TRIP_ID = "10000000-0000-4000-8000-000000000002";
export const REVIEWER_DEMO_MEMBER_ID = "10000000-0000-4000-8000-000000000003";
export const REVIEWER_DEMO_EVENT_ID = "10000000-0000-4000-8000-000000000004";
export const REVIEWER_DEMO_STAY_ID = "10000000-0000-4000-8000-000000000005";
export const REVIEWER_DEMO_TRAVEL_ID = "10000000-0000-4000-8000-000000000006";
export const REVIEWER_DEMO_PLACE_ID = "10000000-0000-4000-8000-000000000007";
export const REVIEWER_DEMO_NAME = "Journiful Demo";
export { REVIEWER_DEMO_PHONE, REVIEWER_DEMO_USER_ID };

type Database = NodePgDatabase<typeof schema>;

async function ensureDemoUser(database: Database) {
  const matches = await database
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, REVIEWER_DEMO_USER_ID))
    .limit(1);
  const byPhone = await database
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.phoneNumber, REVIEWER_DEMO_PHONE))
    .limit(1);

  if (matches[0]) {
    const user = matches[0];
    if (user.phoneNumber !== REVIEWER_DEMO_PHONE || user.role !== "user") {
      throw new Error("Fixed demo user ID belongs to a different account");
    }
    if (user.status !== "active" || user.deletedAt !== null) {
      throw new Error("Fixed demo account is not active; refusing to change its state");
    }
    return;
  }
  if (byPhone[0]) {
    throw new Error("Fixed demo phone belongs to a different account");
  }

  await database.insert(schema.users).values({
    id: REVIEWER_DEMO_USER_ID,
    phoneNumber: REVIEWER_DEMO_PHONE,
    displayName: REVIEWER_DEMO_NAME,
    role: "user",
    status: "active",
  });
}

async function upsertFixture(database: Database) {
  const tripCollision = await database
    .select({ id: schema.trips.id, createdBy: schema.trips.createdBy })
    .from(schema.trips)
    .where(eq(schema.trips.id, REVIEWER_DEMO_TRIP_ID))
    .limit(1);
  if (tripCollision[0] && tripCollision[0].createdBy !== REVIEWER_DEMO_USER_ID) {
    throw new Error("Fixed demo trip ID is already owned by another account");
  }

  const [memberCollision, eventCollision, stayCollision, travelCollision, placeCollision] = await Promise.all([
    database.select({ tripId: schema.members.tripId, userId: schema.members.userId })
      .from(schema.members).where(eq(schema.members.id, REVIEWER_DEMO_MEMBER_ID)).limit(1),
    database.select({ tripId: schema.events.tripId, createdBy: schema.events.createdBy })
      .from(schema.events).where(eq(schema.events.id, REVIEWER_DEMO_EVENT_ID)).limit(1),
    database.select({ tripId: schema.accommodations.tripId, createdBy: schema.accommodations.createdBy })
      .from(schema.accommodations).where(eq(schema.accommodations.id, REVIEWER_DEMO_STAY_ID)).limit(1),
    database.select({ tripId: schema.memberTravel.tripId, memberId: schema.memberTravel.memberId })
      .from(schema.memberTravel).where(eq(schema.memberTravel.id, REVIEWER_DEMO_TRAVEL_ID)).limit(1),
    database.select({ tripId: schema.savedPlaces.tripId, createdBy: schema.savedPlaces.createdBy })
      .from(schema.savedPlaces).where(eq(schema.savedPlaces.id, REVIEWER_DEMO_PLACE_ID)).limit(1),
  ]);
  if (memberCollision[0] && (memberCollision[0].tripId !== REVIEWER_DEMO_TRIP_ID || memberCollision[0].userId !== REVIEWER_DEMO_USER_ID)) {
    throw new Error("Fixed demo member ID belongs to another record");
  }
  if (eventCollision[0] && (eventCollision[0].tripId !== REVIEWER_DEMO_TRIP_ID || eventCollision[0].createdBy !== REVIEWER_DEMO_USER_ID)) {
    throw new Error("Fixed demo event ID belongs to another record");
  }
  if (stayCollision[0] && (stayCollision[0].tripId !== REVIEWER_DEMO_TRIP_ID || stayCollision[0].createdBy !== REVIEWER_DEMO_USER_ID)) {
    throw new Error("Fixed demo stay ID belongs to another record");
  }
  if (travelCollision[0] && (travelCollision[0].tripId !== REVIEWER_DEMO_TRIP_ID || travelCollision[0].memberId !== REVIEWER_DEMO_MEMBER_ID)) {
    throw new Error("Fixed demo travel ID belongs to another record");
  }
  if (placeCollision[0] && (placeCollision[0].tripId !== REVIEWER_DEMO_TRIP_ID || placeCollision[0].createdBy !== REVIEWER_DEMO_USER_ID)) {
    throw new Error("Fixed demo place ID belongs to another record");
  }

  const startDate = new Date();
  startDate.setUTCDate(startDate.getUTCDate() + 30);
  const endDate = new Date(startDate);
  endDate.setUTCDate(endDate.getUTCDate() + 2);
  const dateOnly = (date: Date) => date.toISOString().slice(0, 10);
  const startTime = new Date(startDate);
  startTime.setUTCHours(15, 0, 0, 0);
  const endTime = new Date(startDate);
  endTime.setUTCHours(17, 0, 0, 0);

  await database.insert(schema.trips).values({
    id: REVIEWER_DEMO_TRIP_ID,
    name: "Portside Weekend",
    destination: "Portland, Maine",
    destinationLat: 43.6591,
    destinationLon: -70.2568,
    placeName: "Portland, Maine",
    startDate: dateOnly(startDate),
    endDate: dateOnly(endDate),
    preferredTimezone: "America/New_York",
    description: "A fictional sample weekend exploring the coast and Old Port.",
    createdBy: REVIEWER_DEMO_USER_ID,
    allowMembersToAddEvents: true,
    showAllMembers: true,
  }).onConflictDoUpdate({
    target: schema.trips.id,
    set: {
      name: "Portside Weekend",
      destination: "Portland, Maine",
      destinationLat: 43.6591,
      destinationLon: -70.2568,
      placeName: "Portland, Maine",
      startDate: dateOnly(startDate),
      endDate: dateOnly(endDate),
      preferredTimezone: "America/New_York",
      description: "A fictional sample weekend exploring the coast and Old Port.",
      allowMembersToAddEvents: true,
      showAllMembers: true,
      updatedAt: new Date(),
    },
  });

  await database.insert(schema.members).values({
    id: REVIEWER_DEMO_MEMBER_ID,
    tripId: REVIEWER_DEMO_TRIP_ID,
    userId: REVIEWER_DEMO_USER_ID,
    isOrganizer: true,
  }).onConflictDoUpdate({
    target: schema.members.id,
    set: { tripId: REVIEWER_DEMO_TRIP_ID, userId: REVIEWER_DEMO_USER_ID, isOrganizer: true },
  });

  await database.insert(schema.events).values({
    id: REVIEWER_DEMO_EVENT_ID,
    tripId: REVIEWER_DEMO_TRIP_ID,
    createdBy: REVIEWER_DEMO_USER_ID,
    name: "Harbor Walk",
    description: "Meet at the waterfront for a relaxed walk.",
    eventType: "outdoors",
    location: "Portland Waterfront, Portland, ME",
    locationLat: 43.6565,
    locationLon: -70.2502,
    startTime,
    endTime,
  }).onConflictDoUpdate({
    target: schema.events.id,
    set: { tripId: REVIEWER_DEMO_TRIP_ID, createdBy: REVIEWER_DEMO_USER_ID, name: "Harbor Walk", startTime, endTime, deletedAt: null },
  });

  await database.insert(schema.accommodations).values({
    id: REVIEWER_DEMO_STAY_ID,
    tripId: REVIEWER_DEMO_TRIP_ID,
    createdBy: REVIEWER_DEMO_USER_ID,
    name: "Old Port Guesthouse",
    address: "Fictional address, Portland, ME",
    description: "Sample lodging for the demo itinerary.",
    checkIn: startTime,
    checkOut: new Date(endDate.getTime() + 15 * 60 * 60 * 1000),
  }).onConflictDoUpdate({
    target: schema.accommodations.id,
    set: { tripId: REVIEWER_DEMO_TRIP_ID, createdBy: REVIEWER_DEMO_USER_ID, name: "Old Port Guesthouse", deletedAt: null },
  });

  await database.insert(schema.memberTravel).values({
    id: REVIEWER_DEMO_TRAVEL_ID,
    tripId: REVIEWER_DEMO_TRIP_ID,
    memberId: REVIEWER_DEMO_MEMBER_ID,
    travelType: "arrival",
    transportMode: "train",
    departureLocation: "Boston, MA",
    departureTime: new Date(startTime.getTime() - 4 * 60 * 60 * 1000),
    arrivalLocation: "Portland, ME",
    arrivalTime: startTime,
    details: "Fictional sample travel details.",
  }).onConflictDoUpdate({
    target: schema.memberTravel.id,
    set: { tripId: REVIEWER_DEMO_TRIP_ID, memberId: REVIEWER_DEMO_MEMBER_ID, travelType: "arrival", transportMode: "train", deletedAt: null },
  });

  await database.insert(schema.savedPlaces).values({
    id: REVIEWER_DEMO_PLACE_ID,
    tripId: REVIEWER_DEMO_TRIP_ID,
    createdBy: REVIEWER_DEMO_USER_ID,
    name: "East End Beach",
    address: "Eastern Promenade, Portland, ME",
    placeType: "outdoors",
    notes: "Fictional sample pinned place.",
    pinnedAt: new Date(),
    pinnedBy: REVIEWER_DEMO_USER_ID,
  }).onConflictDoUpdate({
    target: schema.savedPlaces.id,
    set: { tripId: REVIEWER_DEMO_TRIP_ID, createdBy: REVIEWER_DEMO_USER_ID, name: "East End Beach", pinnedAt: new Date(), pinnedBy: REVIEWER_DEMO_USER_ID },
  });
}

export async function seedReviewerDemo(database: Database = db) {
  await database.transaction(async (tx) => {
    await ensureDemoUser(tx as Database);
    await upsertFixture(tx as Database);
  });
}

export async function resetReviewerDemo(database: Database = db) {
  await database.transaction(async (tx) => {
    await ensureDemoUser(tx as Database);
    const trip = await tx
      .select({ createdBy: schema.trips.createdBy })
      .from(schema.trips)
      .where(eq(schema.trips.id, REVIEWER_DEMO_TRIP_ID))
      .limit(1);
    if (trip[0] && trip[0].createdBy !== REVIEWER_DEMO_USER_ID) {
      throw new Error("Fixed demo trip ID is not owned by the demo account; refusing reset");
    }
    await tx.delete(schema.trips).where(and(
      eq(schema.trips.id, REVIEWER_DEMO_TRIP_ID),
      eq(schema.trips.createdBy, REVIEWER_DEMO_USER_ID),
    ));
    await upsertFixture(tx as Database);
  });
}

async function main() {
  const reset = process.argv.includes("--reset");
  if (reset) await resetReviewerDemo();
  else await seedReviewerDemo();
  console.log(`Reviewer demo account ${reset ? "reset" : "seeded"}: ${REVIEWER_DEMO_PHONE}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : "Demo seed failed");
    await pool.end();
    process.exitCode = 1;
  }).finally(() => pool.end());
}
