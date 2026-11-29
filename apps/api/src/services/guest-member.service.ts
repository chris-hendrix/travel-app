import {
  members,
  users,
  invitations,
} from "@/db/schema/index.js";
import { eq, and, count, ne, inArray } from "drizzle-orm";
import type { AppDatabase, AppTransaction } from "@/types/index.js";
import type { IPermissionsService } from "./permissions.service.js";
import type {
  CreateGuestInput,
  UpdateGuestInput,
} from "@journiful/shared/schemas";
import { phoneNumberSchema } from "@journiful/shared/schemas";
import { blockedCounterpartIds } from "./moderation.service.js";
import {
  assertNoPaidExpenses,
  cascadeMemberRemoval,
} from "./member-removal.js";
import {
  PermissionDeniedError,
  MemberLimitExceededError,
  DuplicateMemberError,
  MemberNotFoundError,
  GuestHasPaymentsError,
} from "../errors.js";

export const MAX_TRIP_MEMBERS = 25;

/** Executor supporting SELECT ... FOR UPDATE + UPDATEs + savepoint tx (db or caller tx). */
type ClaimExecutor = Pick<AppTransaction, "select" | "update" | "transaction">;

export interface ClaimGuestMemberInput {
  tripId: string;
  userId: string;
  guestPhone: string;
}

export interface ClaimGuestMemberResult {
  claimed: boolean;
  alreadyClaimed?: boolean;
  member?: typeof members.$inferSelect;
}

export interface IGuestMemberService {
  createGuest(
    tripId: string,
    requesterUserId: string,
    input: CreateGuestInput,
  ): Promise<typeof members.$inferSelect>;
  updateGuest(
    tripId: string,
    requesterUserId: string,
    memberId: string,
    input: UpdateGuestInput,
  ): Promise<typeof members.$inferSelect>;
  deleteGuest(
    tripId: string,
    requesterUserId: string,
    memberId: string,
  ): Promise<void>;
  claimGuestMember(
    tx: ClaimExecutor,
    input: ClaimGuestMemberInput,
  ): Promise<ClaimGuestMemberResult>;
}

export class GuestMemberService implements IGuestMemberService {
  constructor(
    private db: AppDatabase,
    private permissionsService: IPermissionsService,
  ) {}

  async createGuest(
    tripId: string,
    requesterUserId: string,
    input: CreateGuestInput,
  ) {
    const isOrg = await this.permissionsService.isOrganizer(
      requesterUserId,
      tripId,
    );
    if (!isOrg) {
      throw new PermissionDeniedError(
        "Permission denied: only organizers can add guests",
      );
    }

    // Normalize phone via the same shared validator invitations use
    const guestPhone =
      input.guestPhone !== undefined
        ? phoneNumberSchema.parse(input.guestPhone)
        : undefined;

    // Cap count + guards + insert run in one transaction so concurrent
    // creates cannot breach the 25-member cap. The partial unique index
    // members_trip_guest_phone_unique still backstops the race: the loser
    // hits 23505 on INSERT, mapped to a clean 409 below.
    try {
      return await this.db.transaction(async (tx) => {
        // Cap: count(*) FROM members WHERE trip_id (guests count too)
        const [countRow] = await tx
          .select({ value: count() })
          .from(members)
          .where(eq(members.tripId, tripId));
        if ((countRow?.value ?? 0) + 1 > MAX_TRIP_MEMBERS) {
          throw new MemberLimitExceededError(
            "Member limit exceeded: trip already has 25 members",
          );
        }

        if (guestPhone !== undefined) {
          await this.assertPhoneAvailableTx(tx, tripId, guestPhone);
          await this.assertGuestPhoneNotBlockedTx(
            tx,
            requesterUserId,
            guestPhone,
          );
        }

        const [guest] = await tx
          .insert(members)
          .values({
            tripId,
            userId: null,
            guestDisplayName: input.displayName,
            ...(guestPhone !== undefined ? { guestPhone } : {}),
          })
          .returning();
        return guest!;
      });
    } catch (err) {
      if (err instanceof MemberLimitExceededError) throw err;
      if (err instanceof DuplicateMemberError) throw err;
      const pgCode =
        err !== null && typeof err === "object"
          ? ((err as { code?: unknown }).code ??
            (err as { cause?: { code?: unknown } }).cause?.code)
          : undefined;
      if (pgCode === "23505") {
        throw new DuplicateMemberError(
          "A guest with this phone number is already in this trip",
        );
      }
      throw err;
    }
  }

  async updateGuest(
    tripId: string,
    requesterUserId: string,
    memberId: string,
    input: UpdateGuestInput,
  ) {
    await this.requireOrganizer(requesterUserId, tripId);
    const guest = await this.requireGuestRow(tripId, memberId);

    // Re-validate phone guards when guestPhone is being set
    let guestPhone: string | undefined;
    if (input.guestPhone !== undefined) {
      guestPhone = phoneNumberSchema.parse(input.guestPhone);
      // Inviting an existing guest creates a pending invitation for its own
      // phone — only enforce the pending/failed-invitation collision guard
      // when the phone is actually changing, so same-phone PATCH stays 200.
      const phoneChanging = guestPhone !== guest.guestPhone;
      await this.assertPhoneAvailable(tripId, guestPhone, guest.id, phoneChanging);

      // A number this PATCH puts on the row crosses the same block the create
      // path refuses: the claim on the owner's next sign-in matches on the
      // phone the row carries, so a re-phone is the same act one PATCH later.
      // A row that already carries the number is the pre-existing-row case a
      // block deliberately leaves alone, so only a change is refused — the
      // same line `checkInvitation` above draws.
      if (phoneChanging) {
        await this.assertGuestPhoneNotBlockedTx(
          this.db,
          requesterUserId,
          guestPhone,
        );
      }
    }

    // A re-phoned guest must not leave its old invitation behind. That
    // invitation was addressed to a number this guest no longer carries,
    // and both removal paths cancel by the guest's CURRENT phone — so an
    // orphan here would outlive the guest and come back as a nameless
    // invited row, which is the state this work set out to remove.
    const abandonedPhone =
      guestPhone !== undefined && guestPhone !== guest.guestPhone
        ? guest.guestPhone
        : null;

    try {
      const [updated] = await this.db.transaction(async (tx) => {
        if (abandonedPhone) {
          await tx
            .delete(invitations)
            .where(
              and(
                eq(invitations.tripId, tripId),
                eq(invitations.inviteePhone, abandonedPhone),
              ),
            );
        }
        return tx
          .update(members)
          .set({
            ...(input.displayName !== undefined
              ? { guestDisplayName: input.displayName }
              : {}),
            ...(guestPhone !== undefined ? { guestPhone } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
          })
          .where(eq(members.id, guest.id))
          .returning();
      });
      return updated!;
    } catch (err) {
      const pgCode =
        err !== null && typeof err === "object"
          ? ((err as { code?: unknown }).code ??
            (err as { cause?: { code?: unknown } }).cause?.code)
          : undefined;
      if (pgCode === "23505") {
        throw new DuplicateMemberError(
          "A guest with this phone number is already in this trip",
        );
      }
      throw err;
    }
  }

  async deleteGuest(
    tripId: string,
    requesterUserId: string,
    memberId: string,
  ): Promise<void> {
    await this.requireOrganizer(requesterUserId, tripId);
    const guest = await this.requireGuestRow(tripId, memberId);

    // Member delete cascades to member_travel rows; the money is settled in
    // the same transaction through `member-removal.ts` — a guest who **paid**
    // is refused (`GuestHasPaymentsError`, including soft-deleted payments,
    // because the RESTRICT FK applies regardless of deletedAt), a guest who
    // merely owes a share has that share removed and the split re-shared.
    // Balances recompute on read (member:<id> keys). A pending invitation for
    // the guest's phone is cancelled in the same transaction — same row-delete
    // semantics as `revokeInvitation`, scoped to this trip so an identical
    // phone on another trip is never touched. Name-only guests (guestPhone
    // NULL) and claimed rows (unreachable here: requireGuestRow rejects
    // userId !== null) skip the invitation cleanup.
    await this.db.transaction(async (tx) => {
      await assertNoPaidExpenses(
        tx,
        guest.id,
        GuestHasPaymentsError,
        "Guest has payments — reassign or delete them first",
      );

      if (guest.guestPhone) {
        await tx
          .delete(invitations)
          .where(
            and(
              eq(invitations.tripId, tripId),
              eq(invitations.inviteePhone, guest.guestPhone),
            ),
          );
      }
      await cascadeMemberRemoval(tx, guest.id);
      await tx.delete(members).where(eq(members.id, guest.id));
    });
  }

  /**
   * Task 4.1: one transactional claim used by all three claim paths.
   * Must run inside the caller's transaction (SELECT ... FOR UPDATE).
   * Cap-neutral: the guest row already counted toward the 25 cap — no count.
   */
  async claimGuestMember(
    tx: ClaimExecutor,
    input: ClaimGuestMemberInput,
  ): Promise<ClaimGuestMemberResult> {
    const guestPhone = phoneNumberSchema.parse(input.guestPhone);

    const [guest] = await tx
      .select()
      .from(members)
      .where(
        and(
          eq(members.tripId, input.tripId),
          eq(members.guestPhone, guestPhone),
        ),
      )
      .for("update")
      .limit(1);

    if (!guest) {
      // No guest row left: either never existed or already claimed (first
      // claim cleared guest_phone). Distinguish via the (tripId, userId) row.
      const [existing] = await tx
        .select()
        .from(members)
        .where(
          and(
            eq(members.tripId, input.tripId),
            eq(members.userId, input.userId),
          ),
        )
        .limit(1);
      if (existing) {
        return { claimed: false, alreadyClaimed: true, member: existing };
      }
      return { claimed: false };
    }

    if (guest.userId !== null) {
      return { claimed: false, alreadyClaimed: true, member: guest };
    }

    // Backstop for the concurrent-claim race: two txns can both pass the
    // pre-check above; the loser hits the partial unique index
    // members_trip_user_unique (23505) on UPDATE. Catch it and return the
    // existing already-claimed semantics instead of an uncaught 500.
    let claimed;
    try {
      // Savepoint: a 23505 aborts the surrounding tx (25P02) unless the
      // failing statement is rolled back to a savepoint first.
      claimed = await tx.transaction(async (sp) => {
        const [row] = await sp
          .update(members)
          .set({
            userId: input.userId,
            claimedAt: new Date(),
            guestDisplayName: null,
            guestPhone: null,
            // D7: a claim is a person's first real answer to the RSVP, so a
            // guest nobody ever asked (`no_response`, the column default)
            // joins `Everyone going` when they claim the row. An answer the
            // organizer recorded explicitly — `maybe`, `not_going` — is kept:
            // the organizer knows this trip better than the default does.
            ...(guest.status === "no_response"
              ? { status: "going" as const }
              : {}),
          })
          .where(eq(members.id, guest.id))
          .returning();
        return row;
      });
    } catch (err) {
      // Drizzle wraps driver errors: the 23505 may sit on err.code or
      // err.cause.code depending on the wrap layer.
      const pgCode =
        err !== null && typeof err === "object"
          ? ((err as { code?: unknown }).code ??
            (err as { cause?: { code?: unknown } }).cause?.code)
          : undefined;
      if (pgCode === "23505") {
        const [existing] = await tx
          .select()
          .from(members)
          .where(
            and(
              eq(members.tripId, input.tripId),
              eq(members.userId, input.userId),
            ),
          )
          .limit(1);
        if (!existing) {
          // The winner's update is not yet visible to this tx snapshot and
          // the guest row update was rejected — surface as a clean conflict.
          throw new DuplicateMemberError(
            "Member already claimed for this user",
          );
        }
        return { claimed: false, alreadyClaimed: true, member: existing };
      }
      throw err;
    }

    await tx
      .update(invitations)
      .set({ status: "accepted", respondedAt: new Date() })
      .where(
        and(
          eq(invitations.tripId, input.tripId),
          eq(invitations.inviteePhone, guestPhone),
          eq(invitations.status, "pending"),
        ),
      );

    return { claimed: true, member: claimed! };
  }

  private async requireOrganizer(
    requesterUserId: string,
    tripId: string,
  ): Promise<void> {
    const isOrg = await this.permissionsService.isOrganizer(
      requesterUserId,
      tripId,
    );
    if (!isOrg) {
      throw new PermissionDeniedError(
        "Permission denied: only organizers can manage guests",
      );
    }
  }

  private async requireGuestRow(tripId: string, memberId: string) {
    const [row] = await this.db
      .select()
      .from(members)
      .where(and(eq(members.id, memberId), eq(members.tripId, tripId)))
      .limit(1);
    if (!row) {
      throw new MemberNotFoundError("Member not found");
    }
    if (row.userId !== null) {
      throw new MemberNotFoundError("Member is not a guest");
    }
    return row;
  }

  private async assertPhoneAvailable(
    tripId: string,
    guestPhone: string,
    excludeMemberId?: string,
    checkInvitation = true,
  ): Promise<void> {
    await this.assertPhoneAvailableTx(this.db, tripId, guestPhone, excludeMemberId, checkInvitation);
  }

  /**
   * Guard: the number belongs to somebody the organizer is in a block with,
   * either way round.
   *
   * A guest row is a pending invitation under another name:
   * `processPendingInvitations` claims it by phone on the owner's next
   * sign-in, and the trip is then in their list, their fan-out and their
   * message thread. So writing a blocked counterpart's number onto a guest
   * row is one of the pair inviting the other, which is the act the block
   * forbids.
   *
   * The refusal is the answer an unavailable phone already gets rather than
   * one of its own. The organizer is the caller and may be the side the block
   * was written against, so an answer that named a block would tell them what
   * the block was meant to keep from them; the message is the member-phone
   * one because it is the closest of the three to "this number belongs to
   * somebody you cannot add".
   */
  private async assertGuestPhoneNotBlockedTx(
    tx: Pick<AppDatabase, "select">,
    requesterUserId: string,
    guestPhone: string,
  ): Promise<void> {
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.phoneNumber, guestPhone))
      .limit(1);

    // A number no account carries cannot be in a block.
    if (!owner) return;

    const blocked = await blockedCounterpartIds(tx, requesterUserId);
    if (blocked.has(owner.id)) {
      throw new DuplicateMemberError(
        "A member with this phone number is already in this trip",
      );
    }
  }

  /**
   * Tx-scoped phone guards shared by createGuest (inside its transaction)
   * and assertPhoneAvailable. Executor is db or caller tx.
   */
  private async assertPhoneAvailableTx(
    tx: Pick<AppDatabase, "select">,
    tripId: string,
    guestPhone: string,
    excludeMemberId?: string,
    checkInvitation = true,
  ): Promise<void> {
    // Guard: guest phone matches an existing trip member's user phone -> 409
    const memberPhoneMatch = await tx
      .select({ id: members.id })
      .from(members)
      .innerJoin(users, eq(members.userId, users.id))
      .where(
        and(
          eq(members.tripId, tripId),
          eq(users.phoneNumber, guestPhone),
        ),
      )
      .limit(1);
    if (memberPhoneMatch.length > 0) {
      throw new DuplicateMemberError(
        "A member with this phone number is already in this trip",
      );
    }

    // Guard: duplicate guestPhone on the same trip -> 409 (excluding self)
    const guestPhoneMatch = await tx
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.tripId, tripId),
          eq(members.guestPhone, guestPhone),
          ...(excludeMemberId !== undefined
            ? [ne(members.id, excludeMemberId)]
            : []),
        ),
      )
      .limit(1);
    if (guestPhoneMatch.length > 0) {
      throw new DuplicateMemberError(
        "A guest with this phone number is already in this trip",
      );
    }

    // Guard: guestPhone matches a pending/failed invitation for the same
    // trip -> 409. Such a guest becomes a hidden member (excluded from
    // getTripMembers, visible only in Invited).
    if (checkInvitation) {
      const invitedPhoneMatch = await tx
        .select({ id: invitations.id })
        .from(invitations)
        .where(
          and(
            eq(invitations.tripId, tripId),
            eq(invitations.inviteePhone, guestPhone),
            inArray(invitations.status, ["pending", "failed"]),
          ),
        )
        .limit(1);
      if (invitedPhoneMatch.length > 0) {
        throw new DuplicateMemberError(
          "This phone number has a pending invitation for this trip",
        );
      }
    }
  }
}
