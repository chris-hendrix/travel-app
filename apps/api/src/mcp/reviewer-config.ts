import { createHash } from "node:crypto";
import { MCP_REVIEWER_PHONE, normalizeReviewerAliasPhone } from "@/utils/phone.js";

export interface ReviewerConfigInput {
  passwordHash: string;
  databaseUrl: string;
  migrationUrl?: string;
  liveDatabaseUrl: string;
  oauthClientId: string;
  oauthRedirectUri: string;
  reviewPhones: string[];
  nodeEnv: string;
}

export interface ReviewerConfig {
  enabled: boolean;
  disabledReason: string | null;
  passwordHash: string | null;
  databaseUrl: string | null;
  migrationUrl: string | null;
  oauthClientId: string | null;
  oauthRedirectUri: string | null;
  revision: string | null;
}

declare module "fastify" {
  interface FastifyInstance {
    mcpReviewerConfig: ReviewerConfig;
  }
}

function databaseIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") return null;
    const database = decodeURIComponent(url.pathname.replace(/^\//, "")).replace(/\/$/, "");
    if (!url.hostname || !database) return null;
    return `${url.hostname.toLowerCase()}:${url.port || "5432"}/${database}`;
  } catch {
    return null;
  }
}

function validPasswordHash(value: string): boolean {
  // Only accept the profile supported by the verifier. This keeps malformed
  // deployment config from selecting a more expensive scrypt work factor.
  const match = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([a-f0-9]{32,128})\$([a-f0-9]{64,128})$/i.exec(value);
  if (!match) return false;
  const [, nText, rText, pText] = match;
  return Number(nText) === 32768 && Number(rText) === 8 && Number(pText) === 3;
}

function validCallback(value: string, nodeEnv: string): boolean {
  try {
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(nodeEnv !== "production" && loopback && url.protocol === "http:")) return false;
    return !!url.hostname && !url.username && !url.password && !url.search && !url.hash && url.pathname !== "/";
  } catch {
    return false;
  }
}

/** Parse reviewer-only settings without making them part of global env validation. */
export function parseReviewerConfig(input: ReviewerConfigInput): ReviewerConfig {
  let disabledReason: string | null = null;
  const liveIdentity = databaseIdentity(input.liveDatabaseUrl);
  const reviewerIdentity = databaseIdentity(input.databaseUrl);
  const migrationIdentity = input.migrationUrl ? databaseIdentity(input.migrationUrl) : null;

  if (!input.passwordHash) disabledReason = "MCP_REVIEWER_PASSWORD_HASH is not configured";
  else if (!validPasswordHash(input.passwordHash)) disabledReason = "MCP_REVIEWER_PASSWORD_HASH is invalid";
  else if (!reviewerIdentity) disabledReason = "MCP_REVIEWER_DATABASE_URL is invalid";
  else if (!liveIdentity || reviewerIdentity === liveIdentity) disabledReason = "Reviewer database must be separate from the live database";
  else if (input.migrationUrl && (!migrationIdentity || migrationIdentity === liveIdentity || migrationIdentity !== reviewerIdentity)) disabledReason = "MCP_REVIEWER_MIGRATION_URL is invalid or does not target the reviewer database";
  else if (!input.oauthClientId.trim() || input.oauthClientId.length > 200) disabledReason = "MCP_REVIEWER_OAUTH_CLIENT_ID is invalid";
  else if (!validCallback(input.oauthRedirectUri, input.nodeEnv)) disabledReason = "MCP_REVIEWER_OAUTH_REDIRECT_URI is invalid";
  else if (input.reviewPhones.some((phone) => normalizeReviewerAliasPhone(phone) === MCP_REVIEWER_PHONE)) disabledReason = "Reviewer phone alias overlaps REVIEW_PHONES";

  const enabled = disabledReason === null;
  return {
    enabled,
    disabledReason,
    passwordHash: enabled ? input.passwordHash : null,
    databaseUrl: enabled ? input.databaseUrl : null,
    migrationUrl: enabled ? input.migrationUrl || null : null,
    oauthClientId: enabled ? input.oauthClientId : null,
    oauthRedirectUri: enabled ? input.oauthRedirectUri : null,
    // Non-secret revision used to invalidate reviewer-only OAuth artifacts
    // when the configured verifier changes. Never persist the verifier itself.
    revision: enabled ? createHash("sha256").update(`journiful-reviewer-revision:v1:${input.passwordHash}`).digest("hex") : null,
  };
}
