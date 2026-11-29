import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { members, mcpWriteProposals } from "@/db/schema/index.js";
import { createInvitationsSchema, createEventSchema, createAccommodationSchema, createMemberTravelSchema } from "@journiful/shared/schemas";
import type { CreateAccommodationInput, CreateEventInput, CreateInvitationsInput, CreateMemberTravelInput, UpdateMemberTravelInput } from "@journiful/shared/schemas";
import { z } from "zod";
import { McpToolError, type McpToolRegistry } from "./tool-registry.js";

const id = z.string().uuid();
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { ...read, readOnlyHint: false } as const;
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

async function createProposal(app: FastifyInstance, actorId: string, tripId: string, kind: string, payload: Record<string, unknown>) {
  const expiresAt = new Date(Date.now() + 20 * 60 * 1000);
  const [proposal] = await app.db.insert(mcpWriteProposals).values({ actorId, tripId, kind, payload, expiresAt }).returning({ id: mcpWriteProposals.id });
  if (!proposal) throw new McpToolError("PROPOSAL_FAILED", "Could not prepare this approval.");
  const origin = app.config.FRONTEND_URL.split(",")[0]?.trim() || "https://journiful.app";
  const url = new URL("/mcp/approval", origin);
  url.searchParams.set("id", proposal.id);
  return { id: proposal.id, url: url.toString(), expiresAt };
}

async function loadProposal(app: FastifyInstance, id: string, actorId: string) {
  const [proposal] = await app.db.select().from(mcpWriteProposals).where(and(eq(mcpWriteProposals.id, id), eq(mcpWriteProposals.actorId, actorId))).limit(1);
  if (!proposal || proposal.expiresAt <= new Date()) throw new McpToolError("APPROVAL_EXPIRED", "This approval is unavailable or expired.");
  if (proposal.status === "completed" && proposal.outcome) return { proposal, replay: proposal.outcome };
  if (proposal.status !== "approved") throw new McpToolError("APPROVAL_REQUIRED", "Approve this proposal in Journiful before applying it.");
  const [claimed] = await app.db.update(mcpWriteProposals).set({ status: "applying" }).where(and(
    eq(mcpWriteProposals.id, id), eq(mcpWriteProposals.actorId, actorId),
    eq(mcpWriteProposals.status, "approved"),
  )).returning();
  if (!claimed) {
    const [latest] = await app.db.select().from(mcpWriteProposals).where(eq(mcpWriteProposals.id, id)).limit(1);
    if (latest?.status === "completed" && latest.outcome) return { proposal: latest, replay: latest.outcome };
    throw new McpToolError("APPROVAL_IN_PROGRESS", "This approved change is already being applied.");
  }
  return { proposal: claimed, replay: null };
}

export function registerProposalTools(registry: McpToolRegistry): void {
  registry.register("preview_reservation_import", { title: "Preview reservation import", description: "Prepare a structured event, stay, or travel record from selected reservation fields. Email content, attachments, and provider credentials must stay in the source connector. Journiful requires browser approval before applying it.", inputSchema: proposalInput, annotations: write, scope: "journiful:write" }, async (input, { app, userId }) => {
    const trip = await app.tripService.getTripById(input.tripId, userId);
    if (!trip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    if (input.kind !== "travel" && !trip.isOrganizer) throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can import events and stays.");
    if (input.kind === "travel" && input.travel?.memberId && !trip.isOrganizer) throw new McpToolError("PERMISSION_DENIED", "Members can import travel only for themselves.");
    const { kind, tripId, event, stay, travel } = input;
    let data: Record<string, unknown> = kind === "event" ? { event } : kind === "stay" ? { stay } : { travel };
    let details: Record<string, unknown> = data;
    let summary = `Add this ${kind} reservation to ${trip.name}?`;
    if (kind === "travel" && travel) {
      const ownMember = travel.memberId ? undefined : (await app.db.select({ id: members.id }).from(members).where(and(eq(members.tripId, tripId), eq(members.userId, userId))).limit(1))[0];
      const targetMemberId = travel.memberId ?? ownMember?.id;
      if (!targetMemberId) throw new McpToolError("TRIP_NOT_FOUND", "Trip member not found.");
      const current = (await app.memberTravelService.getMemberTravelByTrip(tripId)).find((leg) => leg.memberId === targetMemberId && leg.travelType === travel.travelType);
      if (current) {
        data = { travel, existingTravelId: current.id, expectedUpdatedAt: current.updatedAt.toISOString() };
        details = { current: { travelType: current.travelType, departureLocation: current.departureLocation, departureTime: current.departureTime, arrivalLocation: current.arrivalLocation, arrivalTime: current.arrivalTime, transportMode: current.transportMode, flightNumber: current.flightNumber, details: current.details }, proposed: travel };
        summary = `Update the existing ${travel.travelType} travel on ${trip.name}?`;
      }
    }
    const proposal = await createProposal(app, userId, tripId, `import_${kind}`, {
      summary,
      details,
      data,
    });
    return { summary: `Review and approve this reservation in Journiful: ${proposal.url}`, data: { proposal } };
  });

  registry.register("preview_trip_invitation", { title: "Preview trip invitation", description: "Preview a trip invitation for entered E.164 numbers or selected Journiful mutual IDs. Contact search and address books remain in their connected source.", inputSchema: z.strictObject({ tripId: id, ...createInvitationsSchema.shape }), annotations: write, scope: "journiful:write" }, async ({ tripId, ...recipients }, { app, userId }) => {
    if (!await app.permissionsService.canInviteMembers(userId, tripId)) throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can invite members.");
    const trip = await app.tripService.getTripById(tripId, userId);
    if (!trip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const phones = recipients.phoneNumbers ?? [];
    const details = { phoneNumbers: phones.map((phone) => `•••${phone.slice(-4)}`), mutualIds: recipients.userIds ?? [] };
    const proposal = await createProposal(app, userId, tripId, "invite", { summary: `Invite selected people to ${trip.name}?`, details, data: recipients });
    return { summary: `Review recipients and approve the invitation in Journiful: ${proposal.url}`, data: { proposal } };
  });

  registry.register("propose_trip_cancellation", { title: "Propose trip cancellation", description: "Request browser approval before canceling an organized trip.", inputSchema: z.strictObject({ tripId: id }), annotations: write, scope: "journiful:write" }, async ({ tripId }, { app, userId }) => {
    const trip = await app.tripService.getTripById(tripId, userId);
    if (!trip || !trip.isOrganizer) throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can cancel a trip.");
    const proposal = await createProposal(app, userId, tripId, "cancel_trip", { summary: `Cancel ${trip.name}? Members will be notified.`, details: { tripName: trip.name }, data: { tripId } });
    return { summary: `Review and approve the cancellation in Journiful: ${proposal.url}`, data: { proposal } };
  });

  registry.register("apply_mcp_approval", { title: "Apply an approved Journiful change", description: "Apply a pending approved reservation import, trip invitation, or trip cancellation. Safe to retry after a successful result.", inputSchema: z.strictObject({ proposalId: id }), annotations: { ...write, idempotentHint: true }, scope: "journiful:write" }, async ({ proposalId }, { app, userId }) => {
    const { proposal, replay } = await loadProposal(app, proposalId, userId);
    if (replay) return { summary: "This approved change was already applied.", data: replay };
    try {
      const trip = await app.tripService.getTripById(proposal.tripId, userId);
      if (!trip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
      if (["import_event", "import_stay", "invite"].includes(proposal.kind) && !trip.isOrganizer) throw new McpToolError("PERMISSION_DENIED", "Only trip organizers can apply this approved change.");
      const data = proposal.payload.data as Record<string, unknown>;
      let outcome: Record<string, unknown>;
      switch (proposal.kind) {
      case "cancel_trip":
        await app.tripService.cancelTrip(proposal.tripId, userId);
        outcome = { tripId: proposal.tripId, cancelled: true };
        break;
      case "import_event": {
        const event = await app.eventService.createEvent(userId, proposal.tripId, data.event as CreateEventInput);
        outcome = { event };
        break;
      }
      case "import_stay": {
        const stay = await app.accommodationService.createAccommodation(userId, proposal.tripId, data.stay as CreateAccommodationInput);
        outcome = { stay };
        break;
      }
      case "import_travel": {
        if (typeof data.existingTravelId === "string" && typeof data.expectedUpdatedAt === "string") {
          const proposed = data.travel as CreateMemberTravelInput;
          const { memberId: _memberId, travelType: _travelType, ...changes } = proposed;
          const updated = await app.memberTravelService.updateMemberTravel(
            userId,
            data.existingTravelId,
            changes as UpdateMemberTravelInput,
            new Date(data.expectedUpdatedAt),
          );
          outcome = { travel: updated };
        } else {
          const travel = await app.memberTravelService.createMemberTravel(userId, proposal.tripId, data.travel as CreateMemberTravelInput);
          if (!travel.created) throw new McpToolError("TRAVEL_ALREADY_EXISTS", "A travel leg already exists. Prepare a fresh proposal after reviewing it.");
          outcome = { travel: travel.memberTravel };
        }
        break;
      }
      case "invite": {
        const recipients = data as unknown as CreateInvitationsInput;
        const result = await app.invitationService.createInvitations(userId, proposal.tripId, recipients.phoneNumbers, recipients.userIds);
        outcome = { invitations: result.invitations.map(({ id: invitationId }) => ({ id: invitationId })), addedMembers: result.addedMembers, skippedCount: result.skipped.length };
        break;
      }
      default: throw new McpToolError("INVALID_PROPOSAL", "This approval type cannot be applied.");
      }
      const [completed] = await app.db.update(mcpWriteProposals).set({ status: "completed", outcome, decidedAt: proposal.decidedAt ?? new Date() }).where(and(eq(mcpWriteProposals.id, proposalId), eq(mcpWriteProposals.actorId, userId), eq(mcpWriteProposals.status, "applying"), isNull(mcpWriteProposals.outcome))).returning({ id: mcpWriteProposals.id });
      if (!completed) {
        const [latest] = await app.db.select().from(mcpWriteProposals).where(and(eq(mcpWriteProposals.id, proposalId), eq(mcpWriteProposals.actorId, userId))).limit(1);
        if (latest?.status === "completed" && latest.outcome) return { summary: "This approved change was already applied.", data: latest.outcome };
        throw new McpToolError("APPROVAL_IN_PROGRESS", "This approved change could not be finalized. Retry after it is available again.");
      }
      return { summary: "Applied the approved change.", data: outcome };
    } catch (error) {
      // Do not strand a proposal in `applying` when an ordinary service or
      // authorization error rejects the operation. A successful write whose
      // completion record failed is handled above by checking the persisted
      // outcome before releasing this claim.
      await app.db.update(mcpWriteProposals).set({ status: "approved" }).where(and(
        eq(mcpWriteProposals.id, proposalId),
        eq(mcpWriteProposals.actorId, userId),
        eq(mcpWriteProposals.status, "applying"),
        isNull(mcpWriteProposals.outcome),
      ));
      throw error;
    }
  });

  registry.register("suggest_trip_mutuals", { title: "Suggest trip mutuals", description: "Find Journiful mutuals an organizer can invite to a trip. No address book is accessed.", inputSchema: z.strictObject({ tripId: id, limit: z.number().int().min(1).max(25).default(20) }), annotations: read, scope: "journiful:read" }, async ({ tripId, limit }, { app, userId }) => {
    const result = await app.mutualsService.getMutualSuggestions({ userId, tripId, limit });
    return { summary: `${result.mutuals.length} mutual suggestion(s).`, data: { mutuals: result.mutuals.map(({ id: userId, displayName, profilePhotoUrl, sharedTrips }) => ({ userId, displayName, profilePhotoUrl, sharedTrips })), nextCursor: result.nextCursor } };
  });
}
