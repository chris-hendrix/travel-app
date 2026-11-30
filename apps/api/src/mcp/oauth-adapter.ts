import { createHash } from "node:crypto";
import { and, eq, gt, isNull, lt, or } from "drizzle-orm";
import { errors, type Adapter, type AdapterPayload } from "oidc-provider";
import type { FastifyInstance } from "fastify";
import { mcpOAuthRecords } from "../db/schema/index.js";

const bearerModels = new Set([
  "AccessToken",
  "AuthorizationCode",
  "RefreshToken",
]);
const clientLifetime = 365 * 24 * 60 * 60;

export function createOAuthAdapter(db: FastifyInstance["db"], issuer: string) {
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
        })
        .from(mcpOAuthRecords)
        .where(and(namespace, match, active()))
        .limit(1);
      if (!row) return undefined;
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
        const lifetime = model === "Client" ? clientLifetime : expiresIn;
        const record = {
          payload: isBearer ? { ...payload, jti: undefined } : payload,
          uid: payload.uid ?? null,
          userCode: payload.userCode ?? null,
          grantId: payload.grantId ?? null,
          userId: payload.accountId ?? null,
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
        const [claimed] = await db
          .update(mcpOAuthRecords)
          .set({ consumedAt: new Date() })
          .where(and(matchId(id), active(), isNull(mcpOAuthRecords.consumedAt)))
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
