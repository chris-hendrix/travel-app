import { and, eq, gt } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { mcpWriteProposals } from "@/db/schema/index.js";
import { authenticate } from "@/middleware/auth.middleware.js";
import { checkBanned } from "@/middleware/account-state.middleware.js";

const idSchema = z.string().uuid();

export async function registerMcpApprovalRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (routes) => {
    routes.get<{ Params: { id: string } }>("/approvals/:id", {
      preHandler: [authenticate, checkBanned],
      schema: { params: z.object({ id: idSchema }) },
    }, async (request, reply) => {
      const [proposal] = await app.db.select().from(mcpWriteProposals).where(and(
        eq(mcpWriteProposals.id, request.params.id),
        eq(mcpWriteProposals.actorId, request.user.sub),
      )).limit(1);
      if (!proposal || proposal.expiresAt <= new Date()) {
        if (proposal?.status === "pending") await app.db.update(mcpWriteProposals).set({ status: "expired" }).where(eq(mcpWriteProposals.id, proposal.id));
        if (proposal) return reply.code(410).send({ success: false, error: { code: "APPROVAL_EXPIRED", message: "This approval has expired." } });
        return reply.code(404).send({ success: false, error: { code: "APPROVAL_NOT_FOUND", message: "This approval is unavailable or expired." } });
      }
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
      preHandler: [authenticate, checkBanned],
      schema: { params: z.object({ id: idSchema }), body: z.object({ decision: z.enum(["approve", "decline"]) }) },
    }, async (request, reply) => {
      const allowedOrigins = new Set(app.config.FRONTEND_URL.split(",").map((origin) => new URL(origin.trim()).origin));
      const origin = request.headers.origin;
      // Authorization is an explicit bearer token. Requiring the Journiful
      // origin and a non-simple header also prevents cross-site form submits.
      if (!origin || !allowedOrigins.has(origin) || request.headers["x-journiful-approval"] !== "1") {
        return reply.code(403).send({ success: false, error: { code: "CSRF_REJECTED", message: "Open this approval in Journiful to continue." } });
      }
      const status = request.body.decision === "approve" ? "approved" : "declined";
      const [proposal] = await app.db.update(mcpWriteProposals).set({ status, decidedAt: new Date() }).where(and(
        eq(mcpWriteProposals.id, request.params.id),
        eq(mcpWriteProposals.actorId, request.user.sub),
        eq(mcpWriteProposals.status, "pending"),
        gt(mcpWriteProposals.expiresAt, new Date()),
      )).returning({ id: mcpWriteProposals.id });
      if (!proposal) return reply.code(409).send({ success: false, error: { code: "APPROVAL_NOT_PENDING", message: "This approval is no longer pending." } });
      return { success: true, status };
    });
  }, { prefix: "/api/mcp" });
}
