import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "@/config/env.js";
import { authAttempts, trips, users } from "@/db/schema/index.js";
import {
  REVIEWER_DEMO_PHONE,
  REVIEWER_DEMO_USER_ID,
  verifyReviewerDemoPassword,
} from "@/services/phone-auth.js";
import { buildApp } from "../helpers.js";
import {
  REVIEWER_DEMO_TRIP_ID,
  seedReviewerDemo,
} from "../../scripts/seed-reviewer-demo.mts";
import { acquireReviewerDemoTestLock } from "../reviewer-demo-lock.js";

const validPassword = randomBytes(32).toString("base64url");
const hashPassword = (password: string) =>
  createHash("sha256").update(password).digest("hex");

describe("reviewer demo credential service", () => {
  let app: FastifyInstance;
  let releaseReviewerDemoTestLock: (() => Promise<void>) | undefined;
  const originalHash = env.MCP_DEMO_PASSWORD_HASH;

  beforeAll(async () => {
    releaseReviewerDemoTestLock = await acquireReviewerDemoTestLock();
  });

  afterAll(async () => {
    await releaseReviewerDemoTestLock?.();
  });

  beforeEach(async () => {
    env.MCP_DEMO_PASSWORD_HASH = hashPassword(validPassword);
    app = await buildApp();
    await app.db
      .update(users)
      .set({
        phoneNumber: REVIEWER_DEMO_PHONE,
        displayName: "Journiful Demo",
        role: "user",
        status: "active",
        deletedAt: null,
      })
      .where(eq(users.id, REVIEWER_DEMO_USER_ID));
    await seedReviewerDemo(app.db);
  });

  afterEach(async () => {
    await app.db.delete(trips).where(eq(trips.id, REVIEWER_DEMO_TRIP_ID));
    await app.db
      .update(users)
      .set({
        phoneNumber: REVIEWER_DEMO_PHONE,
        displayName: "Journiful Demo",
        role: "user",
        status: "active",
        deletedAt: null,
      })
      .where(eq(users.id, REVIEWER_DEMO_USER_ID));
    await app.db.delete(authAttempts).where(eq(authAttempts.phoneNumber, REVIEWER_DEMO_PHONE));
    env.MCP_DEMO_PASSWORD_HASH = originalHash;
    await app.close();
  });

  it("authenticates only the seeded, active, non-admin account", async () => {
    const user = await verifyReviewerDemoPassword(
      app,
      REVIEWER_DEMO_PHONE,
      validPassword,
    );

    expect(user).toMatchObject({
      id: REVIEWER_DEMO_USER_ID,
      phoneNumber: REVIEWER_DEMO_PHONE,
      status: "active",
      role: "user",
    });
    const rows = await app.db.select().from(users).where(eq(users.id, REVIEWER_DEMO_USER_ID));
    expect(rows).toHaveLength(1);
  });

  it("fails closed when the configured hash is missing or malformed", async () => {
    env.MCP_DEMO_PASSWORD_HASH = undefined;
    await expect(
      verifyReviewerDemoPassword(app, REVIEWER_DEMO_PHONE, validPassword),
    ).resolves.toBeNull();

    env.MCP_DEMO_PASSWORD_HASH = "not-a-sha256-hash";
    await expect(
      verifyReviewerDemoPassword(app, REVIEWER_DEMO_PHONE, validPassword),
    ).resolves.toBeNull();
  });

  it("rejects wrong credentials and does not create accounts for other numbers", async () => {
    await expect(
      verifyReviewerDemoPassword(app, REVIEWER_DEMO_PHONE, "wrong password"),
    ).resolves.toBeNull();

    const otherPhone = "+15550000999";
    await expect(
      verifyReviewerDemoPassword(app, otherPhone, validPassword),
    ).resolves.toBeNull();
    const otherUsers = await app.db.select().from(users).where(eq(users.phoneNumber, otherPhone));
    expect(otherUsers).toHaveLength(0);
    const failures = await app.db
      .select()
      .from(authAttempts)
      .where(eq(authAttempts.phoneNumber, REVIEWER_DEMO_PHONE));
    expect(failures[0]?.failedCount).toBe(1);
  });

  it("rejects a suspended account without changing its role", async () => {
    await app.db
      .update(users)
      .set({ status: "suspended" })
      .where(eq(users.id, REVIEWER_DEMO_USER_ID));

    await expect(
      verifyReviewerDemoPassword(app, REVIEWER_DEMO_PHONE, validPassword),
    ).resolves.toBeNull();
    const [user] = await app.db.select().from(users).where(eq(users.id, REVIEWER_DEMO_USER_ID));
    expect(user).toMatchObject({ status: "suspended", role: "user" });
  });
});
