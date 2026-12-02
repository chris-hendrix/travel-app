import { describe, expect, it } from "vitest";
import { parseReviewerConfig } from "@/mcp/reviewer-config.js";
import { MCP_REVIEWER_PHONE, normalizeReviewerAliasPhone, validatePhoneNumber } from "@/utils/phone.js";

const valid = {
  passwordHash: `scrypt$32768$8$3$${"ab".repeat(16)}$${"cd".repeat(32)}`,
  databaseUrl: "postgresql://reviewer:pw@localhost:5433/journiful_demo",
  migrationUrl: "postgresql://migrator:pw@localhost:5433/journiful_demo",
  liveDatabaseUrl: "postgresql://app:pw@localhost:5433/journiful",
  oauthClientId: "reviewer-client",
  oauthRedirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
  reviewPhones: [] as string[],
  nodeEnv: "production",
};

describe("optional MCP reviewer configuration", () => {
  it("keeps reviewer access disabled when the password hash is missing or invalid", () => {
    expect(parseReviewerConfig({ ...valid, passwordHash: "" }).enabled).toBe(false);
    expect(parseReviewerConfig({ ...valid, passwordHash: "not-a-scrypt-verifier" })).toMatchObject({
      enabled: false,
      passwordHash: null,
      revision: null,
    });
    const oversizedHash = valid.passwordHash.replace("scrypt$32768$8$3$", "scrypt$1048576$8$3$");
    expect(parseReviewerConfig({ ...valid, passwordHash: oversizedHash }).enabled).toBe(false);
  });

  it("disables reviewer access for malformed or live database URLs", () => {
    expect(parseReviewerConfig({ ...valid, databaseUrl: "not a url" }).enabled).toBe(false);
    expect(parseReviewerConfig({ ...valid, databaseUrl: valid.liveDatabaseUrl }).enabled).toBe(false);
    expect(parseReviewerConfig({ ...valid, migrationUrl: "postgresql://migration@localhost/other" }).enabled).toBe(false);
  });

  it("disables reviewer access for malformed or insecure production callbacks", () => {
    expect(parseReviewerConfig({ ...valid, oauthRedirectUri: "not a url" }).enabled).toBe(false);
    expect(parseReviewerConfig({ ...valid, oauthRedirectUri: "http://chatgpt.com/callback" }).enabled).toBe(false);
    expect(parseReviewerConfig({ ...valid, oauthRedirectUri: "https://chatgpt.com/callback?next=evil" }).enabled).toBe(false);
  });

  it("accepts a valid isolated configuration and derives a non-secret revision", () => {
    const config = parseReviewerConfig(valid);
    expect(config.enabled).toBe(true);
    expect(config.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(config.revision).not.toContain(valid.passwordHash);
  });

  it("normalizes formatted aliases and disables overlap with REVIEW_PHONES", () => {
    expect(normalizeReviewerAliasPhone("+1 (202) 555-0147")).toBe(MCP_REVIEWER_PHONE);
    expect(normalizeReviewerAliasPhone("+12025550147")).toBe(MCP_REVIEWER_PHONE);
    expect(parseReviewerConfig({ ...valid, reviewPhones: ["+1 (202) 555-0147"] })).toMatchObject({
      enabled: false,
      disabledReason: "Reviewer phone alias overlaps REVIEW_PHONES",
    });
  });

  it("never validates the fixed fictional alias for ordinary SMS authentication", () => {
    expect(validatePhoneNumber("+1 (202) 555-0147").isValid).toBe(false);
  });
});
