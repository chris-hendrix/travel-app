import { createHash } from "node:crypto";
import { and, eq, gt, isNull, lt, ne, or } from "drizzle-orm";
import { errors, type Adapter, type AdapterPayload } from "oidc-provider";
import type { FastifyInstance } from "fastify";
import { mcpOAuthRecords } from "../db/schema/index.js";
import { REVIEWER_FIXTURE_IDS } from "./reviewer-fixtures.js";

export interface OAuthReviewerBinding {
  enabled: boolean;
  revision: string | null;
  clientId: string | null;
}

type ReviewerBindingProvider = () => OAuthReviewerBinding;

const bearerModels = new Set([
  "AccessToken",
  "AuthorizationCode",
  "RefreshToken",
]);
const clientLifetime = 365 * 24 * 60 * 60;

export function createOAuthAdapter(
  db: FastifyInstance["db"],
  issuer: string,
  reviewerBinding: ReviewerBindingProvider = () => ({
    enabled: false,
    revision: null,
    clientId: null,
  }),
) {
  return (model: string): Adapter => {
    const isBearer = bearerModels.has(model);
    const key = (id: string) =>
      isBearer ? createHash("sha256").update(id).digest("hex") : id;
    const namespace = and(
      eq(mcpOAuthRecords.issuer, issuer),
      eq(mcpOAuthRecords.model, model),
    );
    const matchId = (id: string) =>
      and(namespace, eq(mcpOAuthRecords.key, key(id)));
    const active = () =>
      or(
        isNull(mcpOAuthRecords.expiresAt),
        gt(mcpOAuthRecords.expiresAt, new Date()),
      );

    const find = async (
      match: ReturnType<typeof and>,
      id?: string,
    ): Promise<AdapterPayload | undefined> => {
      const [row] = await db
        .select({
          payload: mcpOAuthRecords.payload,
          consumedAt: mcpOAuthRecords.consumedAt,
          userId: mcpOAuthRecords.userId,
          reviewerRevision: mcpOAuthRecords.reviewerRevision,
        })
        .from(mcpOAuthRecords)
        .where(and(namespace, match, active()))
        .limit(1);
      if (!row) return undefined;
      const accountId = row.userId ?? row.payload.accountId;
      const binding = reviewerBinding();
      if (accountId === REVIEWER_FIXTURE_IDS.reviewer) {
        if (
          !binding.enabled ||
          !binding.revision ||
          row.reviewerRevision !== binding.revision ||
          (model !== "Session" && row.payload.clientId !== binding.clientId)
        ) return undefined;
      } else if (row.reviewerRevision !== null) {
        return undefined;
      }
      return {
        ...row.payload,
        ...(isBearer ? { jti: id } : undefined),
        ...(row.consumedAt
          ? { consumed: Math.floor(row.consumedAt.getTime() / 1000) }
          : undefined),
      };
    };

    return {
      async upsert(id, payload, expiresIn) {
        if (model === "Client") {
          await db
            .delete(mcpOAuthRecords)
            .where(
              and(
                eq(mcpOAuthRecords.issuer, issuer),
                lt(mcpOAuthRecords.expiresAt, new Date()),
              ),
            );
        }
        const accountId = payload.accountId;
        const binding = reviewerBinding();
        let reviewerRevision: string | null = null;
        if (accountId === REVIEWER_FIXTURE_IDS.reviewer) {
          if (
            !binding.enabled ||
            !binding.revision ||
            (model !== "Session" && payload.clientId !== binding.clientId)
          ) {
            throw new errors.InvalidGrant("reviewer authorization is no longer valid");
          }
          reviewerRevision = binding.revision;
        } else if (payload.reviewerRevision) {
          throw new errors.InvalidGrant("invalid reviewer authorization");
        }
        const lifetime = model === "Client" ? clientLifetime : expiresIn;
        const record = {
          payload: isBearer ? { ...payload, jti: undefined } : payload,
          uid: payload.uid ?? null,
          userCode: payload.userCode ?? null,
          grantId: payload.grantId ?? null,
          userId: payload.accountId ?? null,
          reviewerRevision,
          expiresAt:
            lifetime === undefined
              ? null
              : new Date(Date.now() + lifetime * 1000),
        };
        await db
          .insert(mcpOAuthRecords)
          .values({ issuer, model, key: key(id), ...record })
          .onConflictDoUpdate({
            target: [
              mcpOAuthRecords.issuer,
              mcpOAuthRecords.model,
              mcpOAuthRecords.key,
            ],
            set: record,
          });
        if (isBearer && payload.grantId) {
          // A refresh can load its grant before disconnect deletes it, then
          // write a rotated token after the disconnect transaction commits.
          // Check after the write as well: if the grant vanished in that
          // window, discard the newly stored credential. A disconnect that
          // starts after this check deletes both rows through grant ownership.
          const [grant] = await db
            .select({ key: mcpOAuthRecords.key })
            .from(mcpOAuthRecords)
            .where(and(
              eq(mcpOAuthRecords.issuer, issuer),
              eq(mcpOAuthRecords.model, "Grant"),
              eq(mcpOAuthRecords.key, payload.grantId),
            ))
            .limit(1);
          if (!grant) await db.delete(mcpOAuthRecords).where(matchId(id));
        }
      },
      find: (id) => find(eq(mcpOAuthRecords.key, key(id)), id),
      findByUid: (uid) => find(eq(mcpOAuthRecords.uid, uid)),
      findByUserCode: (userCode) =>
        find(eq(mcpOAuthRecords.userCode, userCode)),
      async consume(id) {
        // The provider checks a loaded model first. Claim again in the database
        // so parallel requests cannot both consume the same code or refresh token.
        const binding = reviewerBinding();
        const currentRevision = binding.enabled && binding.clientId && binding.revision
          ? binding.revision
          : null;
        const ordinaryRecord = and(
          or(
            isNull(mcpOAuthRecords.userId),
            ne(mcpOAuthRecords.userId, REVIEWER_FIXTURE_IDS.reviewer),
          ),
          isNull(mcpOAuthRecords.reviewerRevision),
        );
        const reviewerRecord = currentRevision
          ? and(
              eq(mcpOAuthRecords.userId, REVIEWER_FIXTURE_IDS.reviewer),
              eq(mcpOAuthRecords.reviewerRevision, currentRevision),
            )
          : undefined;
        const [claimed] = await db
          .update(mcpOAuthRecords)
          .set({ consumedAt: new Date() })
          .where(and(
            matchId(id),
            active(),
            isNull(mcpOAuthRecords.consumedAt),
            reviewerRecord ? or(reviewerRecord, ordinaryRecord) : ordinaryRecord,
          ))
          .returning({ key: mcpOAuthRecords.key });
        if (claimed) return;

        const [replayed] = await db
          .select({ grantId: mcpOAuthRecords.grantId })
          .from(mcpOAuthRecords)
          .where(and(matchId(id), active()))
          .limit(1);
        if (replayed?.grantId) {
          await db
            .delete(mcpOAuthRecords)
            .where(
              and(
                eq(mcpOAuthRecords.issuer, issuer),
                eq(mcpOAuthRecords.model, "Grant"),
                eq(mcpOAuthRecords.key, replayed.grantId),
              ),
            );
        }
        throw new errors.InvalidGrant("code or refresh token no longer valid");
      },
      async destroy(id) {
        await db.delete(mcpOAuthRecords).where(matchId(id));
      },
      async revokeByGrantId(grantId) {
        await db
          .delete(mcpOAuthRecords)
          .where(and(namespace, eq(mcpOAuthRecords.grantId, grantId)));
      },
    };
  };
}
