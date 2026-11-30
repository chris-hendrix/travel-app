import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { db } from "@/config/database.js";
import {
  users,
  trips,
  members,
  invitations,
  events,
  memberTravel,
  payments,
  paymentParticipants,
  notificationPreferences,
  notifications,
  rateLimitEntries,
} from "@/db/schema/index.js";
import { eq, or, and, sql } from "drizzle-orm";
import { InvitationService } from "@/services/invitation.service.js";
import { loadTripSplits } from "@/services/payment-split.js";
import { PermissionsService } from "@/services/permissions.service.js";
import { SMSService } from "@/services/sms.service.js";
import { NotificationService } from "@/services/notification.service.js";
import { generateUniquePhone } from "../test-utils.js";
import {
  PermissionDeniedError,
  TripNotFoundError,
  MemberLimitExceededError,
  InvitationNotFoundError,
  MemberNotFoundError,
  CannotRemoveCreatorError,
  LastOrganizerError,
  MemberHasPaymentsError,
  NotAMutualError,
} from "@/errors.js";
import { QUEUE } from "@/queues/types.js";
import type { PgBoss } from "pg-boss";
import { incrementRateLimitCounter } from "@/db/rate-limit-counter.js";
import { InvitationRateLimitError } from "@/errors.js";

// Create service instances with db for testing
const permissionsService = new PermissionsService(db);
const smsService = new SMSService();
const notificationService = new NotificationService(db);
const invitationService = new InvitationService(
  db,
  permissionsService,
  smsService,
  notificationService,
);

describe("invitation.service", () => {
  // Use unique test data for each test run to enable parallel execution
  let testOrganizerPhone: string;
  let testMemberPhone: string;
  let testNonMemberPhone: string;

  let testOrganizerId: string;
  let testMemberId: string;
  let testNonMemberId: string;

  let testTripId: string;
  let extraTripIds: string[] = [];

  // Clean up test data (safe for parallel execution)
  const cleanup = async () => {
    for (const tripId of extraTripIds) {
      await db.delete(invitations).where(eq(invitations.tripId, tripId));
      await db.delete(members).where(eq(members.tripId, tripId));
      await db.delete(trips).where(eq(trips.id, tripId));
    }
    extraTripIds = [];
    // Delete in reverse order of foreign key dependencies.
    // payments/member-scoped rows first: payment_participants.member_id is
    // ON DELETE RESTRICT, so participant rows must go before members.
    if (testTripId) {
      await db
        .delete(notifications)
        .where(eq(notifications.tripId, testTripId));
      await db
        .delete(notificationPreferences)
        .where(eq(notificationPreferences.tripId, testTripId));
      await db.delete(invitations).where(eq(invitations.tripId, testTripId));
      await db.delete(events).where(eq(events.tripId, testTripId));
      const tripPaymentIds = (
        await db
          .select({ id: payments.id })
          .from(payments)
          .where(eq(payments.tripId, testTripId))
      ).map((r) => r.id);
      for (const pid of tripPaymentIds) {
        await db
          .delete(paymentParticipants)
          .where(eq(paymentParticipants.paymentId, pid));
      }
      await db.delete(payments).where(eq(payments.tripId, testTripId));
      await db.delete(memberTravel).where(eq(memberTravel.tripId, testTripId));
      await db.delete(members).where(eq(members.tripId, testTripId));
      await db.delete(trips).where(eq(trips.id, testTripId));
    }

    const phoneNumbers = [
      testOrganizerPhone,
      testMemberPhone,
      testNonMemberPhone,
    ].filter(Boolean);

    if (phoneNumbers.length > 0) {
      await db
        .delete(users)
        .where(
          or(...phoneNumbers.map((phone) => eq(users.phoneNumber, phone))),
        );
    }
  };

  beforeEach(async () => {
    // Generate unique phone numbers for this test run
    testOrganizerPhone = generateUniquePhone();
    testMemberPhone = generateUniquePhone();
    testNonMemberPhone = generateUniquePhone();

    // Clean up any existing data
    await cleanup();

    // Create test users
    const organizerResult = await db
      .insert(users)
      .values({
        phoneNumber: testOrganizerPhone,
        displayName: "Test Organizer",
        timezone: "UTC",
      })
      .returning();
    testOrganizerId = organizerResult[0].id;

    const memberResult = await db
      .insert(users)
      .values({
        phoneNumber: testMemberPhone,
        displayName: "Test Member",
        timezone: "UTC",
      })
      .returning();
    testMemberId = memberResult[0].id;

    const nonMemberResult = await db
      .insert(users)
      .values({
        phoneNumber: testNonMemberPhone,
        displayName: "Test Non-Member",
        timezone: "UTC",
      })
      .returning();
    testNonMemberId = nonMemberResult[0].id;

    // Create a test trip
    const tripResult = await db
      .insert(trips)
      .values({
        name: "Test Trip",
        destination: "Test Destination",
        preferredTimezone: "UTC",
        createdBy: testOrganizerId,
      })
      .returning();
    testTripId = tripResult[0].id;

    // Add organizer as member with isOrganizer: true and status: "going"
    await db.insert(members).values({
      tripId: testTripId,
      userId: testOrganizerId,
      status: "going",
      isOrganizer: true,
    });

    // Add regular member with status: "going"
    await db.insert(members).values({
      tripId: testTripId,
      userId: testMemberId,
      status: "going",
    });
  });

  afterEach(cleanup);

  describe("getInvitationPreview", () => {
    /**
     * The public invite page is the one route that answers to nobody: no
     * `authenticate`, no cookie, a UUID in the URL and that is all. So the
     * things these tests hold are the privacy line as much as the shape —
     * the trip's *breadth* (cover, prose, two counts) is public, and its
     * *contents* (who is going, what is planned, where they are staying)
     * are not.
     */
    const invitePending = async () => {
      const [invitation] = await db
        .insert(invitations)
        .values({
          tripId: testTripId,
          inviterId: testOrganizerId,
          inviteePhone: generateUniquePhone(),
          status: "pending",
        })
        .returning();
      return invitation;
    };

    it("returns the trip's breadth for a pending invitation", async () => {
      await db
        .update(trips)
        .set({
          description: "Eight days on the Dalmatian coast.",
          coverImageUrl: "/uploads/covers/croatia.jpg",
          startDate: "2026-06-04",
          endDate: "2026-06-12",
        })
        .where(eq(trips.id, testTripId));

      // A fourth member who has not answered Going; the setup's two are both
      // `going`. Asserted below as "3", because this count is the roster and
      // not attendance — the same number the trip card renders as `going`
      // (`trip.service.ts:getMemberCount` → `lib/mapping.ts`), so filtering to
      // `status = 'going'` here would promise a smaller trip than the one the
      // reader lands on.
      await db.insert(members).values({
        tripId: testTripId,
        guestDisplayName: "Undecided",
        status: "no_response",
      });

      const invitation = await invitePending();

      const preview = await invitationService.getInvitationPreview(
        invitation.id,
      );

      expect(preview).toMatchObject({
        tripName: "Test Trip",
        destination: "Test Destination",
        startDate: "2026-06-04",
        endDate: "2026-06-12",
        inviterName: "Test Organizer",
        tripId: testTripId,
        description: "Eight days on the Dalmatian coast.",
        coverImageUrl: "/uploads/covers/croatia.jpg",
        // The organizer, the regular member the setup adds, and the
        // undecided third — a roster count, deliberately.
        memberCount: 3,
        eventCount: 0,
      });
    });

    it("carries no roster names, and reports roster size not attendance", async () => {
      // The shape a stranger must never be handed: `members` holds guest rows
      // for invitations that were never answered, and the read layer presents
      // those as INVITED. Counting rows would turn them into attendees.
      await db.insert(members).values({
        tripId: testTripId,
        guestDisplayName: "Pending Guest",
        status: "no_response",
      });

      const invitation = await invitePending();

      const preview = await invitationService.getInvitationPreview(
        invitation.id,
      );

      // Membership is a count, never a list: the regular member the setup
      // added must not be named anywhere in a body anyone on the internet can
      // GET. The *organizer* is named on purpose — the card's whole premise is
      // "Ana invited you" — so only the roster stays out of it.
      const serialised = JSON.stringify(preview);
      expect(serialised).not.toContain("Test Member");
      expect(serialised).not.toContain("Pending Guest");
      expect(preview).not.toHaveProperty("memberNames");
      expect(preview).not.toHaveProperty("members");

      // The roster size, which includes the pending guest row above: the
      // number is `count(*)` so that it matches the trip card's `going`.
      expect(preview).toMatchObject({ memberCount: 3 });

      const { inviteePhone } = preview as { inviteePhone: string };
      expect(inviteePhone).toMatch(/^\+\**\d{4}$/);
      expect(inviteePhone.slice(-4)).toBe(invitation.inviteePhone.slice(-4));
    });

    it("counts live events only", async () => {
      await db.insert(events).values([
        {
          tripId: testTripId,
          createdBy: testOrganizerId,
          name: "Boat day",
          eventType: "outdoors",
          startTime: new Date("2026-06-05T10:00:00Z"),
        },
        {
          tripId: testTripId,
          createdBy: testOrganizerId,
          name: "Deleted dinner",
          eventType: "food_and_drink",
          startTime: new Date("2026-06-06T19:00:00Z"),
          deletedAt: new Date(),
          deletedBy: testOrganizerId,
        },
      ]);

      const invitation = await invitePending();

      const preview = await invitationService.getInvitationPreview(
        invitation.id,
      );

      // The soft-deleted event is not part of what a stranger is promised.
      expect(preview).toMatchObject({ eventCount: 1 });
    });

    it("returns a redirect hint for an already-accepted invitation", async () => {
      const [invitation] = await db
        .insert(invitations)
        .values({
          tripId: testTripId,
          inviterId: testOrganizerId,
          inviteePhone: generateUniquePhone(),
          status: "accepted",
        })
        .returning();

      const preview = await invitationService.getInvitationPreview(
        invitation.id,
      );

      expect(preview).toEqual({ status: "accepted", tripId: testTripId });
    });

    it("returns null for an unknown invitation", async () => {
      const preview = await invitationService.getInvitationPreview(
        "00000000-0000-4000-8000-000000000000",
      );

      expect(preview).toBeNull();
    });
  });

  describe("createInvitations", () => {
    it("caps invitation SMS per recipient across trips and rolls back a concurrent loser", async () => {
      const makeTrip = async (name: string) => {
        const [trip] = await db.insert(trips).values({
          name,
          destination: "Rome",
          preferredTimezone: "Europe/Rome",
          createdBy: testOrganizerId,
        }).returning();
        await db.insert(members).values({ tripId: trip!.id, userId: testOrganizerId, status: "going", isOrganizer: true });
        extraTripIds.push(trip!.id);
        return trip!.id;
      };
      const otherTripId = await makeTrip("Second test trip");
      const concurrentTripOne = await makeTrip("Concurrent test trip one");
      const concurrentTripTwo = await makeTrip("Concurrent test trip two");
      const phone = generateUniquePhone();

      await invitationService.createInvitations(testOrganizerId, testTripId, [phone]);
      await invitationService.createInvitations(testOrganizerId, otherTripId, [phone]);
      const concurrentPhone = generateUniquePhone();
      await invitationService.createInvitations(testOrganizerId, testTripId, [concurrentPhone]);
      await invitationService.createInvitations(testOrganizerId, otherTripId, [concurrentPhone]);
      const recipientKey = `invitation:recipient:${createHash("sha256").update(concurrentPhone).digest("hex")}`;
      const beforeConcurrent = await db.select().from(rateLimitEntries).where(eq(rateLimitEntries.key, recipientKey));
      expect(beforeConcurrent[0]?.count).toBe(2);
      const results = await Promise.allSettled([
        invitationService.createInvitations(testOrganizerId, concurrentTripOne, [concurrentPhone]),
        invitationService.createInvitations(testOrganizerId, concurrentTripTwo, [concurrentPhone]),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      const concurrentRows = await db.select().from(invitations).where(eq(invitations.inviteePhone, concurrentPhone));
      expect(concurrentRows).toHaveLength(3);
    });

    it("does not charge invitation budgets for skipped recipients", async () => {
      const rateRowsBefore = await db.select().from(rateLimitEntries).where(sql`key LIKE ${`invitation:organizer:${testOrganizerId}:%`}`);
      const result = await invitationService.createInvitations(testOrganizerId, testTripId, [testOrganizerPhone]);
      expect(result.invitations).toHaveLength(0);
      const rateRowsAfter = await db.select().from(rateLimitEntries).where(sql`key LIKE ${`invitation:organizer:${testOrganizerId}:%`}`);
      expect(rateRowsAfter).toHaveLength(rateRowsBefore.length);
    });

    it("blocks exhausted recipient SMS before queueing and rolls back membership and invitation rows", async () => {
      const recipientKey = `invitation:recipient:${createHash("sha256").update(testNonMemberPhone).digest("hex")}`;
      for (let i = 0; i < 3; i++) await incrementRateLimitCounter(db, recipientKey, 24 * 60 * 60 * 1000);
      const insert = vi.fn();
      const sendMessage = vi.spyOn(smsService, "sendMessage");
      const service = new InvitationService(
        db,
        permissionsService,
        smsService,
        notificationService,
        undefined,
        { insert } as unknown as PgBoss,
      );

      await expect(service.createInvitations(testOrganizerId, testTripId, [testNonMemberPhone]))
        .rejects.toThrow(InvitationRateLimitError);
      expect(insert).not.toHaveBeenCalled();
      expect(sendMessage).not.toHaveBeenCalled();
      expect(await db.select().from(invitations).where(and(eq(invitations.tripId, testTripId), eq(invitations.inviteePhone, testNonMemberPhone)))).toHaveLength(0);
      expect(await db.select().from(members).where(and(eq(members.tripId, testTripId), eq(members.userId, testNonMemberId)))).toHaveLength(0);
      sendMessage.mockRestore();
    });

    it("caps invitation SMS at 25 per organizer across trip dispatches", async () => {
      const otherTrip = await db.insert(trips).values({ name: "Organizer quota trip", destination: "Oslo", preferredTimezone: "Europe/Oslo", createdBy: testOrganizerId }).returning();
      extraTripIds.push(otherTrip[0]!.id);
      await db.insert(members).values({ tripId: otherTrip[0]!.id, userId: testOrganizerId, status: "going", isOrganizer: true });
      for (let i = 0; i < 25; i++) {
        await incrementRateLimitCounter(db, `invitation:organizer:${testOrganizerId}`, 24 * 60 * 60 * 1000);
      }
      const phone = generateUniquePhone();
      await expect(invitationService.createInvitations(testOrganizerId, otherTrip[0]!.id, [phone]))
        .rejects.toThrow(InvitationRateLimitError);
      expect(await db.select().from(invitations).where(and(eq(invitations.tripId, otherTrip[0]!.id), eq(invitations.inviteePhone, phone)))).toHaveLength(0);
    });
    it("should create invitations for new phone numbers", async () => {
      const phone1 = generateUniquePhone();
      const phone2 = generateUniquePhone();

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [phone1, phone2],
      );

      expect(result.invitations).toHaveLength(2);
      expect(result.skipped).toHaveLength(0);
      expect(result.invitations[0].tripId).toBe(testTripId);
      expect(result.invitations[0].inviterId).toBe(testOrganizerId);
      expect(result.invitations[0].status).toBe("pending");

      // Verify invitation records exist in DB
      const dbInvitations = await db
        .select()
        .from(invitations)
        .where(eq(invitations.tripId, testTripId));
      expect(dbInvitations).toHaveLength(2);

      // Clean up extra phones
      await db.delete(invitations).where(eq(invitations.tripId, testTripId));
      await db
        .delete(users)
        .where(
          or(eq(users.phoneNumber, phone1), eq(users.phoneNumber, phone2)),
        );
    });

    it("should skip already-invited phone numbers", async () => {
      const phone = generateUniquePhone();

      // First invite
      await invitationService.createInvitations(testOrganizerId, testTripId, [
        phone,
      ]);

      // Second invite of same phone
      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [phone],
      );

      expect(result.invitations).toHaveLength(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]).toBe(phone);
    });

    it("should skip phone numbers that are already members", async () => {
      // Try to invite the organizer's phone (already a member)
      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [testOrganizerPhone],
      );

      expect(result.invitations).toHaveLength(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]).toBe(testOrganizerPhone);
    });

    it("should handle mix of existing users, new users, already-invited", async () => {
      // Create an extra user who is NOT a member
      const extraUserPhone = generateUniquePhone();
      await db.insert(users).values({
        phoneNumber: extraUserPhone,
        displayName: "Extra User",
        timezone: "UTC",
      });

      // A phone with no user account
      const newPhone = generateUniquePhone();

      // A phone we'll pre-invite
      const preInvitedPhone = generateUniquePhone();
      await invitationService.createInvitations(testOrganizerId, testTripId, [
        preInvitedPhone,
      ]);

      // Invite all three
      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [extraUserPhone, newPhone, preInvitedPhone],
      );

      // preInvitedPhone should be skipped (already invited)
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped).toContain(preInvitedPhone);

      // extraUserPhone and newPhone should be created
      expect(result.invitations).toHaveLength(2);

      // extraUserPhone should also have a member record created
      const [extraUser] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.phoneNumber, extraUserPhone));
      const extraMember = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, extraUser.id)),
        );
      expect(extraMember).toHaveLength(1);
      expect(extraMember[0].status).toBe("no_response");

      // Clean up extra users
      await db.delete(users).where(eq(users.phoneNumber, extraUserPhone));
    });

    it("should enforce 25 member limit", async () => {
      // We already have 2 members (organizer + member). Add 22 more to reach 24.
      const extraPhones: string[] = [];
      for (let i = 0; i < 22; i++) {
        const phone = generateUniquePhone();
        extraPhones.push(phone);
        const [user] = await db
          .insert(users)
          .values({
            phoneNumber: phone,
            displayName: `Filler User ${i}`,
            timezone: "UTC",
          })
          .returning();
        await db.insert(members).values({
          tripId: testTripId,
          userId: user.id,
          status: "going",
        });
      }

      // Now we have 24 members. Try to invite 2 more (would be 26)
      const newPhone1 = generateUniquePhone();
      const newPhone2 = generateUniquePhone();

      await expect(
        invitationService.createInvitations(testOrganizerId, testTripId, [
          newPhone1,
          newPhone2,
        ]),
      ).rejects.toThrow(MemberLimitExceededError);

      // Clean up extra users
      await db
        .delete(users)
        .where(or(...extraPhones.map((phone) => eq(users.phoneNumber, phone))));
    });

    it("should throw PermissionDeniedError for non-organizers", async () => {
      const phone = generateUniquePhone();

      await expect(
        invitationService.createInvitations(testNonMemberId, testTripId, [
          phone,
        ]),
      ).rejects.toThrow(PermissionDeniedError);
    });

    it("should throw TripNotFoundError for non-existent trip", async () => {
      const phone = generateUniquePhone();

      await expect(
        invitationService.createInvitations(
          testOrganizerId,
          "00000000-0000-0000-0000-000000000000",
          [phone],
        ),
      ).rejects.toThrow(TripNotFoundError);
    });

    it("should create invitation-only for non-existent users (no member record)", async () => {
      // Phone number with no user account
      const newPhone = generateUniquePhone();

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [newPhone],
      );

      expect(result.invitations).toHaveLength(1);

      // Verify no member record was created for this phone
      // (there's no user with this phone, so no member record should exist)
      const usersWithPhone = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.phoneNumber, newPhone));
      expect(usersWithPhone).toHaveLength(0);
    });
  });

  describe("getInvitationsByTrip", () => {
    it("should return invitations for a trip", async () => {
      const phone = generateUniquePhone();
      await invitationService.createInvitations(testOrganizerId, testTripId, [
        phone,
      ]);

      const result = await invitationService.getInvitationsByTrip(testTripId);

      expect(result).toHaveLength(1);
      expect(result[0].tripId).toBe(testTripId);
      expect(result[0].inviteePhone).toBe(phone);
    });

    it("should include invitee names for users that exist", async () => {
      // Create a user, then invite their phone
      const inviteePhone = generateUniquePhone();
      await db.insert(users).values({
        phoneNumber: inviteePhone,
        displayName: "Known Invitee",
        timezone: "UTC",
      });

      await invitationService.createInvitations(testOrganizerId, testTripId, [
        inviteePhone,
      ]);

      const result = await invitationService.getInvitationsByTrip(testTripId);

      expect(result).toHaveLength(1);
      expect(result[0].inviteeName).toBe("Known Invitee");

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, inviteePhone));
    });
  });

  describe("revokeInvitation", () => {
    it("should revoke an invitation and leave the member record alone", async () => {
      // Create a user and invite them
      const inviteePhone = generateUniquePhone();
      const [inviteeUser] = await db
        .insert(users)
        .values({
          phoneNumber: inviteePhone,
          displayName: "Revokee",
          timezone: "UTC",
        })
        .returning();

      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          inviteePhone,
        ]);
      expect(created).toHaveLength(1);

      // Verify member record was created
      const membersBefore = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, inviteeUser.id),
          ),
        );
      expect(membersBefore).toHaveLength(1);

      // Revoke
      await invitationService.revokeInvitation(testOrganizerId, created[0].id);

      // Verify invitation deleted
      const remainingInvitations = await db
        .select()
        .from(invitations)
        .where(eq(invitations.id, created[0].id));
      expect(remainingInvitations).toHaveLength(0);

      // Verify member record survives: revoking an invitation cancels the
      // invitation, not the membership (D4 — revoking stops deleting members,
      // because it was the one removal path with no money guard).
      const membersAfter = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, inviteeUser.id),
          ),
        );
      expect(membersAfter).toHaveLength(1);

      // Clean up
      await db
        .delete(members)
        .where(eq(members.id, membersAfter[0]!.id));
      await db.delete(users).where(eq(users.phoneNumber, inviteePhone));
    });

    it("should throw InvitationNotFoundError for non-existent invitation", async () => {
      await expect(
        invitationService.revokeInvitation(
          testOrganizerId,
          "00000000-0000-0000-0000-000000000000",
        ),
      ).rejects.toThrow(InvitationNotFoundError);
    });

    it("should throw PermissionDeniedError for non-organizers", async () => {
      const phone = generateUniquePhone();
      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          phone,
        ]);

      await expect(
        invitationService.revokeInvitation(testMemberId, created[0].id),
      ).rejects.toThrow(PermissionDeniedError);
    });

    it("Task 4.4: revoking an invitation leaves an unclaimed guest row intact", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Unclaimed Guest",
          guestPhone,
          status: "no_response",
        })
        .returning();
      expect(guest.userId).toBeNull();

      // Invitation for the same phone (no registered user) creates no member.
      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          guestPhone,
        ]);
      // Phone matches a guest row but no user: still creates an invitation.
      expect(created).toHaveLength(1);

      await invitationService.revokeInvitation(
        testOrganizerId,
        created[0].id,
      );

      const remainingInvitations = await db
        .select()
        .from(invitations)
        .where(eq(invitations.id, created[0].id));
      expect(remainingInvitations).toHaveLength(0);

      const guestAfter = await db
        .select()
        .from(members)
        .where(eq(members.id, guest.id));
      expect(guestAfter).toHaveLength(1);
      expect(guestAfter[0].userId).toBeNull();
      expect(guestAfter[0].guestPhone).toBe(guestPhone);
    });
  });

  describe("updateRsvp", () => {
    it("should update RSVP status to going", async () => {
      const result = await invitationService.updateRsvp(
        testMemberId,
        testTripId,
        "going",
      );

      expect(result.status).toBe("going");
      expect(result.userId).toBe(testMemberId);
    });

    it("should update RSVP status to maybe", async () => {
      const result = await invitationService.updateRsvp(
        testMemberId,
        testTripId,
        "maybe",
      );

      expect(result.status).toBe("maybe");
    });

    it("should update RSVP status to not_going", async () => {
      const result = await invitationService.updateRsvp(
        testMemberId,
        testTripId,
        "not_going",
      );

      expect(result.status).toBe("not_going");
    });

    it("should return MemberWithProfile with correct fields", async () => {
      const result = await invitationService.updateRsvp(
        testMemberId,
        testTripId,
        "going",
      );

      expect(result).toHaveProperty("id");
      expect(result).toHaveProperty("userId");
      expect(result).toHaveProperty("displayName");
      expect(result).toHaveProperty("profilePhotoUrl");
      expect(result).toHaveProperty("status");
      expect(result).toHaveProperty("isOrganizer");
      expect(result).toHaveProperty("createdAt");
      expect(result.displayName).toBe("Test Member");
      expect(result.isOrganizer).toBe(false);
      expect(typeof result.createdAt).toBe("string");
    });

    it("should throw PermissionDeniedError for non-members", async () => {
      await expect(
        invitationService.updateRsvp(testNonMemberId, testTripId, "going"),
      ).rejects.toThrow(PermissionDeniedError);
    });

    it("should log error when createDefaultPreferences fails but still return updated member", async () => {
      const mockLogger = {
        info: vi.fn(),
        error: vi.fn(),
      };

      const failingNotificationService = {
        ...notificationService,
        createDefaultPreferences: vi
          .fn()
          .mockRejectedValue(new Error("DB connection failed")),
      } as unknown as typeof notificationService;

      const serviceWithLogger = new InvitationService(
        db,
        permissionsService,
        smsService,
        failingNotificationService,
        mockLogger,
      );

      const result = await serviceWithLogger.updateRsvp(
        testMemberId,
        testTripId,
        "going",
      );

      expect(result).toBeDefined();
      expect(result.status).toBe("going");
      expect(result.userId).toBe(testMemberId);
      expect(mockLogger.error).toHaveBeenCalledOnce();
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.any(Error),
        "Failed to create default notification preferences",
      );
    });
  });

  describe("updateRsvp - sharePhone", () => {
    it("should persist sharePhone when provided", async () => {
      await invitationService.updateRsvp(
        testMemberId,
        testTripId,
        "going",
        true,
      );

      // Verify sharePhone is set in the database
      const [memberRecord] = await db
        .select({ sharePhone: members.sharePhone })
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      expect(memberRecord.sharePhone).toBe(true);
    });

    it("should not change sharePhone when not provided", async () => {
      // First set sharePhone to true
      await invitationService.updateRsvp(
        testMemberId,
        testTripId,
        "going",
        true, // sharePhone = true
      );

      // Verify sharePhone is now true
      const [before] = await db
        .select({ sharePhone: members.sharePhone })
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      expect(before.sharePhone).toBe(true);

      // Now call updateRsvp WITHOUT sharePhone
      await invitationService.updateRsvp(testMemberId, testTripId, "maybe");

      // Verify sharePhone is still true (not reset to false)
      const [after] = await db
        .select({ sharePhone: members.sharePhone })
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      expect(after.sharePhone).toBe(true);
    });
  });

  describe("getMySettings", () => {
    it("should return sharePhone for a member", async () => {
      const result = await invitationService.getMySettings(
        testMemberId,
        testTripId,
      );

      expect(result).toEqual({ sharePhone: false, calendarExcluded: false });
    });

    it("should throw PermissionDeniedError for non-member", async () => {
      await expect(
        invitationService.getMySettings(
          "00000000-0000-0000-0000-000000000000",
          testTripId,
        ),
      ).rejects.toThrow(PermissionDeniedError);
    });
  });

  describe("updateMySettings", () => {
    it("should update and return sharePhone", async () => {
      const result = await invitationService.updateMySettings(
        testMemberId,
        testTripId,
        true,
      );

      expect(result).toEqual({ sharePhone: true, calendarExcluded: false });
    });

    it("should persist the updated value", async () => {
      await invitationService.updateMySettings(testMemberId, testTripId, true);

      const result = await invitationService.getMySettings(
        testMemberId,
        testTripId,
      );

      expect(result).toEqual({ sharePhone: true, calendarExcluded: false });
    });

    it("should throw PermissionDeniedError for non-member", async () => {
      await expect(
        invitationService.updateMySettings(
          "00000000-0000-0000-0000-000000000000",
          testTripId,
          true,
        ),
      ).rejects.toThrow(PermissionDeniedError);
    });
  });

  describe("getTripMembers", () => {
    it("should return members with profiles", async () => {
      const result = await invitationService.getTripMembers(
        testTripId,
        testOrganizerId,
      );

      expect(result).toHaveLength(2);

      const organizer = result.find((m) => m.userId === testOrganizerId);
      expect(organizer).toBeDefined();
      expect(organizer!.displayName).toBe("Test Organizer");
      expect(organizer!.isOrganizer).toBe(true);
      expect(typeof organizer!.createdAt).toBe("string");

      const member = result.find((m) => m.userId === testMemberId);
      expect(member).toBeDefined();
      expect(member!.displayName).toBe("Test Member");
      expect(member!.isOrganizer).toBe(false);
    });

    it("should include phone numbers for organizers", async () => {
      const result = await invitationService.getTripMembers(
        testTripId,
        testOrganizerId,
      );

      // Organizer should see phone numbers
      for (const m of result) {
        expect(m.phoneNumber).toBeDefined();
        expect(typeof m.phoneNumber).toBe("string");
      }
    });

    it("should NOT include phone numbers for non-organizers", async () => {
      const result = await invitationService.getTripMembers(
        testTripId,
        testMemberId,
      );

      // Regular member should NOT see phone numbers
      for (const m of result) {
        expect(m.phoneNumber).toBeUndefined();
      }
    });

    it("should throw PermissionDeniedError for non-members", async () => {
      await expect(
        invitationService.getTripMembers(testTripId, testNonMemberId),
      ).rejects.toThrow(PermissionDeniedError);
    });

    it("should include phone number for non-organizer when member has sharePhone=true", async () => {
      // Update organizer's member record to share phone
      await db
        .update(members)
        .set({ sharePhone: true })
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );

      // Call as non-organizer
      const result = await invitationService.getTripMembers(
        testTripId,
        testMemberId,
      );

      // Organizer has sharePhone=true, so non-org should see their phone
      const organizer = result.find((m) => m.userId === testOrganizerId);
      expect(organizer).toBeDefined();
      expect(organizer!.phoneNumber).toBeDefined();

      // testMember still has sharePhone=false, so phone should NOT be visible
      const member = result.find((m) => m.userId === testMemberId);
      expect(member).toBeDefined();
      expect(member!.phoneNumber).toBeUndefined();
    });

    it("should return every member to a non-organizer, whatever their status", async () => {
      // A non-organizer's roster is the whole trip: every member is
      // returned regardless of status, even when showAllMembers is false.
      // Create a non-going user
      const nonGoingPhone = generateUniquePhone();
      const [nonGoingUser] = await db
        .insert(users)
        .values({
          phoneNumber: nonGoingPhone,
          displayName: "Not Going User",
          timezone: "UTC",
        })
        .returning();

      await db.insert(members).values({
        tripId: testTripId,
        userId: nonGoingUser.id,
        status: "not_going",
        isOrganizer: false,
      });

      // Call as non-organizer
      const result = await invitationService.getTripMembers(
        testTripId,
        testMemberId,
      );

      // Should contain every member, including the not_going one
      expect(result.find((m) => m.userId === nonGoingUser.id)).toBeDefined();

      // Should contain organizer and member (both "going")
      expect(result.find((m) => m.userId === testOrganizerId)).toBeDefined();
      expect(result.find((m) => m.userId === testMemberId)).toBeDefined();

      // Clean up
      await db
        .delete(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, nonGoingUser.id),
          ),
        );
      await db.delete(users).where(eq(users.phoneNumber, nonGoingPhone));
    });

    it("should return all members for organizer regardless of showAllMembers", async () => {
      // Ensure trip has showAllMembers: false (default)
      // Create a non-going user
      const nonGoingPhone = generateUniquePhone();
      const [nonGoingUser] = await db
        .insert(users)
        .values({
          phoneNumber: nonGoingPhone,
          displayName: "Not Going User",
          timezone: "UTC",
        })
        .returning();

      await db.insert(members).values({
        tripId: testTripId,
        userId: nonGoingUser.id,
        status: "not_going",
        isOrganizer: false,
      });

      // Call as organizer
      const result = await invitationService.getTripMembers(
        testTripId,
        testOrganizerId,
      );

      // Organizer should see all 3 members
      expect(result).toHaveLength(3);
      expect(result.find((m) => m.userId === nonGoingUser.id)).toBeDefined();
      expect(result.find((m) => m.userId === testOrganizerId)).toBeDefined();
      expect(result.find((m) => m.userId === testMemberId)).toBeDefined();

      // Clean up
      await db
        .delete(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, nonGoingUser.id),
          ),
        );
      await db.delete(users).where(eq(users.phoneNumber, nonGoingPhone));
    });
  });

  describe("processPendingInvitations", () => {
    it("should create member records for pending invitations", async () => {
      // Create an invitation for a phone that has no user yet
      const newUserPhone = generateUniquePhone();
      await invitationService.createInvitations(testOrganizerId, testTripId, [
        newUserPhone,
      ]);

      // Now create a user with that phone
      const [newUser] = await db
        .insert(users)
        .values({
          phoneNumber: newUserPhone,
          displayName: "New User",
          timezone: "UTC",
        })
        .returning();

      // Process pending invitations
      await invitationService.processPendingInvitations(
        newUser.id,
        newUserPhone,
      );

      // Verify member record was created
      const memberRecords = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, newUser.id)),
        );
      expect(memberRecords).toHaveLength(1);
      // `going`, because signing in with the invited number *is* the
      // acceptance — and `canViewFullTrip` requires `going`, so a
      // `no_response` here would hand a brand-new member a preview of the trip
      // they had just joined. The organizer-side path (inviting an existing
      // user who has not answered) still writes the default; see the mutual
      // invite below.
      expect(memberRecords[0].status).toBe("going");
      expect(memberRecords[0].isOrganizer).toBe(false);

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, newUserPhone));
    });

    it("should update invitation status to accepted", async () => {
      const newUserPhone = generateUniquePhone();
      await invitationService.createInvitations(testOrganizerId, testTripId, [
        newUserPhone,
      ]);

      const [newUser] = await db
        .insert(users)
        .values({
          phoneNumber: newUserPhone,
          displayName: "New User",
          timezone: "UTC",
        })
        .returning();

      await invitationService.processPendingInvitations(
        newUser.id,
        newUserPhone,
      );

      // Verify invitation status updated
      const [invitation] = await db
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.tripId, testTripId),
            eq(invitations.inviteePhone, newUserPhone),
          ),
        );
      expect(invitation.status).toBe("accepted");
      expect(invitation.respondedAt).not.toBeNull();

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, newUserPhone));
    });

    it("should not create duplicate member records", async () => {
      // Invite an existing user's phone (this creates both invitation and member)
      const existingUserPhone = generateUniquePhone();
      const [existingUser] = await db
        .insert(users)
        .values({
          phoneNumber: existingUserPhone,
          displayName: "Existing User",
          timezone: "UTC",
        })
        .returning();

      await invitationService.createInvitations(testOrganizerId, testTripId, [
        existingUserPhone,
      ]);

      // Member record already exists from createInvitations
      // Process again - should not create duplicate
      await invitationService.processPendingInvitations(
        existingUser.id,
        existingUserPhone,
      );

      const memberRecords = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, existingUser.id),
          ),
        );
      expect(memberRecords).toHaveLength(1);

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, existingUserPhone));
    });

    it("should handle no pending invitations gracefully", async () => {
      // Process invitations for a phone with no pending invitations
      const randomPhone = generateUniquePhone();

      // Should not throw
      await invitationService.processPendingInvitations(
        testMemberId,
        randomPhone,
      );
    });
  });

  describe("processPendingInvitations guest auto-claim (Task 4.3)", () => {
    it("claims the guest row in place instead of inserting a new member", async () => {
      const guestPhone = generateUniquePhone();
      // Guest row with guestPhone = P
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Mom",
          guestPhone,
        })
        .returning();
      // Pending invitation for P (phone has no user yet -> invite only)
      await invitationService.createInvitations(testOrganizerId, testTripId, [
        guestPhone,
      ]);

      // New user signs up with P
      const [newUser] = await db
        .insert(users)
        .values({
          phoneNumber: guestPhone,
          displayName: "Mom Real",
          timezone: "UTC",
        })
        .returning();

      await invitationService.processPendingInvitations(
        newUser.id,
        guestPhone,
      );

      // Exactly one member row for (trip, user): the claimed guest row
      const memberRows = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, newUser.id)),
        );
      expect(memberRows).toHaveLength(1);
      expect(memberRows[0].id).toBe(guest.id);
      expect(memberRows[0].guestPhone).toBeNull();
      expect(memberRows[0].guestDisplayName).toBeNull();
      expect(memberRows[0].claimedAt).not.toBeNull();

      // Invitation flipped to accepted
      const [invitation] = await db
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.tripId, testTripId),
            eq(invitations.inviteePhone, guestPhone),
          ),
        );
      expect(invitation.status).toBe("accepted");

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, guestPhone));
    });

    it("claims on phone match alone when no invitation exists", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Grandma",
          guestPhone,
        })
        .returning();

      const [newUser] = await db
        .insert(users)
        .values({
          phoneNumber: guestPhone,
          displayName: "Grandma Real",
          timezone: "UTC",
        })
        .returning();

      await invitationService.processPendingInvitations(
        newUser.id,
        guestPhone,
      );

      const memberRows = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, newUser.id)),
        );
      expect(memberRows).toHaveLength(1);
      expect(memberRows[0].id).toBe(guest.id);
      expect(memberRows[0].guestPhone).toBeNull();

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, guestPhone));
    });

    it("acceptInvitation converts the guest row instead of inserting", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Cousin",
          guestPhone,
        })
        .returning();

      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          guestPhone,
        ]);
      expect(created).toHaveLength(1);

      const [newUser] = await db
        .insert(users)
        .values({
          phoneNumber: guestPhone,
          displayName: "Cousin Real",
          timezone: "UTC",
        })
        .returning();

      const result = await invitationService.acceptInvitation(
        created[0].id,
        newUser.id,
      );
      expect(result).toEqual({ tripId: testTripId });

      const memberRows = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, newUser.id)),
        );
      expect(memberRows).toHaveLength(1);
      expect(memberRows[0].id).toBe(guest.id);
      expect(memberRows[0].guestPhone).toBeNull();

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, guestPhone));
    });
  });

  describe("acceptInvitation — the RSVP an acceptance implies", () => {
    it("makes the acceptant going, so the trip they joined is readable", async () => {
      // An acceptance is an answer. Before this, both accept paths wrote the
      // column default (`no_response`), and `canViewFullTrip` requires
      // `going` — so the loop this product is built on, invite → sign in → see
      // the trip, ended in a preview of the trip. Nothing asserted the status,
      // which is why it survived; the mutual-invite assertion below
      // `processPendingInvitations` holds the other half of the rule (an
      // organizer-side add stays unanswered).
      const inviteePhone = generateUniquePhone();
      const [invitee] = await db
        .insert(users)
        .values({
          phoneNumber: inviteePhone,
          displayName: "Invitee Accepts",
          timezone: "UTC",
        })
        .returning();

      const [invitation] = await db
        .insert(invitations)
        .values({
          tripId: testTripId,
          inviterId: testOrganizerId,
          inviteePhone,
          status: "pending",
        })
        .returning();

      const result = await invitationService.acceptInvitation(
        invitation.id,
        invitee.id,
      );
      expect(result).toEqual({ tripId: testTripId });

      const [row] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, invitee.id)),
        );
      expect(row?.status).toBe("going");

      // The status is not cosmetic: this is the gate the itinerary reads
      // through, so the assertion that matters is what the traveler can see
      // once they are in.
      await expect(
        permissionsService.canViewFullTrip(invitee.id, testTripId),
      ).resolves.toBe(true);

      // Deleting the invitee cascades the member row; the invitation row is
      // swept by the suite's own cleanup.
      await db.delete(users).where(eq(users.phoneNumber, inviteePhone));
    });
  });

  describe("removeMember", () => {
    it("should remove a non-organizer member and their invitation", async () => {
      // Create a user and invite them so they have both member and invitation records
      const inviteePhone = generateUniquePhone();
      const [inviteeUser] = await db
        .insert(users)
        .values({
          phoneNumber: inviteePhone,
          displayName: "Removable User",
          timezone: "UTC",
        })
        .returning();

      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          inviteePhone,
        ]);
      expect(created).toHaveLength(1);

      // Find the member record
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, inviteeUser.id),
          ),
        );
      expect(memberRecord).toBeDefined();

      // Remove the member
      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        memberRecord.id,
      );

      // Verify member record deleted
      const membersAfter = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, inviteeUser.id),
          ),
        );
      expect(membersAfter).toHaveLength(0);

      // Verify invitation record deleted
      const invitationsAfter = await db
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.tripId, testTripId),
            eq(invitations.inviteePhone, inviteePhone),
          ),
        );
      expect(invitationsAfter).toHaveLength(0);

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, inviteePhone));
    });

    it("should remove a member without an invitation record", async () => {
      // testMemberId was added directly (no invitation). Get member record.
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      expect(memberRecord).toBeDefined();

      // Remove the member
      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        memberRecord.id,
      );

      // Verify member record deleted
      const membersAfter = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      expect(membersAfter).toHaveLength(0);
    });

    it("removing a member who paid -> 409 MemberHasPaymentsError, member row survives", async () => {
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      await db.insert(payments).values({
        tripId: testTripId,
        description: "Member paid",
        amount: 3000,
        memberId: memberRecord.id,
        createdBy: testOrganizerId,
      });

      const err = await invitationService
        .removeMember(testOrganizerId, testTripId, memberRecord.id)
        .catch((e) => e);
      expect(err).toBeInstanceOf(MemberHasPaymentsError);
      expect(err.statusCode).toBe(409);

      // Member row survives the blocked removal
      const membersAfter = await db
        .select()
        .from(members)
        .where(eq(members.id, memberRecord.id));
      expect(membersAfter).toHaveLength(1);

      await db.delete(payments).where(eq(payments.tripId, testTripId));
    });

    it("removing a member with only participant rows cascades: their row goes, the remainder re-splits", async () => {
      // D4: a participant row is no longer a reason to refuse the removal —
      // the member leaves the group cost and the cost is re-split among the
      // people still on the trip. Only a payer is refused.
      const [organizerMember] = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Guest Pal",
          status: "no_response",
        })
        .returning();
      const [payment] = await db
        .insert(payments)
        .values({
          tripId: testTripId,
          description: "Dinner",
          amount: 4000,
          memberId: organizerMember.id,
          createdBy: testOrganizerId,
        })
        .returning();
      await db.insert(paymentParticipants).values([
        { paymentId: payment.id, memberId: memberRecord.id },
        { paymentId: payment.id, memberId: guest!.id },
      ]);

      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        memberRecord.id,
      );

      expect(
        await db.select().from(members).where(eq(members.id, memberRecord.id)),
      ).toHaveLength(0);

      // The departed member's row is gone and the one that remains carries
      // the whole amount.
      const after = await db
        .select()
        .from(paymentParticipants)
        .where(eq(paymentParticipants.paymentId, payment.id));
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        memberId: guest!.id,
      });

      await db.delete(payments).where(eq(payments.id, payment.id));
    });

    it("removing one of three participants re-splits the other two evenly", async () => {
      const [organizerMember] = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      const [guestA, guestB] = await db
        .insert(members)
        .values([
          { tripId: testTripId, userId: null, guestDisplayName: "Guest A" },
          { tripId: testTripId, userId: null, guestDisplayName: "Guest B" },
        ])
        .returning();
      const [payment] = await db
        .insert(payments)
        .values({
          tripId: testTripId,
          description: "Boat",
          amount: 3000,
          memberId: organizerMember.id,
          createdBy: testOrganizerId,
        })
        .returning();
      await db.insert(paymentParticipants).values([
        { paymentId: payment.id, memberId: memberRecord.id },
        { paymentId: payment.id, memberId: guestA!.id },
        { paymentId: payment.id, memberId: guestB!.id },
      ]);

      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        memberRecord.id,
      );

      const after = await db
        .select()
        .from(paymentParticipants)
        .where(eq(paymentParticipants.paymentId, payment.id));
      expect(after).toHaveLength(2);
      expect(after.map((p) => p.memberId).sort()).toEqual(
        [guestA!.id, guestB!.id].sort(),
      );
      // The rows are the people; the cents are the trip's spread, read back.
      // 3000 between the two who are left is 1500 each.
      const split = await loadTripSplits(db, testTripId);
      expect(
        (split.participants.get(payment.id) ?? []).map((p) => p.shareAmount),
      ).toEqual([1500, 1500]);

      await db.delete(payments).where(eq(payments.id, payment.id));
    });

    it("removing the sole participant leaves the payer alone with the whole amount", async () => {
      const [organizerMember] = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      const [payment] = await db
        .insert(payments)
        .values({
          tripId: testTripId,
          description: "Taxi",
          amount: 2500,
          memberId: organizerMember.id,
          createdBy: testOrganizerId,
        })
        .returning();
      await db.insert(paymentParticipants).values({
        paymentId: payment.id,
        memberId: memberRecord.id,
      });

      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        memberRecord.id,
      );

      // D5: a split never resolves empty, so the payer falls back to owing
      // it all rather than the expense dropping off the ledger.
      const after = await db
        .select()
        .from(paymentParticipants)
        .where(eq(paymentParticipants.paymentId, payment.id));
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        memberId: organizerMember.id,
      });

      await db.delete(payments).where(eq(payments.id, payment.id));
    });

    it("soft-deleted payments are included in the cascade", async () => {
      const [organizerMember] = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      const [guest] = await db
        .insert(members)
        .values({ tripId: testTripId, userId: null, guestDisplayName: "Guest C" })
        .returning();
      const [payment] = await db
        .insert(payments)
        .values({
          tripId: testTripId,
          description: "Voided lunch",
          amount: 2000,
          memberId: organizerMember.id,
          createdBy: testOrganizerId,
          deletedAt: new Date(),
          deletedBy: testOrganizerId,
        })
        .returning();
      await db.insert(paymentParticipants).values([
        { paymentId: payment.id, memberId: memberRecord.id },
        { paymentId: payment.id, memberId: guest!.id },
      ]);

      // A soft-delete does not exempt the row from the RESTRICT FK, so it
      // cannot exempt it from the cascade either.
      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        memberRecord.id,
      );

      const after = await db
        .select()
        .from(paymentParticipants)
        .where(eq(paymentParticipants.paymentId, payment.id));
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        memberId: guest!.id,
      });

      await db.delete(payments).where(eq(payments.id, payment.id));
    });

    it("a scoped payment needs no rows touched and drops the member on the next read", async () => {
      const { PaymentService } = await import("@/services/payment.service.js");
      const paymentService = new PaymentService(db, permissionsService);

      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );
      const [organizerMember] = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );

      const created = await paymentService.createPayment(
        testOrganizerId,
        testTripId,
        {
          description: "Group dinner",
          amount: 3000,
          payerMemberId: organizerMember.id,
          splitScope: "all_going",
        },
      );
      expect(created.participants.map((p) => p.memberId).sort()).toEqual(
        [organizerMember.id, memberRecord.id].sort(),
      );

      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        memberRecord.id,
      );

      // No row to delete: the scope is the record.
      expect(
        await db
          .select()
          .from(paymentParticipants)
          .where(eq(paymentParticipants.paymentId, created.id)),
      ).toHaveLength(0);

      // ...and the next read no longer includes the departed member.
      const paymentsAfter = await paymentService.getPaymentsByTrip(
        testOrganizerId,
        testTripId,
      );
      const reread = paymentsAfter.find((p) => p.id === created.id)!;
      expect(reread.participants.map((p) => p.memberId)).toEqual([
        organizerMember.id,
      ]);
      expect(reread.participants[0]!.shareAmount).toBe(3000);

      await db.delete(payments).where(eq(payments.id, created.id));
    });

    it("Task 4.4: organizer removes a guest by memberId — the member+travel go and the split re-splits", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Guest Mom",
          guestPhone,
          status: "no_response",
        })
        .returning();
      expect(guest.userId).toBeNull();

      const [travel] = await db
        .insert(memberTravel)
        .values({
          tripId: testTripId,
          memberId: guest.id,
          travelType: "arrival",
          time: new Date(),
        })
        .returning();

      const [organizerMember] = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );
      const [payment] = await db
        .insert(payments)
        .values({
          tripId: testTripId,
          description: "Guest dinner",
          amount: 10000,
          memberId: organizerMember.id,
          createdBy: testOrganizerId,
        })
        .returning();
      await db.insert(paymentParticipants).values({
        paymentId: payment.id,
        memberId: guest.id,
      });

      // A participant row no longer blocks the removal (D4): the guest leaves
      // the group cost, their row goes, and the payer keeps the whole amount.
      // Must not throw on the users.phoneNumber lookup with a NULL userId.
      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        guest.id,
      );

      const memberAfter = await db
        .select()
        .from(members)
        .where(eq(members.id, guest.id));
      expect(memberAfter).toHaveLength(0);

      const travelAfter = await db
        .select()
        .from(memberTravel)
        .where(eq(memberTravel.id, travel.id));
      expect(travelAfter).toHaveLength(0);

      const participantsAfter = await db
        .select()
        .from(paymentParticipants)
        .where(eq(paymentParticipants.paymentId, payment.id));
      // The guest was the only participant, so the payer falls back to owing
      // the whole amount rather than the expense losing its split.
      expect(participantsAfter).toHaveLength(1);
      expect(participantsAfter[0]).toMatchObject({
        memberId: organizerMember.id,
      });

      // Organizer-paid payment itself survives (only the guest share cascades).
      const paymentAfter = await db
        .select()
        .from(payments)
        .where(eq(payments.id, payment.id));
      expect(paymentAfter).toHaveLength(1);
      await db.delete(payments).where(eq(payments.id, payment.id));
    });

    it("removing an invited guest cancels their invitation", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Guest Mom",
          guestPhone,
          status: "no_response",
        })
        .returning();
      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          guestPhone,
        ]);
      expect(created).toHaveLength(1);

      await invitationService.removeMember(
        testOrganizerId,
        testTripId,
        guest.id,
      );

      expect(
        await db.select().from(members).where(eq(members.id, guest.id)),
      ).toHaveLength(0);
      const remaining =
        await invitationService.getInvitationsByTrip(testTripId);
      expect(
        remaining.filter((i) => i.inviteePhone === guestPhone),
      ).toHaveLength(0);
    });

    it("should throw PermissionDeniedError for non-organizers", async () => {
      // testMemberId is a regular member, not an organizer
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, testMemberId)),
        );

      await expect(
        invitationService.removeMember(
          testNonMemberId,
          testTripId,
          memberRecord.id,
        ),
      ).rejects.toThrow(PermissionDeniedError);
    });

    it("should throw CannotRemoveCreatorError when trying to remove trip creator", async () => {
      // testOrganizerId is the trip creator. Get their member record.
      const [memberRecord] = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );

      // We need a second organizer to perform the removal (so they can be an organizer)
      const secondOrgPhone = generateUniquePhone();
      const [secondOrg] = await db
        .insert(users)
        .values({
          phoneNumber: secondOrgPhone,
          displayName: "Second Organizer",
          timezone: "UTC",
        })
        .returning();
      await db.insert(members).values({
        tripId: testTripId,
        userId: secondOrg.id,
        status: "going",
        isOrganizer: true,
      });

      await expect(
        invitationService.removeMember(
          secondOrg.id,
          testTripId,
          memberRecord.id,
        ),
      ).rejects.toThrow(CannotRemoveCreatorError);

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, secondOrgPhone));
    });

    it("should throw LastOrganizerError when trying to remove the last organizer", async () => {
      // Make testMemberId an organizer, then try to remove testOrganizerId
      // But wait - testOrganizerId is also the creator. So let's create a different scenario.
      // Create a new organizer who is NOT the creator, then try to remove them
      // when they're the only non-creator organizer and the creator is the other organizer.
      // Actually the simpler approach: make a trip where the organizer is not the creator
      // ... or just test that removing the only co-organizer when there's only 1 organizer fails.

      // The organizer (testOrganizerId) is also the creator. Add a second organizer.
      const coOrgPhone = generateUniquePhone();
      const [coOrg] = await db
        .insert(users)
        .values({
          phoneNumber: coOrgPhone,
          displayName: "Co-Organizer",
          timezone: "UTC",
        })
        .returning();
      await db.insert(members).values({
        tripId: testTripId,
        userId: coOrg.id,
        status: "going",
        isOrganizer: true,
      });

      // Now demote the original organizer to regular member so coOrg is the last organizer
      await db
        .update(members)
        .set({ isOrganizer: false })
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );

      // Get coOrg member record
      const [coOrgMember] = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, coOrg.id)),
        );

      // Re-promote organizer so they can perform the removal
      await db
        .update(members)
        .set({ isOrganizer: true })
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );

      // Now there are 2 organizers, so removing coOrg should work.
      // Let's set up the real test: only 1 organizer and try to remove them.
      // Demote testOrganizerId again
      await db
        .update(members)
        .set({ isOrganizer: false })
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );

      // Now coOrg is the sole organizer. Try to have coOrg remove themselves.
      // But coOrg is not the creator, so CannotRemoveCreatorError won't fire.
      await expect(
        invitationService.removeMember(coOrg.id, testTripId, coOrgMember.id),
      ).rejects.toThrow(LastOrganizerError);

      // Clean up: restore organizer status and remove coOrg
      await db
        .update(members)
        .set({ isOrganizer: true })
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, testOrganizerId),
          ),
        );
      await db.delete(users).where(eq(users.phoneNumber, coOrgPhone));
    });

    it("should throw MemberNotFoundError for non-existent member", async () => {
      await expect(
        invitationService.removeMember(
          testOrganizerId,
          testTripId,
          "00000000-0000-0000-0000-000000000000",
        ),
      ).rejects.toThrow(MemberNotFoundError);
    });

    it("should throw MemberNotFoundError when memberId belongs to different trip", async () => {
      // Create a second trip with a member
      const trip2Result = await db
        .insert(trips)
        .values({
          name: "Second Trip",
          destination: "Test Destination 2",
          preferredTimezone: "UTC",
          createdBy: testOrganizerId,
        })
        .returning();
      const trip2Id = trip2Result[0].id;

      await db.insert(members).values({
        tripId: trip2Id,
        userId: testOrganizerId,
        status: "going",
        isOrganizer: true,
      });

      const otherMemberPhone = generateUniquePhone();
      const [otherUser] = await db
        .insert(users)
        .values({
          phoneNumber: otherMemberPhone,
          displayName: "Other User",
          timezone: "UTC",
        })
        .returning();
      const [otherMember] = await db
        .insert(members)
        .values({
          tripId: trip2Id,
          userId: otherUser.id,
          status: "going",
        })
        .returning();

      // Try to remove other trip's member from testTripId
      await expect(
        invitationService.removeMember(
          testOrganizerId,
          testTripId,
          otherMember.id,
        ),
      ).rejects.toThrow(MemberNotFoundError);

      // Clean up
      await db.delete(members).where(eq(members.tripId, trip2Id));
      await db.delete(trips).where(eq(trips.id, trip2Id));
      await db.delete(users).where(eq(users.phoneNumber, otherMemberPhone));
    });
  });

  describe("createInvitations (with boss queue)", () => {
    it("should send invitation SMS jobs to queue instead of inline SMS", async () => {
      const mockBoss = {
        send: vi.fn().mockResolvedValue(undefined),
        insert: vi.fn().mockResolvedValue(undefined),
      } as unknown as PgBoss;
      const serviceWithBoss = new InvitationService(
        db,
        permissionsService,
        smsService,
        notificationService,
        undefined,
        mockBoss,
      );

      const phone1 = generateUniquePhone();
      const phone2 = generateUniquePhone();

      const sendMessageSpy = vi.spyOn(smsService, "sendMessage");

      const result = await serviceWithBoss.createInvitations(
        testOrganizerId,
        testTripId,
        [phone1, phone2],
      );

      expect(result.invitations).toHaveLength(2);

      // boss.insert should have been called with the invitation send queue
      expect(mockBoss.insert).toHaveBeenCalledOnce();
      expect(mockBoss.insert).toHaveBeenCalledWith(
        QUEUE.INVITATION_SEND,
        expect.arrayContaining([
          expect.objectContaining({
            data: {
              phoneNumber: phone1,
              message: expect.stringContaining("on Journiful!"),
            },
          }),
          expect.objectContaining({
            data: {
              phoneNumber: phone2,
              message: expect.stringContaining("on Journiful!"),
            },
          }),
        ]),
        expect.objectContaining({
          db: expect.objectContaining({ executeSql: expect.any(Function) }),
        }),
      );

      // Inline SMS should NOT be called
      expect(sendMessageSpy).not.toHaveBeenCalled();

      sendMessageSpy.mockRestore();

      // Clean up
      await db.delete(invitations).where(eq(invitations.tripId, testTripId));
      await db
        .delete(users)
        .where(
          or(eq(users.phoneNumber, phone1), eq(users.phoneNumber, phone2)),
        );
    });

    it("should not call boss.insert when no new phones to invite", async () => {
      const mockBoss = {
        send: vi.fn().mockResolvedValue(undefined),
        insert: vi.fn().mockResolvedValue(undefined),
      } as unknown as PgBoss;
      const serviceWithBoss = new InvitationService(
        db,
        permissionsService,
        smsService,
        notificationService,
        undefined,
        mockBoss,
      );

      // Invite already-member phone (should be skipped)
      const result = await serviceWithBoss.createInvitations(
        testOrganizerId,
        testTripId,
        [testOrganizerPhone],
      );

      expect(result.invitations).toHaveLength(0);
      expect(result.skipped).toHaveLength(1);

      // boss.insert should NOT be called since there are no new phones
      expect(mockBoss.insert).not.toHaveBeenCalled();
    });
  });

  describe("createInvitations (fallback without boss)", () => {
    it("should send SMS inline when boss is null", async () => {
      const phone = generateUniquePhone();

      const sendMessageSpy = vi.spyOn(smsService, "sendMessage");

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [phone],
      );

      expect(result.invitations).toHaveLength(1);

      // Inline SMS should be called with personalized message and sms_invite type
      expect(sendMessageSpy).toHaveBeenCalledWith(
        phone,
        expect.stringContaining("on Journiful!"),
        "invite",
      );

      sendMessageSpy.mockRestore();

      // Clean up
      await db.delete(invitations).where(eq(invitations.tripId, testTripId));
    });
  });

  describe("createInvitations (mutual invites via userIds)", () => {
    let mutualUserPhone: string;
    let mutualUserId: string;
    let sharedTripId: string;

    beforeEach(async () => {
      // Create a mutual user (shares another trip with the organizer)
      mutualUserPhone = generateUniquePhone();
      const [mutualUser] = await db
        .insert(users)
        .values({
          phoneNumber: mutualUserPhone,
          displayName: "Mutual Friend",
          timezone: "UTC",
        })
        .returning();
      mutualUserId = mutualUser.id;

      // Create a shared trip where both organizer and mutual are members
      const [sharedTrip] = await db
        .insert(trips)
        .values({
          name: "Shared Trip",
          destination: "Shared Destination",
          preferredTimezone: "UTC",
          createdBy: testOrganizerId,
        })
        .returning();
      sharedTripId = sharedTrip.id;

      await db.insert(members).values([
        {
          tripId: sharedTripId,
          userId: testOrganizerId,
          status: "going",
          isOrganizer: true,
        },
        {
          tripId: sharedTripId,
          userId: mutualUserId,
          status: "going",
          isOrganizer: false,
        },
      ]);
    });

    afterEach(async () => {
      // Clean up shared trip and mutual user. Also scrub mutual_invite
      // notification rows the claim tests leave on the main test trip
      // (Task 4.2 phone path), so they don't leak across tests.
      if (mutualUserId) {
        await db
          .delete(notifications)
          .where(eq(notifications.userId, mutualUserId));
      }
      if (sharedTripId) {
        await db
          .delete(notifications)
          .where(eq(notifications.tripId, sharedTripId));
        await db.delete(members).where(eq(members.tripId, sharedTripId));
        await db.delete(trips).where(eq(trips.id, sharedTripId));
      }
      if (mutualUserPhone) {
        await db.delete(users).where(eq(users.phoneNumber, mutualUserPhone));
      }
    });

    it("should create member record, invitation record, and send mutual_invite notification for mutual user", async () => {
      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [],
        [mutualUserId],
      );

      // Mutual invite now creates an invitation record
      expect(result.invitations).toHaveLength(1);
      expect(result.invitations[0].inviteePhone).toBe(mutualUserPhone);
      expect(result.invitations[0].status).toBe("pending");
      expect(result.invitations[0].tripId).toBe(testTripId);
      expect(result.invitations[0].inviterId).toBe(testOrganizerId);
      expect(result.skipped).toHaveLength(0);

      // addedMembers should include the mutual
      expect(result.addedMembers).toHaveLength(1);
      expect(result.addedMembers[0].userId).toBe(mutualUserId);
      expect(result.addedMembers[0].displayName).toBe("Mutual Friend");

      // Verify member record was created in DB
      const memberRecords = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, mutualUserId)),
        );
      expect(memberRecords).toHaveLength(1);
      // The default, and deliberately so: the *organizer* added this member by
      // inviting them, and they have not answered yet. `D7` flips this to
      // `going` when the person claims the row or signs in — which is the
      // asymmetry the two assertions around this one exist to hold.
      expect(memberRecords[0].status).toBe("no_response");
      expect(memberRecords[0].isOrganizer).toBe(false);

      // Verify invitation record exists in DB with correct inviteePhone
      const invitationRecords = await db
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.tripId, testTripId),
            eq(invitations.inviteePhone, mutualUserPhone),
          ),
        );
      expect(invitationRecords).toHaveLength(1);
      expect(invitationRecords[0].status).toBe("pending");

      // Verify mutual_invite notification was created
      const notificationRecords = await db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.userId, mutualUserId),
            eq(notifications.tripId, testTripId),
            eq(notifications.type, "mutual_invite"),
          ),
        );
      expect(notificationRecords).toHaveLength(1);
      expect(notificationRecords[0].title).toBe("Trip invitation");
      expect(notificationRecords[0].body).toContain("Test Organizer");
      expect(notificationRecords[0].body).toContain("Test Trip");
    });

    it("should enqueue SMS with deep link for mutual invite", async () => {
      const mockBoss = {
        send: vi.fn().mockResolvedValue(undefined),
        insert: vi.fn().mockResolvedValue(undefined),
      } as unknown as PgBoss;
      const serviceWithBoss = new InvitationService(
        db,
        permissionsService,
        smsService,
        notificationService,
        undefined,
        mockBoss,
      );

      const result = await serviceWithBoss.createInvitations(
        testOrganizerId,
        testTripId,
        [],
        [mutualUserId],
      );

      expect(result.invitations).toHaveLength(1);

      // boss.insert should have been called with the mutual's phone and a deep link
      expect(mockBoss.insert).toHaveBeenCalledWith(
        QUEUE.INVITATION_SEND,
        expect.arrayContaining([
          expect.objectContaining({
            data: {
              phoneNumber: mutualUserPhone,
              message: expect.stringContaining("/invite?id="),
            },
          }),
        ]),
        expect.objectContaining({
          db: expect.objectContaining({ executeSql: expect.any(Function) }),
        }),
      );
    });

    it("should skip invitation and SMS for mutual whose phone is already invited", async () => {
      // Pre-insert an invitation for the mutual's phone on the same trip
      await db.insert(invitations).values({
        tripId: testTripId,
        inviterId: testOrganizerId,
        inviteePhone: mutualUserPhone,
        status: "pending",
      });

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [],
        [mutualUserId],
      );

      // The mutual's userId should appear in skipped
      expect(result.skipped).toContain(mutualUserId);

      // No new invitation should be created (the pre-existing one is the only one)
      const invitationRecords = await db
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.tripId, testTripId),
            eq(invitations.inviteePhone, mutualUserPhone),
          ),
        );
      expect(invitationRecords).toHaveLength(1);

      // No new member record should be created (skipped users don't get added)
      const memberRecords = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, mutualUserId)),
        );
      expect(memberRecords).toHaveLength(0);
    });

    it("should send sms_invite notification for existing user auto-added via phone", async () => {
      // Invite the mutual user via their phone number (existing user gets auto-added)
      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [mutualUserPhone],
      );

      // Phone-based invitation should be created
      expect(result.invitations).toHaveLength(1);

      // addedMembers should include the auto-added user
      expect(result.addedMembers).toHaveLength(1);
      expect(result.addedMembers[0].userId).toBe(mutualUserId);

      // Verify sms_invite notification was created
      const notificationRecords = await db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.userId, mutualUserId),
            eq(notifications.tripId, testTripId),
            eq(notifications.type, "sms_invite"),
          ),
        );
      expect(notificationRecords).toHaveLength(1);
      expect(notificationRecords[0].title).toBe("Trip invitation");
      expect(notificationRecords[0].body).toContain("Test Organizer");
      expect(notificationRecords[0].body).toContain("Test Trip");
    });

    it("should handle mixed invites (both userIds and phoneNumbers)", async () => {
      const newPhone = generateUniquePhone();

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [newPhone],
        [mutualUserId],
      );

      // 2 invitations: 1 phone-based + 1 mutual-based
      expect(result.invitations).toHaveLength(2);

      // Mutual user added via userId
      expect(result.addedMembers).toHaveLength(1);
      expect(result.addedMembers[0].userId).toBe(mutualUserId);

      expect(result.skipped).toHaveLength(0);

      // Verify member record for mutual
      const memberRecords = await db
        .select()
        .from(members)
        .where(
          and(eq(members.tripId, testTripId), eq(members.userId, mutualUserId)),
        );
      expect(memberRecords).toHaveLength(1);
    });

    it("should enforce member limit across combined phone and mutual flows", async () => {
      // We already have 2 members (organizer + member). Add 22 more to reach 24.
      const extraPhones: string[] = [];
      for (let i = 0; i < 22; i++) {
        const phone = generateUniquePhone();
        extraPhones.push(phone);
        const [user] = await db
          .insert(users)
          .values({
            phoneNumber: phone,
            displayName: `Filler User ${i}`,
            timezone: "UTC",
          })
          .returning();
        await db.insert(members).values({
          tripId: testTripId,
          userId: user.id,
          status: "going",
        });
      }

      // Now we have 24 members. Try to invite 1 phone + 1 mutual (would be 26)
      const newPhone = generateUniquePhone();

      await expect(
        invitationService.createInvitations(
          testOrganizerId,
          testTripId,
          [newPhone],
          [mutualUserId],
        ),
      ).rejects.toThrow(MemberLimitExceededError);

      // Clean up extra users
      await db
        .delete(users)
        .where(or(...extraPhones.map((phone) => eq(users.phoneNumber, phone))));
    });

    it("should reject non-mutual userId with NotAMutualError", async () => {
      // testNonMemberId is not a mutual of testOrganizerId (doesn't share any trip)
      await expect(
        invitationService.createInvitations(
          testOrganizerId,
          testTripId,
          [],
          [testNonMemberId],
        ),
      ).rejects.toThrow(NotAMutualError);
    });

    it("should skip userIds that are already members of the trip", async () => {
      // testMemberId is already a member of testTripId, but IS a mutual
      // (shares testTripId with organizer). Let's make them share sharedTripId too.
      await db.insert(members).values({
        tripId: sharedTripId,
        userId: testMemberId,
        status: "going",
        isOrganizer: false,
      });

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [],
        [testMemberId],
      );

      expect(result.invitations).toHaveLength(0);
      expect(result.addedMembers).toHaveLength(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]).toBe(testMemberId);
    });

    it("should return addedMembers for both mutual-added and phone-auto-added users", async () => {
      // Create another mutual user to invite via phone
      const mutualUser2Phone = generateUniquePhone();
      const [mutualUser2] = await db
        .insert(users)
        .values({
          phoneNumber: mutualUser2Phone,
          displayName: "Mutual Friend 2",
          timezone: "UTC",
        })
        .returning();

      // Add mutualUser2 to the shared trip to make them a mutual
      await db.insert(members).values({
        tripId: sharedTripId,
        userId: mutualUser2.id,
        status: "going",
        isOrganizer: false,
      });

      // Invite mutualUser1 via userId, mutualUser2 via phone
      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [mutualUser2Phone],
        [mutualUserId],
      );

      // Should have 2 invitations (1 phone for mutualUser2Phone + 1 mutual for mutualUserId)
      expect(result.invitations).toHaveLength(2);

      // Should have 2 addedMembers (one mutual, one phone auto-added)
      expect(result.addedMembers).toHaveLength(2);
      const addedUserIds = result.addedMembers.map((m) => m.userId);
      expect(addedUserIds).toContain(mutualUserId);
      expect(addedUserIds).toContain(mutualUser2.id);

      // Clean up
      await db.delete(users).where(eq(users.phoneNumber, mutualUser2Phone));
    });

    it("should return addedMembers in response for phone-only backwards compatibility", async () => {
      // Phone-only call should include addedMembers (empty if no existing users)
      const newPhone = generateUniquePhone();

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [newPhone],
      );

      expect(result.invitations).toHaveLength(1);
      expect(result.addedMembers).toHaveLength(0);
      expect(result.skipped).toHaveLength(0);
    });

    it("Task 4.2: attaching a mutual whose phone matches a guest claims the guest (no new member row)", async () => {
      // Trip has a guest row with guestPhone = mutual's phone
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Mom",
          guestPhone: mutualUserPhone,
        })
        .returning();

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [],
        [mutualUserId],
      );

      // Claimed mutual reported via addedMembers, not skipped
      expect(result.addedMembers).toHaveLength(1);
      expect(result.addedMembers[0].userId).toBe(mutualUserId);
      expect(result.skipped).toHaveLength(0);
      // No new invitation row for the claimed phone
      expect(result.invitations).toHaveLength(0);

      // NO new member row: exactly one row for this user on this trip...
      const memberRows = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, mutualUserId),
          ),
        );
      expect(memberRows).toHaveLength(1);
      // ...and it is the original guest row claimed in place
      expect(memberRows[0].id).toBe(guest.id);
      expect(memberRows[0].guestPhone).toBeNull();
      expect(memberRows[0].guestDisplayName).toBeNull();
      expect(memberRows[0].claimedAt).not.toBeNull();

      // mutual_invite notification sent to the mutual
      const notificationRecords = await db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.userId, mutualUserId),
            eq(notifications.tripId, testTripId),
            eq(notifications.type, "mutual_invite"),
          ),
        );
      expect(notificationRecords).toHaveLength(1);
    });

    it("Task 4.2 (phone path): inviting an existing user's phone matching a guest claims the guest", async () => {
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Mom",
          guestPhone: mutualUserPhone,
        })
        .returning();

      const memberCountBefore = await db
        .select()
        .from(members)
        .where(eq(members.tripId, testTripId));

      const result = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [mutualUserPhone],
      );

      // Claimed: reported as added, not skipped, no duplicate member insert
      expect(result.addedMembers).toHaveLength(1);
      expect(result.addedMembers[0].userId).toBe(mutualUserId);
      expect(result.skipped).toHaveLength(0);

      const memberRows = await db
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, testTripId),
            eq(members.userId, mutualUserId),
          ),
        );
      expect(memberRows).toHaveLength(1);
      expect(memberRows[0].id).toBe(guest.id);
      expect(memberRows[0].guestPhone).toBeNull();

      // Member count unchanged apart from the in-place claim (cap-neutral)
      const memberCountAfter = await db
        .select()
        .from(members)
        .where(eq(members.tripId, testTripId));
      expect(memberCountAfter).toHaveLength(memberCountBefore.length);
    });
  });

  describe("guest stays on the roster when invited (read-layer presentation)", () => {
    it("keeps a guest with a pending invitation in getTripMembers (organizer + non-organizer)", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Invited Guest",
          guestPhone,
          status: "no_response",
        })
        .returning();
      expect(guest.userId).toBeNull();

      // Guest visible before any invitation exists
      const beforeOrg = await invitationService.getTripMembers(
        testTripId,
        testOrganizerId,
      );
      expect(beforeOrg.find((m) => m.id === guest.id)).toBeDefined();
      const beforeMember = await invitationService.getTripMembers(
        testTripId,
        testMemberId,
      );
      expect(beforeMember.find((m) => m.id === guest.id)).toBeDefined();

      // Phone has no user account -> invitation-only, guest row untouched
      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          guestPhone,
        ]);
      expect(created).toHaveLength(1);

      const afterOrg = await invitationService.getTripMembers(
        testTripId,
        testOrganizerId,
      );
      const guestAfterOrg = afterOrg.find((m) => m.id === guest.id);
      expect(guestAfterOrg).toBeDefined();
      expect(guestAfterOrg!.status).toBe("no_response");
      const afterMember = await invitationService.getTripMembers(
        testTripId,
        testMemberId,
      );
      const guestAfterMember = afterMember.find((m) => m.id === guest.id);
      expect(guestAfterMember).toBeDefined();
      expect(guestAfterMember!.status).toBe("no_response");

      // The invitation still names the guest on the invitations payload
      const list = await invitationService.getInvitationsByTrip(testTripId);
      const entry = list.find((i) => i.inviteePhone === guestPhone);
      expect(entry).toBeDefined();
      expect(entry!.invitedGuestName).toBe("Invited Guest");
    });

    it("keeps the guest when the invitation is failed", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Failed Invite Guest",
          guestPhone,
          status: "no_response",
        })
        .returning();

      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          guestPhone,
        ]);
      expect(created).toHaveLength(1);
      await db
        .update(invitations)
        .set({ status: "failed" })
        .where(eq(invitations.id, created[0].id));

      const asOrg = await invitationService.getTripMembers(
        testTripId,
        testOrganizerId,
      );
      const guestAsOrg = asOrg.find((m) => m.id === guest.id);
      expect(guestAsOrg).toBeDefined();
      expect(guestAsOrg!.status).toBe("no_response");
      const asMember = await invitationService.getTripMembers(
        testTripId,
        testMemberId,
      );
      const guestAsMember = asMember.find((m) => m.id === guest.id);
      expect(guestAsMember).toBeDefined();
      expect(guestAsMember!.status).toBe("no_response");

      // The invitation still names the guest on the invitations payload
      const list = await invitationService.getInvitationsByTrip(testTripId);
      const entry = list.find((i) => i.inviteePhone === guestPhone);
      expect(entry).toBeDefined();
      expect(entry!.invitedGuestName).toBe("Failed Invite Guest");
    });

    it("guest reappears with status no_response after the invitation is revoked", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "Revoked Guest",
          guestPhone,
          status: "going",
        })
        .returning();

      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          guestPhone,
        ]);
      expect(created).toHaveLength(1);

      // RSVP reset on invite (Task B): going -> no_response
      const [resetRow] = await db
        .select({ status: members.status })
        .from(members)
        .where(eq(members.id, guest.id));
      expect(resetRow!.status).toBe("no_response");

      // Still on the roster while the invite is pending
      const whilePending = await invitationService.getTripMembers(
        testTripId,
        testOrganizerId,
      );
      const pendingGuest = whilePending.find((m) => m.id === guest.id);
      expect(pendingGuest).toBeDefined();
      expect(pendingGuest!.status).toBe("no_response");

      await invitationService.revokeInvitation(
        testOrganizerId,
        created[0].id,
      );

      // Guest row survives revoke (unclaimed) and reappears as a member
      const reappeared = await invitationService.getTripMembers(
        testTripId,
        testOrganizerId,
      );
      const guestAgain = reappeared.find((m) => m.id === guest.id);
      expect(guestAgain).toBeDefined();
      expect(guestAgain!.status).toBe("no_response");
      expect(guestAgain!.userId).toBeNull();
    });

    it("resets guest RSVP to no_response on invite (idempotent)", async () => {
      const guestPhone = generateUniquePhone();
      const [guest] = await db
        .insert(members)
        .values({
          tripId: testTripId,
          userId: null,
          guestDisplayName: "RSVP Guest",
          guestPhone,
          status: "going",
        })
        .returning();

      // Seed a pending invitation directly so createInvitations skips it;
      // the reset path only runs for newly created invitations.
      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          guestPhone,
        ]);
      expect(created).toHaveLength(1);

      const [row] = await db
        .select({ status: members.status })
        .from(members)
        .where(eq(members.id, guest.id));
      expect(row!.status).toBe("no_response");

      // Re-inviting the same phone is skipped; status stays no_response
      const again = await invitationService.createInvitations(
        testOrganizerId,
        testTripId,
        [guestPhone],
      );
      expect(again.skipped).toContain(guestPhone);
      const [rowAfter] = await db
        .select({ status: members.status })
        .from(members)
        .where(eq(members.id, guest.id));
      expect(rowAfter!.status).toBe("no_response");
    });

    it("includes invitedGuestName on the invitations list payload", async () => {
      const guestPhone = generateUniquePhone();
      await db.insert(members).values({
        tripId: testTripId,
        userId: null,
        guestDisplayName: "Named Guest",
        guestPhone,
        status: "no_response",
      });

      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          guestPhone,
        ]);
      expect(created).toHaveLength(1);

      const list = await invitationService.getInvitationsByTrip(testTripId);
      const entry = list.find((i) => i.inviteePhone === guestPhone);
      expect(entry).toBeDefined();
      expect(entry!.invitedGuestName).toBe("Named Guest");
    });

    it("omits invitedGuestName when no guest row matches the invite phone", async () => {
      const plainPhone = generateUniquePhone();
      const { invitations: created } =
        await invitationService.createInvitations(testOrganizerId, testTripId, [
          plainPhone,
        ]);
      expect(created).toHaveLength(1);

      const list = await invitationService.getInvitationsByTrip(testTripId);
      const entry = list.find((i) => i.inviteePhone === plainPhone);
      expect(entry).toBeDefined();
      expect(entry!.invitedGuestName).toBeUndefined();
    });
  });
});
