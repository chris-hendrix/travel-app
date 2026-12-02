import { and, eq, gt, isNull, or } from "drizzle-orm";
import { memberTravel, members, mcpOAuthRecords, mcpWriteProposals, trips, users } from "@/db/schema/index.js";
import { createInvitationsSchema, createEventSchema, createAccommodationSchema, createMemberTravelSchema } from "@journiful/shared/schemas";
import type { CreateAccommodationInput, CreateEventInput, CreateInvitationsInput, CreateMemberTravelInput, UpdateMemberTravelInput } from "@journiful/shared/schemas";
import type { EventService } from "@/services/event.service.js";
import type { AccommodationService } from "@/services/accommodation.service.js";
import type { MemberTravelService } from "@/services/member-travel.service.js";
import type { InvitationService } from "@/services/invitation.service.js";
import type { AppDatabase, AppTransaction } from "@/types/index.js";
import { z } from "zod";
import { McpToolError, type McpToolRegistry } from "./tool-registry.js";
import { mcpApprovalReplayCutoff, minimalMcpOutcome } from "./approval-retention.js";
import { MemberTravelConflictError } from "@/errors.js";
import { lockMcpAccount } from "@/mcp/revoke-account.js";
import { reviewerGrantIsActive } from "@/mcp/reviewer-grants.js";
import type { FastifyInstance } from "fastify";

const id = z.string().uuid();
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { ...read, readOnlyHint: false, idempotentHint: false } as const;
const proposalInput = z.strictObject({
  kind: z.enum(["event", "stay", "travel"]),
  tripId: id,
  event: createEventSchema.optional(),
  stay: createAccommodationSchema.optional(),
  travel: createMemberTravelSchema.optional(),
}).superRefine((input, context) => {
  const payload = input[input.kind];
  if (!payload) context.addIssue({ code: "custom", path: [input.kind], message: `Provide ${input.kind} details.` });
  for (const other of ["event", "stay", "travel"] as const) {
    if (other !== input.kind && input[other] !== undefined) context.addIssue({ code: "custom", path: [other], message: "Only provide fields for the selected reservation type." });
  }
});

type McpProposalApp = Pick<FastifyInstance, "db"> & {
  controlDb?: AppDatabase;
  config: Pick<FastifyInstance["config"], "FRONTEND_URL">;
  isReviewer?: boolean;
  reviewerRevision?: string | null;
  reviewerClientId?: string | null;
  mcpOAuth?: Pick<NonNullable<FastifyInstance["mcpOAuth"]>, "issuer">;
};

export async function createMcpProposal(
  app: McpProposalApp,
  actorId: string,
  grantId: string,
  tripId: string,
  kind: string,
  payload: Record<string, unknown>,
) {
  const expiresAt = new Date(Date.now() + 20 * 60 * 1000);
  const issuer = app.mcpOAuth?.issuer;
  if (!issuer) throw new McpToolError("MCP_CONNECTION_REVOKED", "Reconnect Journiful to continue.");
  // Direct callers that use the live Fastify app predate the explicit control
  // DB runtime. In that case, grant checks and proposal writes share app.db.
  const controlDb = app.controlDb ?? app.db;
  const verifyGrant = async (tx: AppTransaction): Promise<{ grantId: string; revision: string } | null> => {
    if (!await lockMcpAccount(tx, actorId)) {
      throw new McpToolError("MCP_CONNECTION_REVOKED", "Reconnect Journiful to continue.");
    }
    const [account] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, actorId), eq(users.status, "active"), isNull(users.deletedAt)))
      .limit(1);
    if (app.isReviewer) {
      if (
        controlDb === app.db ||
        !app.reviewerRevision ||
        !app.reviewerClientId ||
        !issuer ||
        !await reviewerGrantIsActive(tx, {
          issuer,
          actorId,
          grantId,
          revision: app.reviewerRevision,
          clientId: app.reviewerClientId,
          requiredScope: "journiful:write",
        })
      ) {
        throw new McpToolError("MCP_CONNECTION_REVOKED", "Reconnect Journiful to continue.");
      }
      return { grantId, revision: app.reviewerRevision };
    }
    const [grant] = await tx
      .select({ key: mcpOAuthRecords.key })
      .from(mcpOAuthRecords)
      .where(and(
        eq(mcpOAuthRecords.issuer, issuer),
        eq(mcpOAuthRecords.model, "Grant"),
        eq(mcpOAuthRecords.key, grantId),
        eq(mcpOAuthRecords.userId, actorId),
        or(isNull(mcpOAuthRecords.expiresAt), gt(mcpOAuthRecords.expiresAt, new Date())),
      ))
      .limit(1);
    if (!account || !grant) {
      throw new McpToolError("MCP_CONNECTION_REVOKED", "Reconnect Journiful to continue.");
    }
    return null;
  };

  let proposal: { id: string } | undefined;
  if (controlDb !== app.db) {
    // A successful fresh check authorizes this request to finish its demo-only
    // write. The transactions never span the control and demo databases.
    const reviewerBinding = await controlDb.transaction(verifyGrant);
    [proposal] = await app.db.insert(mcpWriteProposals)
      .values({
        actorId,
        tripId,
        kind,
        payload,
        oauthGrantId: reviewerBinding?.grantId ?? null,
        reviewerRevision: reviewerBinding?.revision ?? null,
        expiresAt,
      })
      .returning({ id: mcpWriteProposals.id });
  } else {
    [proposal] = await app.db.transaction(async (tx) => {
      await verifyGrant(tx);
      return tx.insert(mcpWriteProposals).values({ actorId, tripId, kind, payload, expiresAt }).returning({ id: mcpWriteProposals.id });
    });
  }
  if (!proposal) throw new McpToolError("PROPOSAL_FAILED", "Could not prepare this approval.");
  const origin = app.config.FRONTEND_URL.split(",")[0]?.trim() || "https://journiful.app";
  const url = new URL(app.isReviewer ? "/mcp/demo-approval" : "/mcp/approval", origin);
  url.searchParams.set("id", proposal.id);
  return { id: proposal.id, url: url.toString(), expiresAt };
}

export function registerProposalTools(registry: McpToolRegistry): void {
  registry.register("preview_reservation_import", { title: "Preview reservation import", description: "Prepare a structured event, stay, or travel record from selected reservation fields. Email content, attachments, and provider credentials must stay in the source connector. Journiful requires browser approval before applying it.", inputSchema: proposalInput, annotations: write, scope: "journiful:write" }, async (input, { app, userId, grantId }) => {
    const trip = await app.tripService.getTripById(input.tripId, userId);
    if (!trip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    if (input.kind !== "travel" && !trip.isOrganizer) throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can import events and stays.");
    const { kind, tripId, event, stay, travel } = input;
    let data: Record<string, unknown> = kind === "event" ? { event } : kind === "stay" ? { stay } : { travel };
    let details: Record<string, unknown> = { ...data, timeZone: trip.preferredTimezone };
    let summary = `Add this ${kind} reservation to ${trip.name}?`;
    if (kind === "travel" && travel) {
      const ownMember = (await app.db.select({ id: members.id }).from(members).where(and(eq(members.tripId, tripId), eq(members.userId, userId))).limit(1))[0];
      const targetMemberId = travel.memberId ?? ownMember?.id;
      if (!targetMemberId) throw new McpToolError("TRIP_NOT_FOUND", "Trip member not found.");
      if (!trip.isOrganizer && ownMember?.id !== targetMemberId) throw new McpToolError("PERMISSION_DENIED", "Members can import travel only for themselves.");
      const [targetMember] = await app.db.select({ guestDisplayName: members.guestDisplayName, displayName: users.displayName }).from(members).leftJoin(users, eq(users.id, members.userId)).where(and(eq(members.id, targetMemberId), eq(members.tripId, tripId))).limit(1);
      if (!targetMember) throw new McpToolError("TRIP_NOT_FOUND", "Trip member not found.");
      const travelerName = targetMember.displayName ?? targetMember.guestDisplayName ?? "Trip member";
      const proposedTravel = { ...travel, memberId: targetMemberId };
      data = { travel: proposedTravel };
      details = { travelerName, ...data, timeZone: trip.preferredTimezone };
      const current = (await app.memberTravelService.getMemberTravelByTrip(tripId)).find((leg) => leg.memberId === targetMemberId && leg.travelType === travel.travelType);
      if (current) {
        data = { travel: proposedTravel, existingTravelId: current.id, expectedUpdatedAt: current.updatedAt.toISOString() };
        details = { travelerName, current: { travelType: current.travelType, departureLocation: current.departureLocation, departureTime: current.departureTime, arrivalLocation: current.arrivalLocation, arrivalTime: current.arrivalTime, transportMode: current.transportMode, flightNumber: current.flightNumber, details: current.details }, proposed: proposedTravel, timeZone: trip.preferredTimezone };
        summary = `Update the existing ${travel.travelType} travel on ${trip.name}?`;
      }
    }
    const proposal = await createMcpProposal(app, userId, grantId, tripId, `import_${kind}`, {
      summary,
      details,
      data,
    });
    return { summary: `Review and approve this reservation in Journiful: ${proposal.url}`, data: { proposal } };
  });

  registry.register("preview_trip_invitation", { title: "Preview trip invitation", description: "Preview a trip invitation for entered E.164 numbers or selected Journiful mutual IDs. Contact search and address books remain in their connected source.", inputSchema: z.strictObject({ tripId: id, ...createInvitationsSchema.shape }), annotations: write, scope: "journiful:write" }, async ({ tripId, ...recipients }, { app, userId, grantId }) => {
    if (!await app.permissionsService.canInviteMembers(userId, tripId)) throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can invite members.");
    const trip = await app.tripService.getTripById(tripId, userId);
    if (!trip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const phones = recipients.phoneNumbers ?? [];
    if (app.isReviewer && phones.length > 0) {
      throw new McpToolError("REVIEWER_INVITES_REQUIRE_MUTUALS", "The reviewer account can invite selected synthetic mutuals only.");
    }
    const eligibleMutuals = recipients.userIds?.length
      ? await app.mutualsService.getEligibleInvitees({ userId, tripId, userIds: recipients.userIds })
      : [];
    if (eligibleMutuals.length !== (recipients.userIds?.length ?? 0)) {
      throw new McpToolError("RECIPIENTS_UNAVAILABLE", "One or more selected recipients are unavailable.");
    }
    const details = { phoneNumbers: phones.map((phone) => `•••${phone.slice(-4)}`), recipients: eligibleMutuals.map(({ displayName }) => ({ displayName })) };
    const proposal = await createMcpProposal(app, userId, grantId, tripId, "invite", {
      summary: `Invite selected people to ${trip.name}?`,
      details,
      data: { ...recipients, userIds: eligibleMutuals.map(({ id }) => id) },
    });
    return { summary: `Review recipients and approve the invitation in Journiful: ${proposal.url}`, data: { proposal } };
  });

  registry.register("propose_trip_cancellation", { title: "Propose trip cancellation", description: "Request browser approval before canceling an organized trip.", inputSchema: z.strictObject({ tripId: id }), annotations: write, scope: "journiful:write" }, async ({ tripId }, { app, userId, grantId }) => {
    const trip = await app.tripService.getTripById(tripId, userId);
    if (!trip || !trip.isOrganizer) throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can cancel a trip.");
    const proposal = await createMcpProposal(app, userId, grantId, tripId, "cancel_trip", { summary: `Cancel ${trip.name}? Members will be notified.`, details: { tripName: trip.name }, data: { tripId } });
    return { summary: `Review and approve the cancellation in Journiful: ${proposal.url}`, data: { proposal } };
  });

  registry.register("apply_mcp_approval", { title: "Apply an approved Journiful change", description: "Apply a pending approved reservation import, trip invitation, or trip cancellation. Safe to retry after a successful result.", inputSchema: z.strictObject({ proposalId: id }), annotations: { ...write, idempotentHint: true }, scope: "journiful:write" }, async ({ proposalId }, { app, userId, grantId }) => {
    if (app.isReviewer) {
      const [candidate] = await app.db.select({
        oauthGrantId: mcpWriteProposals.oauthGrantId,
        reviewerRevision: mcpWriteProposals.reviewerRevision,
      })
        .from(mcpWriteProposals)
        .where(and(
          eq(mcpWriteProposals.id, proposalId),
          eq(mcpWriteProposals.actorId, userId),
        ))
        .limit(1);
      if (
        candidate?.oauthGrantId !== grantId ||
        candidate.reviewerRevision !== app.reviewerRevision ||
        !app.reviewerRevision ||
        !app.reviewerClientId ||
        !app.mcpOAuth?.issuer ||
        !await reviewerGrantIsActive(app.controlDb, {
          issuer: app.mcpOAuth.issuer,
          actorId: userId,
          grantId,
          revision: app.reviewerRevision,
          clientId: app.reviewerClientId,
          requiredScope: "journiful:write",
        })
      ) {
        throw new McpToolError("MCP_CONNECTION_REVOKED", "Reconnect Journiful to continue.");
      }
    }
    let cancellationWork: Awaited<ReturnType<typeof app.tripService.cancelTripInTransaction>> = null;
    const result = await app.db.transaction(async (tx) => {
      let invitationWork: { tripId: string; phoneNumbers: string[]; result: Awaited<ReturnType<InvitationService["createInvitations"]>> } | null = null;
      const [proposal] = await tx.select().from(mcpWriteProposals).where(and(
        eq(mcpWriteProposals.id, proposalId),
        eq(mcpWriteProposals.actorId, userId),
      )).for("update").limit(1);
      if (!proposal) throw new McpToolError("APPROVAL_EXPIRED", "This approval is unavailable or expired.");
      if (proposal.status === "completed") {
        if (!proposal.outcome || !proposal.decidedAt || proposal.decidedAt <= mcpApprovalReplayCutoff()) {
          throw new McpToolError("APPROVAL_EXPIRED", "This approval is unavailable or expired.");
        }
        const safe = minimalMcpOutcome(proposal.kind, proposal.outcome);
        return { replay: safe, outcome: safe, invitationWork: null };
      }
      if (proposal.expiresAt <= new Date()) throw new McpToolError("APPROVAL_EXPIRED", "This approval is unavailable or expired.");
      if (proposal.status !== "approved") throw new McpToolError("APPROVAL_REQUIRED", "Approve this proposal in Journiful before applying it.");

      // Keep a stable lock order with membership changes: trip first, then
      // the actor's membership. If either lock waits, the permission checks
      // below observe the committed state after the competing write.
      const [trip] = await tx.select({ id: trips.id, name: trips.name, createdBy: trips.createdBy, cancelled: trips.cancelled, allowMembersToAddEvents: trips.allowMembersToAddEvents })
        .from(trips).where(eq(trips.id, proposal.tripId)).for("update").limit(1);
      if (!trip || trip.cancelled) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
      const [actorMember] = await tx.select({ id: members.id, isOrganizer: members.isOrganizer, status: members.status })
        .from(members).where(and(eq(members.tripId, proposal.tripId), eq(members.userId, userId))).for("update").limit(1);
      const isOrganizer = trip.createdBy === userId || actorMember?.isOrganizer === true;
      if (["cancel_trip", "import_stay", "invite"].includes(proposal.kind) && !isOrganizer) {
        throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can apply this approved change.");
      }
      if (proposal.kind === "import_event" && !isOrganizer && (actorMember?.status !== "going" || !trip.allowMembersToAddEvents)) {
        throw new McpToolError("PERMISSION_DENIED", "Only organizers and members allowed by trip settings can add events.");
      }
      if (proposal.kind === "import_travel" && !actorMember) {
        throw new McpToolError("PERMISSION_DENIED", "Only trip members can add travel.");
      }
      const data = proposal.payload.data as Record<string, unknown>;
      let outcome: Record<string, unknown>;
      switch (proposal.kind) {
      case "cancel_trip":
        cancellationWork = await app.tripService.cancelTripInTransaction(proposal.tripId, userId, tx);
        outcome = { tripId: proposal.tripId, cancelled: true };
        break;
      case "import_event": {
        const event = await (app.eventService as EventService).createEvent(userId, proposal.tripId, data.event as CreateEventInput, tx);
        outcome = { event: { id: event.id } };
        break;
      }
      case "import_stay": {
        const stay = await (app.accommodationService as AccommodationService).createAccommodation(userId, proposal.tripId, data.stay as CreateAccommodationInput, tx);
        outcome = { stay: { id: stay.id } };
        break;
      }
      case "import_travel": {
        if (typeof data.existingTravelId === "string" && typeof data.expectedUpdatedAt === "string") {
          const proposed = data.travel as CreateMemberTravelInput;
          const [existing] = await tx.select({ memberId: memberTravel.memberId }).from(memberTravel).where(and(
            eq(memberTravel.id, data.existingTravelId),
            eq(memberTravel.tripId, proposal.tripId),
          )).for("update").limit(1);
          if (!existing || existing.memberId !== proposed.memberId) throw new McpToolError("TRIP_NOT_FOUND", "Trip member not found.");
          const { memberId: _memberId, travelType: _travelType, ...changes } = proposed;
          const updated = await (app.memberTravelService as MemberTravelService).updateMemberTravel(
            userId,
            data.existingTravelId,
            changes as UpdateMemberTravelInput,
            new Date(data.expectedUpdatedAt),
            tx,
          );
          outcome = { travel: { id: updated.id } };
        } else {
          let travel: Awaited<ReturnType<MemberTravelService["createMemberTravel"]>>;
          try {
            travel = await (app.memberTravelService as MemberTravelService).createMemberTravel(userId, proposal.tripId, data.travel as CreateMemberTravelInput, tx, true);
          } catch (error) {
            if (error instanceof MemberTravelConflictError) throw new McpToolError("TRAVEL_ALREADY_EXISTS", "A travel leg already exists. Prepare a fresh proposal after reviewing it.");
            throw error;
          }
          outcome = { travel: { id: travel.memberTravel.id } };
        }
        break;
      }
      case "invite": {
        const recipients = data as unknown as CreateInvitationsInput;
        const inviteResult = await (app.invitationService as InvitationService).createInvitations(userId, proposal.tripId, recipients.phoneNumbers, recipients.userIds, tx);
        invitationWork = { tripId: proposal.tripId, phoneNumbers: recipients.phoneNumbers, result: inviteResult };
        outcome = { invitations: inviteResult.invitations.map(({ id: invitationId }) => ({ id: invitationId })), addedMemberCount: inviteResult.addedMembers.length, skippedCount: inviteResult.skipped.length };
        break;
      }
      default: throw new McpToolError("INVALID_PROPOSAL", "This approval type cannot be applied.");
      }
      outcome = minimalMcpOutcome(proposal.kind, outcome);
      await tx.update(mcpWriteProposals).set({ status: "completed", payload: {}, outcome, decidedAt: new Date() }).where(eq(mcpWriteProposals.id, proposalId));
      return { replay: null, outcome, invitationWork };
    });
    if (cancellationWork) await app.tripService.completeTripCancellation(cancellationWork);
    if (result.invitationWork) await (app.invitationService as InvitationService).completeMcpInvitations(userId, result.invitationWork.tripId, result.invitationWork.phoneNumbers, result.invitationWork.result);
    if (result.replay) return { summary: "This approved change was already applied.", data: result.replay };
    return { summary: "Applied the approved change.", data: result.outcome };
  });

  registry.register("suggest_trip_mutuals", { title: "Suggest trip mutuals", description: "Find Journiful mutuals an organizer can invite to a trip. No address book is accessed.", inputSchema: z.strictObject({ tripId: id, limit: z.number().int().min(1).max(25).default(20) }), annotations: read, scope: "journiful:read" }, async ({ tripId, limit }, { app, userId }) => {
    const trip = await app.tripService.getTripById(tripId, userId);
    if (!trip || !trip.isOrganizer) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const result = await app.mutualsService.getMutualSuggestions({ userId, tripId, limit });
    return { summary: `${result.mutuals.length} mutual suggestion(s).`, data: { mutuals: result.mutuals.map(({ id: userId, displayName, profilePhotoUrl, sharedTrips }) => ({ userId, displayName, profilePhotoUrl, sharedTrips })), nextCursor: result.nextCursor } };
  });
}
