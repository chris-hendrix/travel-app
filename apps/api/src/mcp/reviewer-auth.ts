import { createHash, createHmac, scrypt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { incrementRateLimitCounter } from "@/db/rate-limit-counter.js";
import type { AppDatabase } from "@/types/index.js";

const MAX_PASSWORD_LENGTH = 256;
const MAX_SCRYPT_MEMORY = 64 * 1024 * 1024;
const REVIEWER_SESSION_SECONDS = 8 * 60 * 60;
const REVIEWER_COOKIE = "mcp_reviewer_session";
const REVIEWER_AUTH_WINDOW_MS = 60 * 60 * 1000;
const REVIEWER_AUTH_SOURCE_MAX = 20;
const REVIEWER_AUTH_SERVICE_MAX = 300;
const MAX_ACTIVE_SCRYPTS = 2;
let activeScrypts = 0;

function normalizeSource(ip: string): string {
  const address = ip.replace(/^\[|\]$/g, "");
  if (isIP(address) === 4) return `v4:${address}`;
  if (isIP(address) !== 6) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped && isIP(mapped[1]!) === 4) return `v4:${mapped[1]}`;
  const halves = address.toLowerCase().split("::");
  const left = halves[0] ? halves[0]!.split(":") : [];
  const right = halves[1] ? halves[1]!.split(":") : [];
  const groups = [
    ...left,
    ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"),
    ...right,
  ];
  return `v6:${groups
    .slice(0, 4)
    .map((part) => Number.parseInt(part || "0", 16).toString(16))
    .join(":")}`;
}

/** One atomic attempt budget shared by reviewer form and demo-link sign-in. */
export async function consumeMcpReviewerAuthBudget(db: AppDatabase, ip: string) {
  const source = createHash("sha256").update(normalizeSource(ip)).digest("hex");
  const network = await incrementRateLimitCounter(
    db,
    `mcp-reviewer-auth:network:${source}`,
    REVIEWER_AUTH_WINDOW_MS,
  );
  if (network.current > REVIEWER_AUTH_SOURCE_MAX) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(network.ttl / 1000)) };
  }
  const service = await incrementRateLimitCounter(
    db,
    "mcp-reviewer-auth:service:global",
    REVIEWER_AUTH_WINDOW_MS,
  );
  if (service.current > REVIEWER_AUTH_SERVICE_MAX) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(service.ttl / 1000)) };
  }
  return { allowed: true, retryAfter: 0 };
}

export type PasswordCheck = "valid" | "invalid" | "busy";

/**
 * Verify only the single supported, bounded scrypt profile. Config parsing
 * rejects other profiles; this check repeats the constraints at the boundary.
 */
export async function verifyReviewerPassword(
  password: string,
  encoded: string,
): Promise<PasswordCheck> {
  if (
    password.length < 24 ||
    password.length > MAX_PASSWORD_LENGTH ||
    !/^[\x21-\x7e]+$/.test(password)
  ) {
    return "invalid";
  }
  const match = /^scrypt\$32768\$8\$3\$([a-f0-9]{32,128})\$([a-f0-9]{64,128})$/i.exec(encoded);
  if (!match) return "invalid";
  if (activeScrypts >= MAX_ACTIVE_SCRYPTS) return "busy";
  activeScrypts += 1;
  try {
    const expected = Buffer.from(match[2]!, "hex");
    const salt = Buffer.from(match[1]!, "hex");
    const actual = await new Promise<Buffer>((resolve, reject) => {
      scrypt(
        password,
        salt,
        expected.length,
        { N: 32768, r: 8, p: 3, maxmem: MAX_SCRYPT_MEMORY },
        (error, key) => error ? reject(error) : resolve(key as Buffer),
      );
    });
    return actual.length === expected.length && timingSafeEqual(actual, expected)
      ? "valid"
      : "invalid";
  } catch {
    return "invalid";
  } finally {
    activeScrypts -= 1;
  }
}

interface ReviewerSessionPayload {
  sub: string;
  rev: string;
  exp: number;
}

function sessionSignature(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function createReviewerSession(
  userId: string,
  revision: string,
  secret: string,
  now = Date.now(),
): string {
  const payload: ReviewerSessionPayload = {
    sub: userId,
    rev: revision,
    exp: Math.floor(now / 1000) + REVIEWER_SESSION_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${sessionSignature(encoded, secret)}`;
}

export function verifyReviewerSession(
  token: string | undefined,
  userId: string,
  revision: string,
  secret: string,
  now = Date.now(),
): boolean {
  if (!token || token.length > 1024) return false;
  const [encoded, supplied, ...rest] = token.split(".");
  if (!encoded || !supplied || rest.length) return false;
  const expected = Buffer.from(sessionSignature(encoded, secret));
  const actual = Buffer.from(supplied);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<ReviewerSessionPayload>;
    return (
      payload.sub === userId &&
      payload.rev === revision &&
      Number.isInteger(payload.exp) &&
      payload.exp! > Math.floor(now / 1000)
    );
  } catch {
    return false;
  }
}

export const reviewerSessionCookie = {
  name: REVIEWER_COOKIE,
  path: "/api/mcp/reviewer",
  maxAge: REVIEWER_SESSION_SECONDS,
  sameSite: "lax" as const,
};
