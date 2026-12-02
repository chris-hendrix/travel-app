import { and, eq, gt, isNull } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { mcpOAuthBrowserStates, mcpWriteProposals, users } from "@/db/schema/index.js";
import { consumeMcpReviewerAuthBudget, createReviewerSession, reviewerSessionCookie, verifyReviewerPassword, verifyReviewerSession } from "@/mcp/reviewer-auth.js";
import { REVIEWER_FIXTURE_IDS } from "@/mcp/reviewer-fixtures.js";
import { reviewerGrantIsActive } from "@/mcp/reviewer-grants.js";

const idSchema = z.string().uuid();
const signInSchema = z.object({
  password: z.string().min(1).max(256),
  state: z.string().min(32).max(80).optional(),
  csrf: z.string().min(32).max(80).optional(),
});
const returnStateSchema = z.object({ returnTo: z.string().max(300) });

function allowedOrigins(app: FastifyInstance): Set<string> {
  return new Set(app.config.FRONTEND_URL.split(",").map((value) => {
    try { return new URL(value.trim()).origin; } catch { return ""; }
  }).filter(Boolean));
}

function exactOrigin(app: FastifyInstance, request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  return typeof origin === "string" && allowedOrigins(app).has(origin);
}

function safeReturnTo(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, "https://journiful.app");
    if (url.origin !== "https://journiful.app" || url.hash) return null;
    if (url.pathname === "/mcp/demo-trip" && url.searchParams.size === 0) {
      return "/mcp/demo-trip";
    }
    if (!["/mcp/demo-trip", "/mcp/demo-approval"].includes(url.pathname) ||
      [...url.searchParams.keys()].some((key) => key !== "id") ||
      url.searchParams.size !== 1 ||
      !idSchema.safeParse(url.searchParams.get("id")).success) return null;
    return `${url.pathname}?id=${encodeURIComponent(url.searchParams.get("id")!)}`;
  } catch {
    return null;
  }
}

function unavailable(reply: FastifyReply) {
  return reply.code(503).send({ success: false, error: { code: "REVIEWER_UNAVAILABLE", message: "The demo is temporarily unavailable." } });
}

function unauthorized(reply: FastifyReply) {
  return reply.code(401).send({ success: false, error: { code: "REVIEWER_SIGN_IN_REQUIRED", message: "Sign in to the Journiful demo to continue." } });
}

function csrfRejected(reply: FastifyReply) {
  return reply.code(403).send({ success: false, error: { code: "CSRF_REJECTED", message: "Open this page in Journiful to continue." } });
}

async function currentReviewer(app: FastifyInstance, request: FastifyRequest): Promise<boolean> {
  const config = app.mcpReviewerConfig;
  if (!config.enabled || !config.revision || !app.mcpReviewerRuntime?.available) return false;
  const [account] = await app.db.select({ id: users.id })
    .from(users)
    .where(and(
      eq(users.id, REVIEWER_FIXTURE_IDS.reviewer),
      eq(users.status, "active"),
      isNull(users.deletedAt),
      eq(users.phoneNumber, "demo:reviewer-account"),
    ))
    .limit(1);
  return !!account &&
    verifyReviewerSession(
      request.cookies[reviewerSessionCookie.name],
      REVIEWER_FIXTURE_IDS.reviewer,
      config.revision,
      app.config.JWT_SECRET,
    );
}

async function activeProposalGrant(app: FastifyInstance, proposal: {
  actorId: string;
  oauthGrantId: string | null;
  reviewerRevision: string | null;
}): Promise<boolean> {
  const config = app.mcpReviewerConfig;
  return !!(proposal.oauthGrantId && proposal.reviewerRevision && config.enabled &&
    config.revision === proposal.reviewerRevision && config.oauthClientId && app.mcpOAuth?.issuer &&
    await reviewerGrantIsActive(app.db, {
      issuer: app.mcpOAuth.issuer,
      actorId: proposal.actorId,
      grantId: proposal.oauthGrantId,
      revision: proposal.reviewerRevision,
      clientId: config.oauthClientId,
      requiredScope: "journiful:write",
    }));
}

export async function registerMcpReviewerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (routes) => {
    routes.post("/session/start", async (request, reply) => {
      if (!exactOrigin(app, request)) return csrfRejected(reply);
      if (!app.mcpReviewerConfig.enabled || !app.mcpReviewerConfig.revision || !app.mcpReviewerRuntime?.available) return unavailable(reply);
      const parsed = returnStateSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ success: false, error: { code: "INVALID_RETURN_PATH", message: "This demo link cannot be opened." } });
      const returnPath = safeReturnTo(parsed.data.returnTo);
      if (!returnPath) return reply.code(400).send({ success: false, error: { code: "INVALID_RETURN_PATH", message: "This demo link cannot be opened." } });
      const uid = randomBytes(24).toString("base64url");
      const csrf = randomBytes(24).toString("base64url");
      const [identity] = await app.db.select({ id: users.id })
        .from(users)
        .where(and(
          eq(users.id, REVIEWER_FIXTURE_IDS.reviewer),
          eq(users.status, "active"),
          isNull(users.deletedAt),
          eq(users.phoneNumber, "demo:reviewer-account"),
        ))
        .limit(1);
      if (!identity) return unavailable(reply);
      await app.db.insert(mcpOAuthBrowserStates).values({
        uid,
        csrf,
        phoneNumber: "reviewer:return",
        userId: identity.id,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        reviewerRevision: app.mcpReviewerConfig.revision,
        returnPath,
      });
      return { success: true, state: uid, csrf };
    });

    routes.post("/session", async (request, reply) => {
      if (!exactOrigin(app, request)) return csrfRejected(reply);
      if (!app.mcpReviewerConfig.enabled || !app.mcpReviewerRuntime?.available) return unavailable(reply);
      const parsed = signInSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ success: false, error: { code: "INVALID_REQUEST", message: "Enter the demo password." } });
      if (!!parsed.data.state !== !!parsed.data.csrf) return reply.code(400).send({ success: false, error: { code: "INVALID_RETURN_STATE", message: "This demo link has expired. Open it again to continue." } });

      const budget = await consumeMcpReviewerAuthBudget(app.db, request.ip);
      if (!budget.allowed) {
        return reply.header("Retry-After", String(budget.retryAfter)).code(429)
          .send({ success: false, error: { code: "REVIEWER_RATE_LIMITED", message: "Too many demo sign-in attempts. Try again later." } });
      }
      const passwordCheck = await verifyReviewerPassword(parsed.data.password, app.mcpReviewerConfig.passwordHash ?? "");
      if (passwordCheck === "busy") {
        return reply.code(503).send({ success: false, error: { code: "REVIEWER_BUSY", message: "Demo sign-in is busy. Try again in a moment." } });
      }
      if (passwordCheck !== "valid") return reply.code(401).send({ success: false, error: { code: "INVALID_REVIEWER_PASSWORD", message: "The demo password is incorrect." } });

      const revision = app.mcpReviewerConfig.revision;
      if (!revision) return unavailable(reply);
      let returnTo = "/trips";
      if (parsed.data.state && parsed.data.csrf) {
        const [state] = await app.db.select({
          returnPath: mcpOAuthBrowserStates.returnPath,
        }).from(mcpOAuthBrowserStates).where(and(
          eq(mcpOAuthBrowserStates.uid, parsed.data.state),
          eq(mcpOAuthBrowserStates.csrf, parsed.data.csrf),
          eq(mcpOAuthBrowserStates.userId, REVIEWER_FIXTURE_IDS.reviewer),
          eq(mcpOAuthBrowserStates.reviewerRevision, revision),
          gt(mcpOAuthBrowserStates.expiresAt, new Date()),
        )).limit(1);
        if (!state?.returnPath) return reply.code(400).send({ success: false, error: { code: "INVALID_RETURN_STATE", message: "This demo link has expired. Open it again to continue." } });
        const [consumed] = await app.db.delete(mcpOAuthBrowserStates).where(and(
          eq(mcpOAuthBrowserStates.uid, parsed.data.state),
          eq(mcpOAuthBrowserStates.csrf, parsed.data.csrf),
          eq(mcpOAuthBrowserStates.userId, REVIEWER_FIXTURE_IDS.reviewer),
          eq(mcpOAuthBrowserStates.reviewerRevision, revision),
          gt(mcpOAuthBrowserStates.expiresAt, new Date()),
        )).returning({ uid: mcpOAuthBrowserStates.uid });
        if (!consumed) return reply.code(400).send({ success: false, error: { code: "INVALID_RETURN_STATE", message: "This demo link has expired. Open it again to continue." } });
        const validatedReturnTo = safeReturnTo(state.returnPath ?? undefined);
        if (!validatedReturnTo) return reply.code(400).send({ success: false, error: { code: "INVALID_RETURN_STATE", message: "This demo link has expired. Open it again to continue." } });
        returnTo = validatedReturnTo;
      }
      const [identity] = await app.db.select({ id: users.id })
        .from(users)
        .where(and(
          eq(users.id, REVIEWER_FIXTURE_IDS.reviewer),
          eq(users.status, "active"),
          isNull(users.deletedAt),
          eq(users.phoneNumber, "demo:reviewer-account"),
        ))
        .limit(1);
      if (!identity) return unavailable(reply);
      reply.setCookie(reviewerSessionCookie.name,
        createReviewerSession(REVIEWER_FIXTURE_IDS.reviewer, revision, app.config.JWT_SECRET),
        {
          path: reviewerSessionCookie.path,
          httpOnly: true,
          secure: app.config.NODE_ENV === "production",
          sameSite: reviewerSessionCookie.sameSite,
          maxAge: reviewerSessionCookie.maxAge,
        });
      return { success: true, returnTo };
    });

    routes.get("/trips", async (request, reply) => {
      if (!exactOrigin(app, request)) return csrfRejected(reply);
      if (!await currentReviewer(app, request)) return unauthorized(reply);
      const result = await app.mcpReviewerRuntime!.services!.tripService.getUserTrips(REVIEWER_FIXTURE_IDS.reviewer, undefined, 50);
      return { success: true, trips: result.data };
    });

    routes.get<{ Params: { id: string } }>("/trips/:id", {
      schema: { params: z.object({ id: idSchema }) },
    }, async (request, reply) => {
      if (!exactOrigin(app, request)) return csrfRejected(reply);
      if (!await currentReviewer(app, request)) return unauthorized(reply);
      const services = app.mcpReviewerRuntime!.services!;
      const trip = await services.tripService.getTripById(request.params.id, REVIEWER_FIXTURE_IDS.reviewer);
      if (!trip || ("cancelled" in trip && trip.cancelled)) {
        return reply.code(404).send({ success: false, error: { code: "TRIP_NOT_FOUND", message: "Trip not found." } });
      }
      const [events, accommodations, travel, savedPlaces] = await Promise.all([
        services.eventService.getEventsByTrip(trip.id),
        services.accommodationService.getAccommodationsByTrip(trip.id),
        services.memberTravelService.getMemberTravelByTrip(trip.id),
        services.savedPlaceService.getSavedPlacesByTrip(trip.id, services.placeCache, "list", REVIEWER_FIXTURE_IDS.reviewer),
      ]);
      return { success: true, trip: { ...trip, events, accommodations, travel, savedPlaces } };
    });

    routes.get<{ Params: { id: string } }>("/approvals/:id", {
      schema: { params: z.object({ id: idSchema }) },
    }, async (request, reply) => {
      if (!exactOrigin(app, request)) return csrfRejected(reply);
      if (!await currentReviewer(app, request)) return unauthorized(reply);
      const [proposal] = await app.mcpReviewerRuntime!.db!.select({
        id: mcpWriteProposals.id,
        actorId: mcpWriteProposals.actorId,
        kind: mcpWriteProposals.kind,
        payload: mcpWriteProposals.payload,
        status: mcpWriteProposals.status,
        expiresAt: mcpWriteProposals.expiresAt,
        oauthGrantId: mcpWriteProposals.oauthGrantId,
        reviewerRevision: mcpWriteProposals.reviewerRevision,
      }).from(mcpWriteProposals).where(and(
        eq(mcpWriteProposals.id, request.params.id),
        eq(mcpWriteProposals.actorId, REVIEWER_FIXTURE_IDS.reviewer),
      )).limit(1);
      if (!proposal || proposal.expiresAt <= new Date()) {
        return reply.code(proposal ? 410 : 404).send({ success: false, error: { code: proposal ? "APPROVAL_EXPIRED" : "APPROVAL_NOT_FOUND", message: proposal ? "This approval has expired." : "This approval is unavailable." } });
      }
      if (proposal.status !== "completed" && !await activeProposalGrant(app, proposal)) return unauthorized(reply);
      return { success: true, proposal: {
        id: proposal.id,
        kind: proposal.kind,
        status: proposal.status,
        summary: proposal.status === "completed" ? "This approved change was already applied." : proposal.payload.summary,
        details: proposal.status === "completed" ? {} : proposal.payload.details,
        expiresAt: proposal.expiresAt,
      } };
    });

    routes.post<{ Params: { id: string }; Body: { decision: "approve" | "decline" } }>("/approvals/:id/decision", {
      schema: { params: z.object({ id: idSchema }), body: z.object({ decision: z.enum(["approve", "decline"]) }) },
    }, async (request, reply) => {
      if (!exactOrigin(app, request) || request.headers["x-journiful-approval"] !== "1") return csrfRejected(reply);
      if (!await currentReviewer(app, request)) return unauthorized(reply);
      const db = app.mcpReviewerRuntime!.db!;
      const [proposal] = await db.select({
        actorId: mcpWriteProposals.actorId,
        oauthGrantId: mcpWriteProposals.oauthGrantId,
        reviewerRevision: mcpWriteProposals.reviewerRevision,
      }).from(mcpWriteProposals).where(and(
        eq(mcpWriteProposals.id, request.params.id),
        eq(mcpWriteProposals.actorId, REVIEWER_FIXTURE_IDS.reviewer),
        gt(mcpWriteProposals.expiresAt, new Date()),
      )).limit(1);
      if (!proposal || !await activeProposalGrant(app, proposal)) return unauthorized(reply);
      const status = request.body.decision === "approve" ? "approved" : "declined";
      const [updated] = await db.update(mcpWriteProposals).set({ status, decidedAt: new Date() }).where(and(
        eq(mcpWriteProposals.id, request.params.id),
        eq(mcpWriteProposals.actorId, REVIEWER_FIXTURE_IDS.reviewer),
        eq(mcpWriteProposals.status, "pending"),
        gt(mcpWriteProposals.expiresAt, new Date()),
        eq(mcpWriteProposals.oauthGrantId, proposal.oauthGrantId!),
        eq(mcpWriteProposals.reviewerRevision, proposal.reviewerRevision!),
      )).returning({ id: mcpWriteProposals.id });
      if (!updated) return reply.code(409).send({ success: false, error: { code: "APPROVAL_NOT_PENDING", message: "This approval is no longer pending." } });
      return { success: true, status };
    });
  }, { prefix: "/api/mcp/reviewer" });
}
