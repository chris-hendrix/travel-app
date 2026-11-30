import { createHash } from "node:crypto";
import {
  invitations,
  members,
  users,
  trips,
  events,
  mutedMembers,
  type Invitation as DBInvitation,
} from "@/db/schema/index.js";
import { eq, and, inArray, isNotNull, isNull, count, sql } from "drizzle-orm";
import type { AppDatabase, AppTransaction } from "@/types/index.js";
import type { IPermissionsService } from "./permissions.service.js";
import type { ISMSService } from "./sms.service.js";
import type { INotificationService } from "./notification.service.js";
import { blockedCounterpartIds, withoutBlocked } from "./moderation.service.js";
import {
  GuestMemberService,
  type IGuestMemberService,
} from "./guest-member.service.js";
import {
  assertNoPaidExpenses,
  cascadeMemberRemoval,
} from "./member-removal.js";
import type { Logger } from "@/types/logger.js";
import { DEFAULT_FRONTEND_ORIGIN } from "@/config/env.js";
import {
  WITHHELD_PHONE,
  isPhoneTombstone,
  phoneForViewer,
} from "@/lib/phone-visibility.js";
import type { MemberWithProfile } from "@journiful/shared/types";
import { fromDrizzle, type PgBoss } from "pg-boss";
import { QUEUE } from "@/queues/types.js";
import type { InvitationSendPayload } from "@/queues/types.js";
import { incrementRateLimitCounter } from "@/db/rate-limit-counter.js";
import {
  PermissionDeniedError,
  TripNotFoundError,
  MemberLimitExceededError,
  InvitationNotFoundError,
  MemberNotFoundError,
  CannotRemoveCreatorError,
  CannotDemoteCreatorError,
  CannotModifyOwnRoleError,
  LastOrganizerError,
  NotAMutualError,
  InvitationRateLimitError,
} from "../errors.js";

const INVITATION_SMS_WINDOW_MS = 24 * 60 * 60 * 1000;
const INVITATION_SMS_ORGANIZER_LIMIT = 25;
const INVITATION_SMS_RECIPIENT_LIMIT = 3;

async function reserveInvitationSmsBudget(
  tx: AppTransaction,
  organizerId: string,
  recipients: string[],
): Promise<void> {
  // Take the organizer row first for every send, then recipient rows in a
  // stable order. This keeps concurrent batches from acquiring recipient
  // budget locks in opposite orders.
  for (const _recipient of recipients) {
    const organizer = await incrementRateLimitCounter(
      tx,
      `invitation:organizer:${organizerId}`,
      INVITATION_SMS_WINDOW_MS,
    );
    if (organizer.current > INVITATION_SMS_ORGANIZER_LIMIT) {
      throw new InvitationRateLimitError();
    }
  }
  for (const recipient of [...recipients].sort()) {
    const recipientBudget = await incrementRateLimitCounter(
      tx,
      `invitation:recipient:${createHash("sha256").update(recipient).digest("hex")}`,
      INVITATION_SMS_WINDOW_MS,
    );
    if (recipientBudget.current > INVITATION_SMS_RECIPIENT_LIMIT) {
      throw new InvitationRateLimitError();
    }
  }
}

/**
 * What the public invitation preview answers with: the trip's identity, and its
 * breadth.
 *
 * Declared once and named, because it is read in three places with three
 * different jobs — the interface below, the implementation, and the mobile
 * client's inline mirror — and a shape copied twice in one file is a shape that
 * drifts in one of the copies.
 *
 * `memberCount` is the roster, not attendance, and that is the same number the
 * app already shows as `going`: `trip.service.ts` counts member rows the same
 * way and `lib/mapping.ts` maps it onto a trip card's `going`. Counting only
 * `status = 'going'` here would make the invite promise a smaller trip than the
 * one the reader lands on — the invite is the same trip seen through a keyhole,
 * so it has to be the same arithmetic. That the two labels disagree ("6 people"
 * here, "6 going" on the card, for a roster containing pending invitations and
 * `no_response` rows) is a product-wide question, not this route's to answer
 * alone.
 */
export type InvitationPreviewPayload = {
  tripName: string;
  destination: string;
  startDate: string | null;
  endDate: string | null;
  inviterName: string;
  inviteePhone: string;
  tripId: string;
  description: string | null;
  coverImageUrl: string | null;
  /** Live (non-deleted) events on the itinerary — a count, never titles. */
  eventCount: number;
  /**
   * Member rows on the trip — a count, never names. Roster, not attendance:
   * a guest row with a pending invitation sits here, and an accepted
   * invitation is written `no_response` until the invitee answers the RSVP
   * control. The same arithmetic as the trip card's `going`.
   */
  memberCount: number;
};

/**
 * Invitation Service Interface
 * Defines the contract for invitation and RSVP management operations
 */
export interface IInvitationService {
  /**
   * Creates batch invitations for a trip
   * @param userId - The ID of the user creating invitations (must be organizer)
   * @param tripId - The ID of the trip
   * @param phoneNumbers - Array of phone numbers to invite
   * @param userIds - Array of mutual user IDs to invite directly
   * @returns Created invitations, skipped entries, and added members
   */
  createInvitations(
    userId: string,
    tripId: string,
    phoneNumbers: string[],
    userIds?: string[],
    transaction?: AppTransaction,
  ): Promise<{
    invitations: DBInvitation[];
    skipped: string[];
    addedMembers: { userId: string; displayName: string }[];
  }>;

  completeMcpInvitations(
    userId: string,
    tripId: string,
    phoneNumbers: string[],
    result: { invitations: DBInvitation[]; skipped: string[]; addedMembers: { userId: string; displayName: string }[] },
  ): Promise<void>;

  /**
   * Gets all invitations for a trip
   * @param tripId - The ID of the trip
   * @returns Invitations with optional invitee names
   */
  getInvitationsByTrip(
    tripId: string,
  ): Promise<
    (DBInvitation & { inviteeName?: string; invitedGuestName?: string })[]
  >;

  /**
   * Revokes an invitation
   * @param userId - The ID of the user revoking (must be organizer)
   * @param invitationId - The ID of the invitation to revoke
   */
  revokeInvitation(userId: string, invitationId: string): Promise<void>;

  /**
   * Updates RSVP status for a trip member
   * @param userId - The ID of the user updating their RSVP
   * @param tripId - The ID of the trip
   * @param status - The new RSVP status
   * @returns Updated member with profile information
   */
  updateRsvp(
    userId: string,
    tripId: string,
    status: "going" | "not_going" | "maybe",
    sharePhone?: boolean,
  ): Promise<MemberWithProfile>;

  /**
   * Gets the current member's per-trip settings
   * @param userId - The ID of the requesting user
   * @param tripId - The ID of the trip
   * @returns Current settings (sharePhone)
   */
  getMySettings(
    userId: string,
    tripId: string,
  ): Promise<{ sharePhone: boolean; calendarExcluded: boolean }>;

  /**
   * Updates the current member's per-trip settings
   * @param userId - The ID of the requesting user
   * @param tripId - The ID of the trip
   * @param sharePhone - Whether to share phone number with other members
   * @returns Updated settings (sharePhone)
   */
  updateMySettings(
    userId: string,
    tripId: string,
    sharePhone: boolean,
  ): Promise<{ sharePhone: boolean; calendarExcluded: boolean }>;

  /**
   * Gets all members of a trip with profile information
   * Phone numbers are included when requesting user is an organizer or member has opted in via sharePhone.
   * Every member of the trip is returned, whatever their status.
   * @param tripId - The ID of the trip
   * @param requestingUserId - The ID of the requesting user
   * @returns Members with profile information
   */
  getTripMembers(
    tripId: string,
    requestingUserId: string,
  ): Promise<MemberWithProfile[]>;

  /**
   * Removes a member from a trip
   * @param userId - The ID of the user performing the removal (must be organizer)
   * @param tripId - The ID of the trip
   * @param memberId - The ID of the member record to remove
   */
  removeMember(userId: string, tripId: string, memberId: string): Promise<void>;

  /**
   * Updates the organizer role of a trip member
   * @param userId - The ID of the user performing the update (must be organizer)
   * @param tripId - The ID of the trip
   * @param memberId - The ID of the member record to update
   * @param isOrganizer - Whether the member should be a co-organizer
   * @returns Updated member with profile information
   */
  updateMemberRole(
    userId: string,
    tripId: string,
    memberId: string,
    isOrganizer: boolean,
  ): Promise<MemberWithProfile>;

  /**
   * Processes pending invitations for a user after signup/login
   * @param userId - The ID of the user
   * @param phoneNumber - The phone number to match invitations against
   */
  processPendingInvitations(userId: string, phoneNumber: string): Promise<void>;

  /**
   * Gets a public preview of an invitation for the invite deep link page
   * @param invitationId - The invitation UUID
   * @returns Preview data for pending, redirect hint for accepted, or null for declined/failed/not found
   */
  getInvitationPreview(invitationId: string): Promise<
    | InvitationPreviewPayload
    | { status: "accepted"; tripId: string }
    | null
  >;

  /**
   * Accepts an invitation for an authenticated user
   * @param invitationId - The invitation UUID
   * @param userId - The authenticated user's ID
   * @returns The tripId on success, or null if not found/not pending/phone mismatch
   */
  acceptInvitation(
    invitationId: string,
    userId: string,
  ): Promise<{ tripId: string } | null>;
}

/**
 * Invitation Service Implementation
 * Handles invitation creation, RSVP management, and member queries
 */
export class InvitationService implements IInvitationService {
  constructor(
    private db: AppDatabase,
    private permissionsService: IPermissionsService,
    private smsService: ISMSService,
    private notificationService: INotificationService,
    private logger?: Logger,
    private boss: PgBoss | null = null,
    private frontendUrl: string = DEFAULT_FRONTEND_ORIGIN,
    private guestMemberService?: IGuestMemberService,
  ) {}

  private getGuestClaimService(): IGuestMemberService {
    return (
      this.guestMemberService ??
      new GuestMemberService(this.db, this.permissionsService)
    );
  }

  /**
   * Creates batch invitations for a trip
   * Skips already-invited and already-member phone numbers
   * Creates member records for phones that belong to existing users
   * Also supports direct mutual invites via userIds
   */
  async createInvitations(
    userId: string,
    tripId: string,
    phoneNumbers: string[],
    userIds: string[] = [],
    transaction?: AppTransaction,
  ): Promise<{
    invitations: DBInvitation[];
    skipped: string[];
    addedMembers: { userId: string; displayName: string }[];
  }> {
    const queryDb = transaction ?? this.db;
    // Check permission
    const canInvite = await this.permissionsService.canInviteMembers(
      userId,
      tripId,
      queryDb,
    );
    if (!canInvite) {
      // Check if trip exists for better error message
      const tripExists = await queryDb
        .select({ id: trips.id })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1);

      if (tripExists.length === 0) {
        throw new TripNotFoundError();
      }

      throw new PermissionDeniedError(
        "Permission denied: only organizers can invite members",
      );
    }

    // Fetch inviter display name and trip name for notification bodies
    const [inviterRow] = await queryDb
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const inviterDisplayName = inviterRow?.displayName ?? "Someone";

    const [tripRow] = await queryDb
      .select({ name: trips.name })
      .from(trips)
      .where(eq(trips.id, tripId))
      .limit(1);
    const tripName = tripRow?.name ?? "a trip";

    // A block stops an invitation from crossing it, in either direction.
    // Read once here, off the transaction handle: it is only used to filter
    // what the inviter asked for, and there is no consistency requirement
    // for it inside the transaction. Both flows below consult it, because
    // the mutual path is the likelier abuse — inviting the person you are
    // blocked with into a second trip.
    const blocked = await blockedCounterpartIds(queryDb, userId);

    let createdInvitations: DBInvitation[] = [];
    let mutualCreatedInvitations: DBInvitation[] = [];
    let skipped: string[] = [];
    let newPhones: string[] = [];
    const addedMembers: { userId: string; displayName: string }[] = [];

    const safeName = inviterDisplayName.slice(0, 20);
    const safeTrip = tripName.slice(0, 30);

    // Track phone-based auto-added users for sms_invite notifications
    const phoneAutoAddedUserIds: string[] = [];

    const writeInvitations = async (tx: AppTransaction) => {
      // Count current members
      const countResult = await tx
        .select({ value: count() })
        .from(members)
        .where(eq(members.tripId, tripId));
      const currentMemberCount = countResult[0]!.value;

      // Check initial limit (before dedup) including both phone and userId invites
      if (currentMemberCount + phoneNumbers.length + userIds.length > 25) {
        throw new MemberLimitExceededError(
          `Member limit exceeded: current ${currentMemberCount} + ${phoneNumbers.length + userIds.length} invites would exceed 25`,
        );
      }

      // === Phone-based invitation flow ===
      if (phoneNumbers.length > 0) {
        // Get already-invited phones
        const alreadyInvited = await tx
          .select({ inviteePhone: invitations.inviteePhone })
          .from(invitations)
          .where(
            and(
              eq(invitations.tripId, tripId),
              inArray(invitations.inviteePhone, phoneNumbers),
            ),
          );
        const alreadyInvitedPhones = new Set(
          alreadyInvited.map((r) => r.inviteePhone),
        );

        // Get phones that are already members
        const existingUsers = await tx
          .select({
            id: users.id,
            phoneNumber: users.phoneNumber,
            displayName: users.displayName,
          })
          .from(users)
          .where(inArray(users.phoneNumber, phoneNumbers));

        const phoneToUserMap = new Map(
          existingUsers.map((u) => [u.phoneNumber, u]),
        );

        // A phone whose owner has a block either way with the inviter is
        // skipped, not refused: an abuser must not be able to tell a block
        // by the answer. Skipping also means the phone never reaches
        // newPhones, so it gains no invitation row, no member row, no SMS
        // and no notification.
        const blockedPhones = new Set(
          phoneNumbers.filter((phone) => {
            const owner = phoneToUserMap.get(phone);
            return owner !== undefined && blocked.has(owner.id);
          }),
        );

        const existingUserIds = existingUsers.map((u) => u.id);
        let alreadyMemberUserIds = new Set<string>();

        if (existingUserIds.length > 0) {
          const existingMembers = await tx
            .select({ userId: members.userId })
            .from(members)
            .where(
              and(
                eq(members.tripId, tripId),
                inArray(members.userId, existingUserIds),
              ),
            );
          alreadyMemberUserIds = new Set(
            existingMembers.map((m) => m.userId).filter((id) => id !== null),
          );
        }

        // Build skipped list for phones
        const alreadyMemberPhones = new Set<string>();
        for (const [phone, user] of phoneToUserMap) {
          if (alreadyMemberUserIds.has(user.id)) {
            alreadyMemberPhones.add(phone);
          }
        }

        // Task 4.2 (phone path): a new phone that belongs to an existing
        // user may match a guest row (guest_phone) on this trip. Claim the
        // guest row in place instead of inserting a duplicate member.
        // Claimed phones bypass both the invited/member skip and the
        // invitation + member inserts below (cap-neutral: row already counted).
        const claimedPhoneSet = new Set<string>();
        if (phoneNumbers.length > 0) {
          const guestRows = await tx
            .select({ guestPhone: members.guestPhone })
            .from(members)
            .where(
              and(
                eq(members.tripId, tripId),
                inArray(members.guestPhone, phoneNumbers),
              ),
            );
          const guestPhoneSet = new Set(
            guestRows
              .map((r) => r.guestPhone)
              .filter((p): p is string => p !== null),
          );
          if (guestPhoneSet.size > 0) {
            const claimService = this.getGuestClaimService();
            for (const phone of phoneNumbers) {
              if (!guestPhoneSet.has(phone)) continue;
              // A block stops the claim too: claiming attaches them to the
              // trip, which is the same act as inviting them.
              if (blockedPhones.has(phone)) continue;
              const existingUser = phoneToUserMap.get(phone);
              if (!existingUser || alreadyMemberUserIds.has(existingUser.id)) {
                continue;
              }
              const claim = await claimService.claimGuestMember(tx, {
                tripId,
                userId: existingUser.id,
                guestPhone: phone,
              });
              if (claim.claimed && claim.member) {
                claimedPhoneSet.add(phone);
                addedMembers.push({
                  userId: existingUser.id,
                  displayName: existingUser.displayName,
                });
                phoneAutoAddedUserIds.push(existingUser.id);
              }
            }
          }
        }

        const phoneSkipped = phoneNumbers.filter(
          (phone) =>
            !claimedPhoneSet.has(phone) &&
            (alreadyInvitedPhones.has(phone) ||
              alreadyMemberPhones.has(phone) ||
              blockedPhones.has(phone)),
        );
        skipped.push(...phoneSkipped);

        // Build newPhones
        const skippedSet = new Set(phoneSkipped);
        newPhones = phoneNumbers.filter(
          (phone) => !skippedSet.has(phone) && !claimedPhoneSet.has(phone),
        );

        if (newPhones.length > 0) {
          // Batch insert invitations
          createdInvitations = await tx
            .insert(invitations)
            .values(
              newPhones.map((phone) => ({
                tripId,
                inviterId: userId,
                inviteePhone: phone,
                status: "pending" as const,
              })),
            )
            .returning();

          // Guest-to-invite conversion (read-layer only): a guest member row
          // (user_id NULL, guest_phone set) with a pending/failed invitation
          // for that phone is presented as INVITED, not as a member.
          // Reset any matching guest row to no_response (idempotent).
          if (newPhones.length > 0) {
            await tx
              .update(members)
              .set({ status: "no_response", updatedAt: new Date() })
              .where(
                and(
                  eq(members.tripId, tripId),
                  sql`${members.userId} IS NULL`,
                  inArray(members.guestPhone, newPhones),
                ),
              );
          }

          // Create member records for phones that belong to existing users
          const newMemberValues: {
            tripId: string;
            userId: string;
            status: "no_response";
            isOrganizer: boolean;
          }[] = [];

          for (const phone of newPhones) {
            const existingUser = phoneToUserMap.get(phone);
            if (existingUser && !alreadyMemberUserIds.has(existingUser.id)) {
              newMemberValues.push({
                tripId,
                userId: existingUser.id,
                status: "no_response",
                isOrganizer: false,
              });
              addedMembers.push({
                userId: existingUser.id,
                displayName: existingUser.displayName,
              });
              phoneAutoAddedUserIds.push(existingUser.id);
            }
          }

          if (newMemberValues.length > 0) {
            await tx.insert(members).values(newMemberValues);
          }
        }
      }

      // === Mutual (userId) invitation flow ===
      if (userIds.length > 0) {
        // Verify each userId is a mutual of the inviter (shares at least one trip).
        // This runs over every submitted id, BEFORE the block and deleted
        // guards below, because NotAMutualError is the one answer a non-mutual
        // gets: an id moved out of this check by a block or by a deletion
        // would make "there is a block between us" or "that account is gone"
        // readable off the response, which is the leak the guards exist to
        // prevent. A batch that mixes a mutual with a non-mutual refuses as a
        // whole, which is the pre-existing behaviour for any bad id.
        const mutualCheckResult = await tx.execute<{
          user_id: string;
        }>(sql`
            SELECT m2.user_id
            FROM members m1
            JOIN members m2 ON m1.trip_id = m2.trip_id AND m1.user_id != m2.user_id
            WHERE m1.user_id = ${userId}
              AND m2.user_id IN (${sql.join(
                userIds.map((id) => sql`${id}`),
                sql`, `,
              )})
            GROUP BY m2.user_id
          `);

        const verifiedMutualIds = new Set(
          mutualCheckResult.rows.map((r) => r.user_id),
        );

        // Reject any non-mutual userIds
        for (const uid of userIds) {
          if (!verifiedMutualIds.has(uid)) {
            throw new NotAMutualError(
              `User ${uid} is not a mutual and cannot be invited directly`,
            );
          }
        }

        // Every id that reached this point is a mutual, so a block and a
        // deletion are then refused exactly as an already-invited one is: the
        // id goes into `skipped`, which is the only answer the caller can
        // distinguish, and nothing is created for it. Both filters sit above
        // the inserts below, so the D5 guarantee is unchanged.
        //
        // A deleted account is not an invitee, and this guard sits beside the
        // block one because it fails in the same place for the same reason:
        // deletion anonymizes the row but keeps its `members` rows (they are
        // the trip's record of the person), so the verification above passes
        // it — and the phone number it would be invited by is a
        // `deleted:<uuid>` tombstone, i.e. an invitation addressed to nobody.
        // The answer is `skipped`, not a throw: 22001 out of the insert used
        // to take the whole batch down with it, and a throw for a mutual would
        // also say more than a skip does. The two refusals are collected into
        // one list so an id that is both blocked and deleted is reported once.
        const deletedRows = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(inArray(users.id, userIds), isNotNull(users.deletedAt)));
        const deletedUserIds = new Set(deletedRows.map((r) => r.id));

        const refusedUserIds = userIds.filter(
          (id) => blocked.has(id) || deletedUserIds.has(id),
        );
        skipped.push(...refusedUserIds);
        const liveInvitableUserIds = userIds.filter(
          (id) => !blocked.has(id) && !deletedUserIds.has(id),
        );

        if (liveInvitableUserIds.length > 0) {
          // Check which userIds are already members of this trip
          const existingTripMembers = await tx
            .select({ userId: members.userId })
            .from(members)
            .where(
              and(
                eq(members.tripId, tripId),
                inArray(members.userId, liveInvitableUserIds),
              ),
            );
          const alreadyMemberMutualIds = new Set(
            existingTripMembers.map((m) => m.userId),
          );

          // Filter out already-member userIds
          const newMutualUserIds = liveInvitableUserIds.filter(
            (uid) => !alreadyMemberMutualIds.has(uid),
          );
          const skippedMutualUserIds = liveInvitableUserIds.filter((uid) =>
            alreadyMemberMutualIds.has(uid),
          );
          skipped.push(...skippedMutualUserIds);

          // Fetch display names and phone numbers for the new mutual invitees
          // (needed up-front so guest claims can match on phone).
          const mutualUsers =
            newMutualUserIds.length > 0
              ? await tx
                  .select({
                    id: users.id,
                    displayName: users.displayName,
                    phoneNumber: users.phoneNumber,
                  })
                  .from(users)
                  .where(inArray(users.id, newMutualUserIds))
              : [];
          const mutualUserMap = new Map(mutualUsers.map((u) => [u.id, u]));

          // Task 4.2 (mutual path): organizer attaching a mutual whose phone
          // matches a guest row (guest_phone) on this trip claims the guest in
          // place — no new member row, no new invitation (cap-neutral).
          const claimedMutualUserIds = new Set<string>();
          if (mutualUsers.length > 0) {
            const mutualPhones = mutualUsers.map((u) => u.phoneNumber);
            const guestRows = await tx
              .select({ guestPhone: members.guestPhone })
              .from(members)
              .where(
                and(
                  eq(members.tripId, tripId),
                  inArray(members.guestPhone, mutualPhones),
                ),
              );
            const guestPhoneSet = new Set(
              guestRows
                .map((r) => r.guestPhone)
                .filter((p): p is string => p !== null),
            );
            if (guestPhoneSet.size > 0) {
              const claimService = this.getGuestClaimService();
              for (const u of mutualUsers) {
                if (!guestPhoneSet.has(u.phoneNumber)) continue;
                const claim = await claimService.claimGuestMember(tx, {
                  tripId,
                  userId: u.id,
                  guestPhone: u.phoneNumber,
                });
                if (claim.claimed && claim.member) {
                  claimedMutualUserIds.add(u.id);
                  addedMembers.push({
                    userId: u.id,
                    displayName: u.displayName,
                  });
                }
              }
            }
          }

          // Re-check limit after filtering both phone and mutual dedup.
          // Claimed mutuals reuse the existing guest row, so they don't count.
          const unclaimedMutualUserIds = newMutualUserIds.filter(
            (uid) => !claimedMutualUserIds.has(uid),
          );
          const totalNew = newPhones.length + unclaimedMutualUserIds.length;
          if (currentMemberCount + totalNew > 25) {
            throw new MemberLimitExceededError(
              `Member limit exceeded: current ${currentMemberCount} + ${totalNew} new invites would exceed 25`,
            );
          }

          if (unclaimedMutualUserIds.length > 0) {
            // Check for already-invited phones among mutuals (dedup)
            const unclaimedMutualUsers = mutualUsers.filter((u) =>
              unclaimedMutualUserIds.includes(u.id),
            );
            const mutualPhones = unclaimedMutualUsers.map((u) => u.phoneNumber);
            const alreadyInvitedMutualRows = await tx
              .select({ inviteePhone: invitations.inviteePhone })
              .from(invitations)
              .where(
                and(
                  eq(invitations.tripId, tripId),
                  inArray(invitations.inviteePhone, mutualPhones),
                ),
              );
            const alreadyInvitedMutualPhones = new Set(
              alreadyInvitedMutualRows.map((r) => r.inviteePhone),
            );

            // Find mutuals whose phones are already invited and add their userId to skipped
            const phonesToSkipUserIds = new Set<string>();
            for (const u of unclaimedMutualUsers) {
              if (alreadyInvitedMutualPhones.has(u.phoneNumber)) {
                skipped.push(u.id);
                phonesToSkipUserIds.add(u.id);
              }
            }

            // Filter to mutuals whose phones are NOT already invited
            // (claimed mutuals already attached above — never re-inserted)
            const eligibleMutualUserIds = unclaimedMutualUserIds.filter(
              (uid) => !phonesToSkipUserIds.has(uid),
            );

            // Create invitation records for eligible mutuals
            if (eligibleMutualUserIds.length > 0) {
              const mutualInviteValues = eligibleMutualUserIds
                .map((uid) => {
                  const u = mutualUserMap.get(uid);
                  if (!u) return null;
                  return {
                    tripId,
                    inviterId: userId,
                    inviteePhone: u.phoneNumber,
                    status: "pending" as const,
                  };
                })
                .filter((v): v is NonNullable<typeof v> => v !== null);

              if (mutualInviteValues.length > 0) {
                mutualCreatedInvitations = await tx
                  .insert(invitations)
                  .values(mutualInviteValues)
                  .returning();
              }
            }

            // Create member records for mutual invitees (all eligible, not just those with invitations)
            if (eligibleMutualUserIds.length > 0) {
              await tx.insert(members).values(
                eligibleMutualUserIds.map((uid) => ({
                  tripId,
                  userId: uid,
                  status: "no_response" as const,
                  isOrganizer: false,
                })),
              );
            }

            // Build addedMembers entries for mutual invitees
            for (const uid of eligibleMutualUserIds) {
              const u = mutualUserMap.get(uid);
              addedMembers.push({
                userId: uid,
                displayName: u?.displayName ?? "Unknown",
              });
            }
          }
        }
      }

      // Charge only the invitations that will actually dispatch an SMS.
      // These atomic counters share the invitation transaction so a rejected
      // batch leaves no invitation, member, or queue rows behind.
      await reserveInvitationSmsBudget(
        tx,
        userId,
        [...createdInvitations, ...mutualCreatedInvitations].map(
          (invitation) => invitation.inviteePhone,
        ),
      );

      // Keep the durable SMS jobs in the same PostgreSQL transaction as the
      // invitation and membership rows. If queue insertion fails, none of the
      // invitation writes commit without their delivery work.
      if (this.boss) {
        const phoneToInvitationId = new Map(
          createdInvitations.map((invitation) => [invitation.inviteePhone, invitation.id]),
        );
        const jobs = [
          ...newPhones.map((phone) => {
            const invitationId = phoneToInvitationId.get(phone);
            return invitationId ? {
              id: invitationId,
              singletonKey: invitationId,
              data: {
                phoneNumber: phone,
                message: `${safeName} invited you to "${safeTrip}" on Journiful!\n${this.frontendUrl}/invite?id=${invitationId}`,
              } satisfies InvitationSendPayload,
            } : null;
          }),
          ...mutualCreatedInvitations.map((invitation) => ({
            id: invitation.id,
            singletonKey: invitation.id,
            data: {
              phoneNumber: invitation.inviteePhone,
              message: `${safeName} invited you to "${safeTrip}" on Journiful!\n${this.frontendUrl}/invite?id=${invitation.id}`,
            } satisfies InvitationSendPayload,
          })),
        ].filter((job): job is NonNullable<typeof job> => job !== null);
        if (jobs.length > 0) {
          await this.boss.insert(QUEUE.INVITATION_SEND, jobs, {
            db: fromDrizzle(tx, sql),
          });
        }
      }
    };
    if (transaction) await writeInvitations(transaction);
    else await this.db.transaction(writeInvitations);

    // With a caller-owned transaction, let that caller commit first. In
    // particular, notification inserts cannot reference membership rows that
    // are still uncommitted on this connection.
    createdInvitations = [...createdInvitations, ...mutualCreatedInvitations];
    if (transaction) return { invitations: createdInvitations, skipped, addedMembers };

    // Tests and isolated installations without pg-boss retain the existing
    // best-effort inline fallback. Production queues are committed above.
    if (!this.boss) {
      for (const phone of newPhones) {
        const invitationId = createdInvitations.find((invitation) => invitation.inviteePhone === phone)?.id;
        await this.smsService.sendMessage(
          phone,
          `${safeName} invited you to "${safeTrip}" on Journiful!\n${this.frontendUrl}/invite?id=${invitationId}`,
          "invite",
        );
      }
      for (const invitation of mutualCreatedInvitations) {
        await this.smsService.sendMessage(
          invitation.inviteePhone,
          `${safeName} invited you to "${safeTrip}" on Journiful!\n${this.frontendUrl}/invite?id=${invitation.id}`,
          "invite",
        );
      }
    }

    // Send sms_invite notifications for existing users auto-added via phone
    for (const autoAddedUserId of phoneAutoAddedUserIds) {
      try {
        await this.notificationService.createNotification({
          userId: autoAddedUserId,
          tripId,
          type: "sms_invite",
          title: "Trip invitation",
          body: `${inviterDisplayName} invited you to ${tripName}`,
          data: { inviterId: userId },
        });
      } catch (err) {
        this.logger?.error(err, "Failed to send sms_invite notification");
      }
    }

    // Send mutual_invite notifications for userId-based invitees
    for (const added of addedMembers) {
      // Skip phone-auto-added users (they already got sms_invite above)
      if (phoneAutoAddedUserIds.includes(added.userId)) {
        continue;
      }
      try {
        await this.notificationService.createNotification({
          userId: added.userId,
          tripId,
          type: "mutual_invite",
          title: "Trip invitation",
          body: `${inviterDisplayName} invited you to ${tripName}`,
          data: { inviterId: userId },
        });
      } catch (err) {
        this.logger?.error(err, "Failed to send mutual_invite notification");
      }
    }
    return { invitations: createdInvitations, skipped, addedMembers };
  }

  /** Dispatch invitation side effects after an MCP-owned transaction commits. */
  async completeMcpInvitations(
    userId: string,
    tripId: string,
    phoneNumbers: string[],
    result: { invitations: DBInvitation[]; skipped: string[]; addedMembers: { userId: string; displayName: string }[] },
  ): Promise<void> {
    const [inviter] = await this.db.select({ displayName: users.displayName }).from(users).where(eq(users.id, userId)).limit(1);
    const [trip] = await this.db.select({ name: trips.name }).from(trips).where(eq(trips.id, tripId)).limit(1);
    const safeName = (inviter?.displayName ?? "Someone").slice(0, 20);
    const safeTrip = (trip?.name ?? "a trip").slice(0, 30);

    if (!this.boss) {
      for (const invitation of result.invitations) {
        await this.smsService.sendMessage(
          invitation.inviteePhone,
          `${safeName} invited you to "${safeTrip}" on Journiful!\n${this.frontendUrl}/invite?id=${invitation.id}`,
          "invite",
        );
      }
    }

    if (result.addedMembers.length === 0) return;
    const addedById = new Map(result.addedMembers.map((member) => [member.userId, member]));
    const usersById = await this.db.select({ id: users.id, phoneNumber: users.phoneNumber }).from(users).where(inArray(users.id, [...addedById.keys()]));
    const phoneSet = new Set(phoneNumbers);
    for (const user of usersById) {
      const added = addedById.get(user.id);
      if (!added) continue;
      try {
        const viaPhone = phoneSet.has(user.phoneNumber);
        await this.notificationService.createNotification({
          userId: added.userId,
          tripId,
          type: viaPhone ? "sms_invite" : "mutual_invite",
          title: "Trip invitation",
          body: `${safeName} invited you to ${safeTrip}`,
          data: { inviterId: userId },
        });
      } catch (err) {
        this.logger?.error(err, "Failed to send invitation notification");
      }
    }
  }

  /**
   * Gets all invitations for a trip with optional invitee names
   */
  async getInvitationsByTrip(
    tripId: string,
  ): Promise<
    (DBInvitation & { inviteeName?: string; invitedGuestName?: string })[]
  > {
    const results = await this.db
      .select({
        invitation: invitations,
        displayName: users.displayName,
        // Read so a deleted invitee's number can be withheld below: the
        // account's row is what says whether the number is still theirs.
        deletedAt: users.deletedAt,
      })
      .from(invitations)
      .leftJoin(users, eq(invitations.inviteePhone, users.phoneNumber))
      .where(eq(invitations.tripId, tripId));

    const guestRows = await this.db
      .select({
        guestPhone: members.guestPhone,
        guestDisplayName: members.guestDisplayName,
      })
      .from(members)
      .where(and(eq(members.tripId, tripId), sql`${members.userId} IS NULL`));
    const guestNameByPhone = new Map<string, string>();
    for (const g of guestRows) {
      if (g.guestPhone !== null && g.guestDisplayName !== null) {
        guestNameByPhone.set(g.guestPhone, g.guestDisplayName);
      }
    }

    return results.map((r) => {
      // Whose number this is decides whether the payload may carry it, through
      // the same helper the roster and the trip detail use. The reader is
      // organizer-only (its controller refuses a non-organizer), so the
      // sharing rule always passes here and the deletion rule is the one that
      // bites: the number a deleted invitee was invited by is released, and
      // `invitee_phone` — a copy of `users.phone_number` — carries the
      // `deleted:<uuid>` marker that says so. The row keeps its place, because
      // it is the trip's record that an invitation went out and the organizer
      // revokes it by id, with the number withheld rather than the field
      // dropped (the response schema requires it).
      const inviteePhone = phoneForViewer(
        {
          phoneNumber: r.invitation.inviteePhone,
          deletedAt: r.deletedAt,
        },
        { isOrg: true },
      );
      const entry: DBInvitation & {
        inviteeName?: string;
        invitedGuestName?: string;
      } = {
        ...r.invitation,
        inviteePhone: inviteePhone ?? WITHHELD_PHONE,
      };
      if (r.displayName) {
        entry.inviteeName = r.displayName;
      }
      const guestName = guestNameByPhone.get(r.invitation.inviteePhone);
      if (guestName !== undefined) {
        entry.invitedGuestName = guestName;
      }
      return entry;
    });
  }

  /**
   * Revokes an invitation and removes associated member record
   */
  async revokeInvitation(userId: string, invitationId: string): Promise<void> {
    // Look up invitation
    const [invitation] = await this.db
      .select({
        id: invitations.id,
        tripId: invitations.tripId,
        inviteePhone: invitations.inviteePhone,
      })
      .from(invitations)
      .where(eq(invitations.id, invitationId))
      .limit(1);

    if (!invitation) {
      throw new InvitationNotFoundError();
    }

    // Check if user is organizer
    const isOrg = await this.permissionsService.isOrganizer(
      userId,
      invitation.tripId,
    );
    if (!isOrg) {
      throw new PermissionDeniedError(
        "Permission denied: only organizers can revoke invitations",
      );
    }

    // Revoking cancels the invitation and nothing else.
    //
    // It used to delete the invitee's member row as well, and it was the one
    // removal path with no money guard — a member who had paid (or merely owed
    // a share) made this a raw FK 500, and a member who had not was silently
    // thrown off the trip by a button that says "revoke invitation". Two
    // fixes in one: removal now cascades the split (`member-removal.ts`) and
    // only `removeMember` performs it, so this path stops deleting members
    // rather than becoming a fourth caller of the cascade. An organizer who
    // wants the member gone has `removeMember` for exactly that.
    await this.db.delete(invitations).where(eq(invitations.id, invitationId));
  }

  /**
   * Removes a member from a trip
   * Deletes the member record and associated invitation if one exists
   */
  async removeMember(
    userId: string,
    tripId: string,
    memberId: string,
  ): Promise<void> {
    // Check if requesting user is organizer
    const isOrg = await this.permissionsService.isOrganizer(userId, tripId);
    if (!isOrg) {
      throw new PermissionDeniedError(
        "Permission denied: only organizers can remove members",
      );
    }

    // Load target member and trip creator in parallel
    const [memberResult, tripResult] = await Promise.all([
      this.db
        .select({
          id: members.id,
          userId: members.userId,
          guestPhone: members.guestPhone,
          isOrganizer: members.isOrganizer,
        })
        .from(members)
        .where(and(eq(members.id, memberId), eq(members.tripId, tripId)))
        .limit(1),
      this.db
        .select({ createdBy: trips.createdBy })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1),
    ]);

    const member = memberResult[0];
    const trip = tripResult[0];

    if (!member) {
      throw new MemberNotFoundError();
    }

    if (trip && member.userId === trip.createdBy) {
      throw new CannotRemoveCreatorError();
    }

    // If target is an organizer, check they're not the last one.
    // NOTE: believed unreachable — the creator guard above fires first for
    // the only organizer who can never be removed (the creator's member row
    // is inserted with isOrganizer: true at trip creation and nothing can
    // demote or remove the creator), so an organizer set of size 1 can only
    // be the creator. Kept as a safety net.
    if (member.isOrganizer) {
      const [organizerCount] = await this.db
        .select({ value: count() })
        .from(members)
        .where(and(eq(members.tripId, tripId), eq(members.isOrganizer, true)));

      if (organizerCount!.value <= 1) {
        throw new LastOrganizerError();
      }
    }

    // Delete invitation and member in a transaction for consistency. The
    // money is settled in the same transaction (`member-removal.ts`): a payer
    // is refused, a participant's rows go and the split is re-shared.
    await this.db.transaction(async (tx) => {
      await assertNoPaidExpenses(tx, memberId);

      // Claimed guest rows (userId set, guestPhone NULL) take the userId
      // path below like any other member; unclaimed guest rows (userId
      // NULL) cancel the invitation keyed by their guestPhone.
      if (member.userId) {
        // Find and delete associated invitation via user's phone number
        const [targetUser] = await tx
          .select({ phoneNumber: users.phoneNumber })
          .from(users)
          .where(eq(users.id, member.userId))
          .limit(1);

        if (targetUser) {
          await tx
            .delete(invitations)
            .where(
              and(
                eq(invitations.tripId, tripId),
                eq(invitations.inviteePhone, targetUser.phoneNumber),
              ),
            );
        }
      } else if (member.guestPhone) {
        // Guest branch (userId NULL): cancel this trip's invitations for
        // the guest's phone — same row-delete semantics as
        // revokeInvitation. Scoped to the trip so an identical phone on
        // another trip is never touched.
        await tx
          .delete(invitations)
          .where(
            and(
              eq(invitations.tripId, tripId),
              eq(invitations.inviteePhone, member.guestPhone),
            ),
          );
      }

      // Out of the money first (their participant rows, the re-split), then
      // out of the trip: the member delete cascades to member_travel.
      await cascadeMemberRemoval(tx, memberId);
      await tx.delete(members).where(eq(members.id, memberId));
    });
  }

  /**
   * Updates RSVP status for a trip member
   */
  async updateRsvp(
    userId: string,
    tripId: string,
    status: "going" | "not_going" | "maybe",
    sharePhone?: boolean,
  ): Promise<MemberWithProfile> {
    // Check permission
    const canUpdate = await this.permissionsService.canUpdateRsvp(
      userId,
      tripId,
    );
    if (!canUpdate) {
      // Check if trip exists for better error message
      const tripExists = await this.db
        .select({ id: trips.id })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1);

      if (tripExists.length === 0) {
        throw new TripNotFoundError();
      }

      throw new PermissionDeniedError(
        "Permission denied: only members can update RSVP",
      );
    }

    // Update member status
    await this.db
      .update(members)
      .set({
        status,
        ...(sharePhone !== undefined ? { sharePhone } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(members.tripId, tripId), eq(members.userId, userId)));

    // Create default notification preferences when RSVP changes to "going"
    if (status === "going") {
      try {
        await this.notificationService.createDefaultPreferences(userId, tripId);
      } catch (err) {
        this.logger?.error(
          err,
          "Failed to create default notification preferences",
        );
      }
    }

    // Query updated member with profile info
    const queryResult = await this.db
      .select({
        id: members.id,
        userId: members.userId,
        displayName: users.displayName,
        profilePhotoUrl: users.profilePhotoUrl,
        handles: users.handles,
        status: members.status,
        isOrganizer: members.isOrganizer,
        createdAt: members.createdAt,
      })
      .from(members)
      .innerJoin(users, eq(members.userId, users.id))
      .where(and(eq(members.tripId, tripId), eq(members.userId, userId)))
      .limit(1);

    const result = queryResult[0]!;

    return {
      id: result.id,
      userId: result.userId,
      displayName: result.displayName,
      profilePhotoUrl: result.profilePhotoUrl,
      handles: result.handles ?? null,
      status: result.status,
      isOrganizer: result.isOrganizer,
      createdAt: result.createdAt.toISOString(),
    };
  }

  /**
   * Gets the current member's per-trip settings
   */
  async getMySettings(
    userId: string,
    tripId: string,
  ): Promise<{ sharePhone: boolean; calendarExcluded: boolean }> {
    const membershipInfo = await this.permissionsService.getMembershipInfo(
      userId,
      tripId,
    );
    if (!membershipInfo.isMember) {
      throw new PermissionDeniedError(
        "Permission denied: only members can view settings",
      );
    }

    const result = await this.db
      .select({
        sharePhone: members.sharePhone,
        calendarExcluded: members.calendarExcluded,
      })
      .from(members)
      .where(and(eq(members.tripId, tripId), eq(members.userId, userId)))
      .limit(1);

    return {
      sharePhone: result[0]!.sharePhone,
      calendarExcluded: result[0]!.calendarExcluded,
    };
  }

  /**
   * Updates the current member's per-trip settings
   */
  async updateMySettings(
    userId: string,
    tripId: string,
    sharePhone: boolean,
  ): Promise<{ sharePhone: boolean; calendarExcluded: boolean }> {
    const membershipInfo = await this.permissionsService.getMembershipInfo(
      userId,
      tripId,
    );
    if (!membershipInfo.isMember) {
      throw new PermissionDeniedError(
        "Permission denied: only members can update settings",
      );
    }

    await this.db
      .update(members)
      .set({ sharePhone, updatedAt: new Date() })
      .where(and(eq(members.tripId, tripId), eq(members.userId, userId)));

    const updatedResult = await this.db
      .select({
        sharePhone: members.sharePhone,
        calendarExcluded: members.calendarExcluded,
      })
      .from(members)
      .where(and(eq(members.tripId, tripId), eq(members.userId, userId)))
      .limit(1);

    return {
      sharePhone: updatedResult[0]!.sharePhone,
      calendarExcluded: updatedResult[0]!.calendarExcluded,
    };
  }

  /**
   * Gets all members of a trip with profile information
   * Phone numbers included when requesting user is organizer or member has sharePhone enabled.
   * Every member of the trip is returned, whatever their status.
   */
  async getTripMembers(
    tripId: string,
    requestingUserId: string,
  ): Promise<MemberWithProfile[]> {
    // Check membership and organizer status in a single query
    const membershipInfo = await this.permissionsService.getMembershipInfo(
      requestingUserId,
      tripId,
    );
    if (!membershipInfo.isMember) {
      throw new PermissionDeniedError(
        "Permission denied: only members can view trip members",
      );
    }

    const isOrg = membershipInfo.isOrganizer;

    // Query members with user profiles. Guest rows (userId NULL) have no
    // users row, so leftJoin + COALESCE keeps them in the result set with
    // the guest display name (Task 5.1).
    const results = await this.db
      .select({
        id: members.id,
        userId: members.userId,
        displayName: sql<string>`COALESCE(${users.displayName}, ${members.guestDisplayName})`,
        profilePhotoUrl: users.profilePhotoUrl,
        handles: users.handles,
        phoneNumber: users.phoneNumber,
        // Read so the phone number can be masked below: a soft-deleted
        // account's number is a `deleted:<uuid>` tombstone.
        deletedAt: users.deletedAt,
        guestPhone: members.guestPhone,
        sharePhone: members.sharePhone,
        status: members.status,
        isOrganizer: members.isOrganizer,
        createdAt: members.createdAt,
      })
      .from(members)
      .leftJoin(users, eq(members.userId, users.id))
      .where(eq(members.tripId, tripId));

    // Get muted members for this trip (only when requesting user is organizer)
    let mutedUserIds: Set<string> = new Set();
    if (isOrg) {
      const mutedRows = await this.db
        .select({ userId: mutedMembers.userId })
        .from(mutedMembers)
        .where(eq(mutedMembers.tripId, tripId));
      mutedUserIds = new Set(mutedRows.map((r) => r.userId));
    }

    // A block is symmetric and applies to an organizer too, so there is no
    // role that outranks it: a blocked member simply is not in this roster.
    // The relation has one definition, so the roster reads it through the
    // same helper the push fan-out uses rather than joining a second SQL
    // shape — guest rows (userId NULL) are never in the set and stay.
    const blocked = await blockedCounterpartIds(this.db, requestingUserId);
    const visible = withoutBlocked(results, blocked);

    // A non-organizer's roster is the whole trip: every member and every
    // guest is returned, whatever their status. Invitations stay
    // organizer-only, gated separately at the invitations route.
    return visible.map((r) => {
      // A soft-deleted account has no phone number to show, and a member has no
      // claim on one that is not shared with them: both rules are the
      // helper's, so a reader that carries a number routes through it rather
      // than remembering them. `null` is rendered as the absent field the
      // client already draws as no number line.
      const phoneNumber = phoneForViewer(
        { phoneNumber: r.phoneNumber, deletedAt: r.deletedAt },
        { isOrg, sharePhone: r.sharePhone },
      );
      // The guest number is the organizer's own entry, so the sharing rule
      // does not apply to it — but it still goes through the helper, because a
      // released number's marker is not a number whichever column holds it.
      const guestPhone = phoneForViewer(
        { phoneNumber: r.guestPhone, deletedAt: null },
        { isOrg },
      );

      return {
        id: r.id,
        userId: r.userId,
        displayName: r.displayName,
        profilePhotoUrl: r.profilePhotoUrl,
        handles: r.handles ?? null,
        ...(phoneNumber !== null ? { phoneNumber } : {}),
        ...(isOrg && r.userId === null && guestPhone !== null
          ? { guestPhone }
          : {}),
        status: r.status,
        isOrganizer: r.isOrganizer,
        ...(isOrg
          ? { isMuted: r.userId !== null && mutedUserIds.has(r.userId) }
          : {}),
        ...(isOrg ? { sharePhone: r.sharePhone } : {}),
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  /**
   * Updates the organizer role of a trip member
   * Validates permissions, prevents demoting trip creator and self-modification
   */
  async updateMemberRole(
    userId: string,
    tripId: string,
    memberId: string,
    isOrganizer: boolean,
  ): Promise<MemberWithProfile> {
    // Check if requesting user is organizer
    const canManage = await this.permissionsService.isOrganizer(userId, tripId);
    if (!canManage) {
      // Check if trip exists for better error message
      const tripExists = await this.db
        .select({ id: trips.id })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1);

      if (tripExists.length === 0) {
        throw new TripNotFoundError();
      }

      throw new PermissionDeniedError(
        "Permission denied: only organizers can update member roles",
      );
    }

    // Load target member and trip creator in parallel
    const [memberResult, tripResult] = await Promise.all([
      this.db
        .select({
          id: members.id,
          userId: members.userId,
          isOrganizer: members.isOrganizer,
        })
        .from(members)
        .where(and(eq(members.id, memberId), eq(members.tripId, tripId)))
        .limit(1),
      this.db
        .select({ createdBy: trips.createdBy })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1),
    ]);

    const member = memberResult[0];
    const trip = tripResult[0];

    if (!member) {
      throw new MemberNotFoundError();
    }

    // Guests (no attached user account) can never be organizers
    if (member.userId === null) {
      throw new PermissionDeniedError(
        "Permission denied: guest members cannot be organizers",
      );
    }

    // Prevent self-promote/demote
    if (member.userId === userId) {
      throw new CannotModifyOwnRoleError();
    }

    if (trip && member.userId === trip.createdBy) {
      throw new CannotDemoteCreatorError();
    }

    // If demoting, check they're not the last organizer.
    // NOTE: believed unreachable — the creator guard above fires first for
    // the only organizer who can never be demoted (the creator's member row
    // is inserted with isOrganizer: true at trip creation and nothing can
    // demote or remove the creator), so an organizer set of size 1 can only
    // be the creator. Kept as a safety net.
    if (!isOrganizer && member.isOrganizer) {
      const [organizerCount] = await this.db
        .select({ value: count() })
        .from(members)
        .where(and(eq(members.tripId, tripId), eq(members.isOrganizer, true)));

      if (organizerCount!.value <= 1) {
        throw new LastOrganizerError();
      }
    }

    // Update the member's organizer status
    await this.db
      .update(members)
      .set({ isOrganizer, updatedAt: new Date() })
      .where(eq(members.id, memberId));

    // Query updated member with profile info (leftJoin so guest rows are
    // never dropped by the join audit; guests are rejected above)
    const queryResult = await this.db
      .select({
        id: members.id,
        userId: members.userId,
        displayName: sql<string>`COALESCE(${users.displayName}, ${members.guestDisplayName})`,
        profilePhotoUrl: users.profilePhotoUrl,
        handles: users.handles,
        status: members.status,
        isOrganizer: members.isOrganizer,
        createdAt: members.createdAt,
      })
      .from(members)
      .leftJoin(users, eq(members.userId, users.id))
      .where(eq(members.id, memberId))
      .limit(1);

    const result = queryResult[0]!;

    return {
      id: result.id,
      userId: result.userId,
      displayName: result.displayName,
      profilePhotoUrl: result.profilePhotoUrl,
      handles: result.handles ?? null,
      status: result.status,
      isOrganizer: result.isOrganizer,
      createdAt: result.createdAt.toISOString(),
    };
  }

  /**
   * Processes pending invitations for a user after signup/login
   * Creates member records and updates invitation status
   */
  async processPendingInvitations(
    userId: string,
    phoneNumber: string,
  ): Promise<void> {
    // Find all pending invitations for this phone
    const pendingInvitations = await this.db
      .select({ id: invitations.id, tripId: invitations.tripId })
      .from(invitations)
      .where(
        and(
          eq(invitations.inviteePhone, phoneNumber),
          eq(invitations.status, "pending"),
        ),
      );

    // Task 4.3: guest rows claim on phone match alone — even with no
    // pending invitation for that phone (e.g. guest created name+phone,
    // never sent an invite). Look up guest trips up-front so the early
    // return only fires when there is truly nothing to do.
    const guestTrips = await this.db
      .select({ tripId: members.tripId })
      .from(members)
      .where(eq(members.guestPhone, phoneNumber));

    if (pendingInvitations.length === 0 && guestTrips.length === 0) return;

    const tripIds = pendingInvitations.map((inv) => inv.tripId);
    const guestTripIds = guestTrips.map((g) => g.tripId);
    const allTripIds = [...new Set([...tripIds, ...guestTripIds])];

    await this.db.transaction(async (tx) => {
      // Batch: get all existing memberships for these trips
      const existingMembers = await tx
        .select({ tripId: members.tripId })
        .from(members)
        .where(
          and(inArray(members.tripId, allTripIds), eq(members.userId, userId)),
        );

      const existingTripIds = new Set(existingMembers.map((m) => m.tripId));

      const claimService = this.getGuestClaimService();

      // Task 4.3: claim guest rows matching the phone before inserting.
      // Claimed trips are cap-neutral (the guest row already counted) and
      // must not get a second member row.
      const claimedTripIds = new Set<string>();
      for (const tripId of allTripIds) {
        if (existingTripIds.has(tripId)) continue;
        const claim = await claimService.claimGuestMember(tx, {
          tripId,
          userId,
          guestPhone: phoneNumber,
        });
        if (claim.claimed) {
          claimedTripIds.add(tripId);
        }
      }

      // Batch: insert new members for trips where user isn't already a
      // member AND no guest row was claimed (invitation-only trips).
      //
      // `going`, not the column default, for the reason `D7` gives the claim
      // path (`guest-member.service.ts`): signing in with the invited number is
      // this product's acceptance — the invite's own copy is "Sign in to join"
      // — so it is the person's first real answer to the RSVP. The default is
      // right for a row the *organizer* created by inviting somebody who has
      // not answered yet; it is wrong for a row the invitee's own sign-in
      // creates. `canViewFullTrip` requires `going`, so the difference is
      // whether the traveler lands on the trip or on a preview of it.
      const newMemberTrips = pendingInvitations.filter(
        (inv) =>
          !existingTripIds.has(inv.tripId) && !claimedTripIds.has(inv.tripId),
      );

      if (newMemberTrips.length > 0) {
        await tx.insert(members).values(
          newMemberTrips.map((inv) => ({
            tripId: inv.tripId,
            userId,
            status: "going" as const,
            isOrganizer: false,
          })),
        );
      }

      // Batch: update all invitations to accepted
      const invitationIds = pendingInvitations.map((inv) => inv.id);
      await tx
        .update(invitations)
        .set({
          status: "accepted",
          respondedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(inArray(invitations.id, invitationIds));
    });
  }

  /**
   * Gets a public preview of an invitation for the invite deep link page.
   * Returns preview data for pending invitations, a redirect hint for accepted
   * invitations, and null for declined/failed/not found.
   */
  async getInvitationPreview(invitationId: string): Promise<
    | InvitationPreviewPayload
    | { status: "accepted"; tripId: string }
    | null
  > {
    const [row] = await this.db
      .select({
        status: invitations.status,
        tripId: invitations.tripId,
        inviteePhone: invitations.inviteePhone,
        tripName: trips.name,
        destination: trips.destination,
        startDate: trips.startDate,
        endDate: trips.endDate,
        description: trips.description,
        coverImageUrl: trips.coverImageUrl,
        inviterName: users.displayName,
      })
      .from(invitations)
      .innerJoin(trips, eq(invitations.tripId, trips.id))
      .innerJoin(users, eq(invitations.inviterId, users.id))
      .where(eq(invitations.id, invitationId))
      .limit(1);

    if (!row) return null;

    if (row.status === "accepted") {
      return { status: "accepted", tripId: row.tripId };
    }

    if (row.status !== "pending") {
      return null;
    }

    // Two counts, not two lists. The card says "6 people" and "4 activities
    // planned" and stops there: this route is public and un-authenticated, so
    // a roster, itinerary titles, a lodging address or a member's phone would
    // be a stranger's reading of somebody else's travel plans. `showAllMembers`
    // is not consulted either — nothing in the API enforces it yet, so keying
    // the preview's privacy on it would invent semantics rather than respect
    // them.
    //
    // The member count is `count(*)` on purpose, and it is the number the trip
    // card already calls `going` (`trip.service.ts:getMemberCount`,
    // `lib/mapping.ts`). Filtering to `status = 'going'` would read as more
    // honest and would in fact understate the trip the reader lands on, since
    // accepting an invitation writes `no_response` until the invitee answers
    // the RSVP control.
    const [eventRow, memberRow] = await Promise.all([
      this.db
        .select({ value: count() })
        .from(events)
        .where(and(eq(events.tripId, row.tripId), isNull(events.deletedAt))),
      this.db
        .select({ value: count() })
        .from(members)
        .where(eq(members.tripId, row.tripId)),
    ]);

    // Mask phone: show last 4 digits only (e.g. "+1555****890"). A released
    // number's marker is not a number and its tail is not one either, so there
    // is nothing here to mask: the field is withheld rather than sliced. The
    // freeze below then passes it through unchanged, since it is shorter than
    // the slice's threshold.
    const phone = isPhoneTombstone(row.inviteePhone)
      ? WITHHELD_PHONE
      : row.inviteePhone;
    const maskedPhone =
      phone.length > 4
        ? phone.slice(0, phone.length - 4).replace(/\d/g, "*") + phone.slice(-4)
        : phone;

    return {
      tripName: row.tripName,
      destination: row.destination,
      startDate: row.startDate,
      endDate: row.endDate,
      inviterName: row.inviterName,
      inviteePhone: maskedPhone,
      tripId: row.tripId,
      description: row.description,
      coverImageUrl: row.coverImageUrl,
      eventCount: eventRow?.[0]?.value ?? 0,
      memberCount: memberRow?.[0]?.value ?? 0,
    };
  }

  /**
   * Accepts a single invitation for an authenticated user.
   * Validates the invitation is pending and the user's phone matches inviteePhone.
   * Creates a member record and flips status to accepted.
   */
  async acceptInvitation(
    invitationId: string,
    userId: string,
  ): Promise<{ tripId: string } | null> {
    // Look up the invitation
    const [invitation] = await this.db
      .select({
        id: invitations.id,
        tripId: invitations.tripId,
        inviteePhone: invitations.inviteePhone,
        status: invitations.status,
      })
      .from(invitations)
      .where(eq(invitations.id, invitationId))
      .limit(1);

    if (!invitation || invitation.status !== "pending") {
      return null;
    }

    // Look up the authenticated user's phone number
    const [user] = await this.db
      .select({ phoneNumber: users.phoneNumber })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user || user.phoneNumber !== invitation.inviteePhone) {
      return null;
    }

    await this.db.transaction(async (tx) => {
      // Check if already a member
      const existing = await tx
        .select({ id: members.id })
        .from(members)
        .where(
          and(
            eq(members.tripId, invitation.tripId),
            eq(members.userId, userId),
          ),
        )
        .limit(1);

      if (existing.length === 0) {
        // Task 4.3: convert the guest row in place when one matches the
        // invite phone; only insert when no guest row existed.
        const claim = await this.getGuestClaimService().claimGuestMember(tx, {
          tripId: invitation.tripId,
          userId,
          guestPhone: invitation.inviteePhone,
        });
        if (!claim.claimed) {
          // Cap: the insert leg bypasses batch-create's limit check —
          // enforce the same 25-member cap here.
          const [countRow] = await tx
            .select({ value: count() })
            .from(members)
            .where(eq(members.tripId, invitation.tripId));
          if ((countRow?.value ?? 0) + 1 > 25) {
            throw new MemberLimitExceededError(
              "Member limit exceeded: trip already has 25 members",
            );
          }
          await tx.insert(members).values({
            tripId: invitation.tripId,
            userId,
            // `going`: this path runs for an explicit acceptance, which is an
            // answer. Same rule as the claim leg above and as `D7` in
            // `guest-member.service.ts` — the no-answer default belongs to a
            // row an organizer created, never to one an acceptance does.
            status: "going",
            isOrganizer: false,
          });
        }
      }

      await tx
        .update(invitations)
        .set({
          status: "accepted",
          respondedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(invitations.id, invitationId));
    });

    return { tripId: invitation.tripId };
  }
}
