import { createHmac, generateKeyPairSync } from "node:crypto";
import { isIP } from "node:net";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import Provider, { errors, interactionPolicy } from "oidc-provider";
import { incrementRateLimitCounter } from "../db/rate-limit-counter.js";
import { users } from "../db/schema/index.js";
import { withoutQueryParameters } from "../plugins/query-logger.js";
import { createOAuthAdapter } from "./oauth-adapter.js";
import { REVIEWER_FIXTURE_IDS } from "./reviewer-fixtures.js";

const scopes = ["journiful:read", "journiful:write"] as const;
const scope = scopes.join(" ");
const basePath = "/mcp/oauth";
const metadataPath = "/.well-known/oauth-protected-resource/mcp";
const authorizationMetadataPath = "/.well-known/oauth-authorization-server";
const routes = {
  authorization: `${basePath}/authorize`,
  registration: `${basePath}/register`,
  token: `${basePath}/token`,
  revocation: `${basePath}/revoke`,
};
const loopback = new Set(["127.0.0.1", "[::1]"]);
const loopbackAccess = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const accessTokenLifetime = 10 * 60;
const grantLifetime = 30 * 24 * 60 * 60;
const registrationSourceLimit = 12;
const registrationSourceWindowMs = 5 * 60 * 1000;
const registrationGlobalLimit = 500;
const registrationGlobalWindowMs = 24 * 60 * 60 * 1000;

function registrationSourceGroup(address: string) {
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return "unknown";

  const normalized = address.toLowerCase().split("%", 1)[0]!;
  const halves = normalized.split("::");
  const expandV4 = (part: string) => {
    if (!part.includes(".")) return [part];
    const octets = part.split(".").map(Number);
    return [
      ((octets[0]! << 8) | octets[1]!).toString(16),
      ((octets[2]! << 8) | octets[3]!).toString(16),
    ];
  };
  const left = halves[0]
    ? expandV4(halves[0]).flatMap((part) => part.split(":"))
    : [];
  const right = halves[1]
    ? expandV4(halves[1]).flatMap((part) => part.split(":"))
    : [];
  const words =
    halves.length === 1
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return words
    .slice(0, 4)
    .map((word) =>
      Number.parseInt(word || "0", 16).toString(16).padStart(4, "0"),
    )
    .join(":");
}

interface OAuthOptions {
  issuer: string;
  production: boolean;
  cookieKeys: string[];
  reviewPhones?: string[];
}

export interface McpOAuthPrincipal {
  userId: string;
  displayName: string;
  clientId: string;
  grantId: string;
  scopes: string[];
}

export interface McpOAuth {
  provider: Provider;
  issuer: string;
  resource: string;
  metadataUrl: string;
  production: boolean;
  verifyAccessToken(token: string): Promise<McpOAuthPrincipal | null>;
}

declare module "fastify" {
  interface FastifyInstance {
    mcpOAuth?: McpOAuth;
  }
}

function getIssuer(value: string, production: boolean) {
  const issuer = new URL(value);
  if (
    issuer.pathname !== "/" ||
    issuer.search ||
    issuer.hash ||
    issuer.username ||
    issuer.password ||
    (issuer.protocol !== "https:" &&
      (production ||
        issuer.protocol !== "http:" ||
        !loopback.has(issuer.hostname)))
  ) {
    throw new Error(
      "MCP_PUBLIC_ORIGIN must be an HTTPS origin or a local loopback HTTP origin",
    );
  }
  return issuer;
}

export function mcpOAuthOptions(
  config: FastifyInstance["config"],
): OAuthOptions {
  const production = config.NODE_ENV === "production";
  const issuer = getIssuer(
    config.MCP_PUBLIC_ORIGIN || `http://127.0.0.1:${config.PORT}`,
    production,
  ).origin;
  return {
    issuer,
    production,
    reviewPhones: config.REVIEW_PHONES,
    cookieKeys: [
      createHmac("sha256", config.JWT_SECRET)
        .update(`mcp-oauth-cookie:${issuer}`)
        .digest("base64url"),
    ],
  };
}

export function registerMcpOAuth(
  app: FastifyInstance,
  options: OAuthOptions,
): McpOAuth {
  const url = getIssuer(options.issuer, options.production);
  const issuer = url.origin;
  const resource = `${issuer}/mcp`;
  const metadataUrl = `${issuer}${metadataPath}`;
  const secure = url.protocol === "https:";
  const reviewPhones = new Set(options.reviewPhones);
  const db = app.db;

  function reviewerBinding() {
    const config = app.mcpReviewerConfig;
    return {
      enabled: config?.enabled ?? false,
      revision: config?.revision ?? null,
      clientId: config?.oauthClientId ?? null,
    };
  }

  const configuredReviewer = reviewerBinding();

  async function getAccount(userId: string) {
    if (userId === REVIEWER_FIXTURE_IDS.reviewer && !reviewerBinding().enabled) {
      return undefined;
    }
    const [account] = await db
      .select({
        displayName: users.displayName,
        phoneNumber: users.phoneNumber,
      })
      .from(users)
      .where(
        and(
          eq(users.id, userId),
          isNull(users.deletedAt),
          eq(users.status, "active"),
        ),
      )
      .limit(1);
    const allowed =
      !!account?.displayName.trim() &&
      (!options.production ||
        !reviewPhones.has(account.phoneNumber));
    return allowed ? account : undefined;
  }

  const policy = interactionPolicy.base();
  policy
    .get("login")
    ?.checks.add(
      new interactionPolicy.Check(
        "journiful_sms",
        "Verify your Journiful phone number for this authorization",
        (ctx) => !ctx.oidc.result?.login,
      ),
    );
  policy
    .get("consent")
    ?.checks.add(
      new interactionPolicy.Check(
        "journiful_consent",
        "Approve this Journiful connection",
        (ctx) => !ctx.oidc.result?.consent,
      ),
    );

  const provider = new Provider(issuer, {
    adapter: createOAuthAdapter(db, issuer, reviewerBinding),
    clients: configuredReviewer.enabled && configuredReviewer.clientId && app.mcpReviewerConfig.oauthRedirectUri
      ? [{
          client_id: configuredReviewer.clientId,
          client_name: "Journiful Reviewer",
          application_type: "native",
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          redirect_uris: [app.mcpReviewerConfig.oauthRedirectUri],
          scope,
        }]
      : [],
    clientAuthMethods: ["none"],
    clientDefaults: {
      application_type: "native",
      token_endpoint_auth_method: "none",
      id_token_signed_response_alg: "ES256",
    },
    extraClientMetadata: {
      properties: ["journiful_public_client"],
      validator(_ctx, _key, _value, client) {
        if (client.jwks || client.jwks_uri || client.sector_identifier_uri) {
          throw new errors.InvalidClientMetadata(
            "remote client metadata is unavailable",
          );
        }
        for (const value of client.redirect_uris ?? []) {
          const redirect = URL.parse(value);
          if (
            !redirect ||
            redirect.username ||
            redirect.password ||
            redirect.hash ||
            (redirect.protocol !== "https:" &&
              (redirect.protocol !== "http:" ||
                client.application_type !== "native" ||
                !loopback.has(redirect.hostname)))
          ) {
            throw new errors.InvalidClientMetadata(
              "redirects must use HTTPS or native loopback HTTP",
            );
          }
        }
      },
    },
    fetch: () => {
      throw new Error(
        "The Journiful OAuth provider does not fetch remote client metadata",
      );
    },
    responseTypes: ["code"],
    // MCP clients include the requested resource scopes in their dynamic
    // client metadata. Advertise them to oidc-provider so registration accepts
    // the same allowlisted scopes the resource indicator validates at grant time.
    scopes: [...scopes],
    // The provider requires a signing key even for this OAuth-only mount. No
    // ID token scope or JWKS route is exposed, and MCP tokens remain opaque.
    jwks: {
      keys: [
        generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
          format: "jwk",
        }),
      ],
    },
    routes,
    cookies: {
      keys: options.cookieKeys,
      long: { httpOnly: true, secure, sameSite: "lax", signed: true },
      short: { httpOnly: true, secure, sameSite: "lax", signed: true },
    },
    interactions: {
      policy,
      url: (_ctx, interaction) => `${basePath}/interaction/${interaction.uid}`,
    },
    features: {
      devInteractions: { enabled: false },
      registration: {
        enabled: true,
        initialAccessToken: false,
        issueRegistrationAccessToken: false,
      },
      revocation: {
        enabled: true,
        allowedPolicy: (_ctx, client, token) =>
          client.clientId === token.clientId,
      },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo(ctx, indicator) {
          if (indicator !== resource)
            throw new errors.InvalidTarget("Unknown Journiful resource");
          const requested = ctx.oidc.params?.scope;
          if (
            typeof requested === "string" &&
            requested
              .split(" ")
              .some((item) => !scopes.some((known) => known === item))
          ) {
            throw new errors.InvalidScope("Unknown Journiful scope", requested);
          }
          return {
            scope,
            audience: resource,
            accessTokenTTL: accessTokenLifetime,
            accessTokenFormat: "opaque",
          };
        },
      },
    },
    pkce: { required: () => true },
    ttl: {
      AccessToken: accessTokenLifetime,
      AuthorizationCode: 120,
      Grant: grantLifetime,
      Interaction: 10 * 60,
      RefreshToken: grantLifetime,
      Session: 15 * 60,
    },
    expiresWithSession: () => false,
    issueRefreshToken: (_ctx, client) =>
      client.grantTypeAllowed("refresh_token"),
    rotateRefreshToken: true,
    revokeGrantPolicy: () => true,
    async loadExistingGrant(ctx) {
      const id = ctx.oidc.result?.consent?.grantId;
      return id ? ctx.oidc.provider.Grant.find(id) : undefined;
    },
    async findAccount(ctx, userId) {
      if (
        userId === REVIEWER_FIXTURE_IDS.reviewer &&
        ctx.oidc.client?.clientId !== reviewerBinding().clientId
      ) return undefined;
      if (!(await getAccount(userId))) return undefined;
      return { accountId: userId, claims: async () => ({ sub: userId }) };
    },
    renderError(ctx, output) {
      ctx.type = "application/json";
      ctx.body = output;
    },
  });
  // Fastify first validates the HTTPS origin when behind a trusted proxy. Koa
  // then sees the canonical forwarded host even when Railway passes extra values.
  provider.proxy = secure;
  provider.on("server_error", () =>
    app.log.error("Journiful OAuth provider request failed"),
  );
  const callback = provider.callback();

  function hasCanonicalOrigin(request: FastifyRequest) {
    return (
      request.host === url.host &&
      request.protocol === (secure ? "https" : "http")
    );
  }

  async function handle(request: FastifyRequest, reply: FastifyReply) {
    if (!hasCanonicalOrigin(request))
      return reply.code(400).send({ error: "invalid_request" });
    const localRegistrationExempt =
      !options.production &&
      !app.config?.TRUST_PROXY &&
      loopbackAccess.has(request.ip);
    if (
      request.routeOptions.url === routes.registration &&
      !localRegistrationExempt
    ) {
      const source = registrationSourceGroup(request.ip);
      const sourceBudget = await incrementRateLimitCounter(
        db,
        `mcp-oauth:registration:source:${source}`,
        registrationSourceWindowMs,
      );
      if (sourceBudget.current > registrationSourceLimit) {
        return reply
          .header("Retry-After", Math.ceil(sourceBudget.ttl / 1000))
          .code(429)
          .send({ error: "rate_limit_exceeded" });
      }

      const globalBudget = await incrementRateLimitCounter(
        db,
        "mcp-oauth:registration:global",
        registrationGlobalWindowMs,
      );
      if (globalBudget.current > registrationGlobalLimit) {
        return reply
          .header("Retry-After", Math.ceil(globalBudget.ttl / 1000))
          .code(429)
          .send({ error: "rate_limit_exceeded" });
      }
    }
    if (request.routeOptions.url === routes.authorization) {
      const original = new URL(request.raw.url ?? routes.authorization, issuer);
      if (!original.searchParams.has("scope"))
        original.searchParams.set("scope", scope);
      request.raw.url = `${original.pathname}${original.search}`;
    }
    request.raw.headers.host = url.host;
    if (secure) {
      request.raw.headers["x-forwarded-host"] = url.host;
      request.raw.headers["x-forwarded-proto"] = "https";
    }
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Content-Type-Options", "nosniff");
    const authorizationResume =
      request.routeOptions.url === `${routes.authorization}/:uid`;
    let formAction = "'none'";
    if (authorizationResume) {
      const uid = (request.params as { uid?: string }).uid;
      if (uid) {
        const interaction = await withoutQueryParameters(() =>
          provider.Interaction.find(uid),
        );
        const redirectUri = interaction?.params.redirect_uri;
        if (typeof redirectUri === "string") {
          try {
            formAction = new URL(redirectUri).origin;
          } catch {
            // The provider will reject malformed redirect URIs; keep the
            // browser policy closed if there is no usable callback origin.
          }
        }
      }
    }
    reply.header(
      "Content-Security-Policy",
      authorizationResume
        ? `default-src 'none'; script-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`
        : "default-src 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    if (secure) reply.header("Strict-Transport-Security", "max-age=31536000");
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.hijack();
    await withoutQueryParameters(() => callback(request.raw, reply.raw));
    return reply;
  }

  // Mount exact paths before body parsing so the provider receives bytes and
  // enforces the OAuth content types. Fastify's onRequest rate limits still run.
  for (const path of [routes.authorization, `${routes.authorization}/:uid`]) {
    app.get(path, { logLevel: "silent", preParsing: handle }, async () => {});
  }
  for (const path of [routes.registration, routes.token, routes.revocation]) {
    const window =
      path === routes.registration
        ? { max: 12, timeWindow: "5 minutes" }
        : { max: 40, timeWindow: "1 minute" };
    const limits = {
      ...window,
      keyGenerator: (request: FastifyRequest) => `mcp-oauth:${path}:${request.ip}`,
      allowList: (request: FastifyRequest) =>
        !options.production &&
        !app.config?.TRUST_PROXY &&
        loopbackAccess.has(request.ip),
    };
    app.post(
      path,
      { logLevel: "silent", config: { rateLimit: limits }, preParsing: handle },
      async () => {},
    );
  }

  app.get(authorizationMetadataPath, async (_request, reply) => {
    return reply.send({
      issuer,
      authorization_endpoint: `${issuer}${routes.authorization}`,
      token_endpoint: `${issuer}${routes.token}`,
      registration_endpoint: `${issuer}${routes.registration}`,
      revocation_endpoint: `${issuer}${routes.revocation}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: scopes,
      authorization_response_iss_parameter_supported: true,
    });
  });
  app.get(metadataPath, async (_request, reply) => {
    return reply.send({
      resource,
      authorization_servers: [issuer],
      scopes_supported: scopes,
      bearer_methods_supported: ["header"],
    });
  });

  const oauth: McpOAuth = {
    provider,
    issuer,
    resource,
    metadataUrl,
    production: options.production,
    verifyAccessToken(token) {
      return withoutQueryParameters(async () => {
        if (!/^[\w-]{24,128}$/.test(token)) return null;
        const access = await provider.AccessToken.find(token);
        if (
          !access ||
          access.aud !== resource ||
          !access.accountId ||
          !access.grantId ||
          !access.clientId
        )
          return null;
        if (access.accountId === REVIEWER_FIXTURE_IDS.reviewer) {
          const binding = reviewerBinding();
          if (!binding.enabled || access.clientId !== binding.clientId) return null;
        }
        const grant = await provider.Grant.find(access.grantId);
        if (
          !grant ||
          grant.accountId !== access.accountId ||
          grant.clientId !== access.clientId
        )
          return null;
        const account = await getAccount(access.accountId);
        if (!account) return null;
        return {
          userId: access.accountId,
          displayName: account.displayName,
          clientId: access.clientId,
          grantId: access.grantId,
          scopes: access.scope?.split(" ").filter(Boolean) ?? [],
        };
      });
    },
  };
  app.decorate("mcpOAuth", oauth);
  return oauth;
}
