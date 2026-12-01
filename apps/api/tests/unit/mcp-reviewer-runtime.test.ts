import { describe, expect, it } from "vitest";
import {
  classifyReviewerStorage,
  reviewerDatabaseIdentity,
} from "@/mcp/reviewer-runtime.js";

describe("MCP reviewer database guard", () => {
  it("compares database URLs by server and database, ignoring credentials", () => {
    expect(
      reviewerDatabaseIdentity(
        "postgresql://reviewer:secret@db.example:5432/journiful_demo",
      ),
    ).toEqual({ host: "db.example", port: "5432", database: "journiful_demo" });

    expect(
      reviewerDatabaseIdentity(
        "postgresql://other:password@db.example:5432/journiful_demo/",
      ),
    ).toEqual({ host: "db.example", port: "5432", database: "journiful_demo" });
  });

  it("disables reviewer storage when the demo database resolves to the live database", () => {
    expect(
      classifyReviewerStorage({
        configured: true,
        liveDatabase: "journiful",
        liveUser: "journiful_api",
        reviewerDatabase: "journiful",
        reviewerUser: "journiful_demo",
        reviewerIsPrivileged: false,
        reviewerCanConnectToLive: false,
        marker: "journiful-mcp-reviewer-v1",
        schemaState: "current",
      }),
    ).toMatchObject({ available: false, reason: "database-collision" });
  });

  it("disables reviewer storage when the marker is missing or schema is behind", () => {
    const base = {
      configured: true,
      liveDatabase: "journiful",
      liveUser: "journiful_api",
      reviewerDatabase: "journiful_demo",
      reviewerUser: "journiful_demo_api",
      reviewerIsPrivileged: false,
      reviewerCanConnectToLive: false,
      schemaState: "current" as const,
    };

    expect(classifyReviewerStorage({ ...base, marker: null })).toMatchObject({
      available: false,
      reason: "marker-missing",
    });
    expect(
      classifyReviewerStorage({
        ...base,
        marker: "journiful-mcp-reviewer-v1",
        schemaState: "behind",
      }),
    ).toMatchObject({ available: false, reason: "schema-behind" });
    expect(
      classifyReviewerStorage({
        ...base,
        marker: "unexpected-marker",
      }),
    ).toMatchObject({ available: false, reason: "marker-invalid" });
  });

  it("rejects missing configuration, a reused database role, and a privileged role", () => {
    const base = {
      configured: true,
      liveDatabase: "journiful",
      liveUser: "journiful_api",
      reviewerDatabase: "journiful_demo",
      reviewerUser: "journiful_demo_api",
      reviewerIsPrivileged: false,
      reviewerCanConnectToLive: false,
      marker: "journiful-mcp-reviewer-v1",
      schemaState: "current" as const,
    };

    expect(classifyReviewerStorage({ ...base, configured: false })).toMatchObject({
      available: false,
      reason: "not-configured",
    });
    expect(classifyReviewerStorage({ ...base, reviewerUser: "journiful_api" })).toMatchObject({
      available: false,
      reason: "same-database-role",
    });
    expect(classifyReviewerStorage({ ...base, reviewerIsPrivileged: true })).toMatchObject({
      available: false,
      reason: "privileged-role",
    });
  });

  it("rejects a reviewer role with privilege to connect to the live database", () => {
    expect(
      classifyReviewerStorage({
        configured: true,
        liveDatabase: "journiful",
        liveUser: "journiful_api",
        reviewerDatabase: "journiful_demo",
        reviewerUser: "journiful_demo_api",
        reviewerIsPrivileged: false,
        reviewerCanConnectToLive: true,
        marker: "journiful-mcp-reviewer-v1",
        schemaState: "current",
      }),
    ).toMatchObject({ available: false, reason: "live-database-access" });
  });

  it("allows only a current, marked demo database and restricted role", () => {
    expect(
      classifyReviewerStorage({
        configured: true,
        liveDatabase: "journiful",
        liveUser: "journiful_api",
        reviewerDatabase: "journiful_demo",
        reviewerUser: "journiful_demo_api",
        reviewerIsPrivileged: false,
        reviewerCanConnectToLive: false,
        marker: "journiful-mcp-reviewer-v1",
        schemaState: "current",
      }),
    ).toEqual({ available: true });
  });
});
