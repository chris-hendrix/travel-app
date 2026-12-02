import Fastify from "fastify";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import helmet from "@fastify/helmet";
import underPressure from "@fastify/under-pressure";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { resolve } from "node:path";

// Plugins
import configPlugin from "./plugins/config.js";
import swaggerPlugin from "./plugins/swagger.js";
import databasePlugin from "./plugins/database.js";
import { createPgRateLimitStoreClass } from "./plugins/pg-rate-limit-store.js";
import { rateLimitAllowList } from "./middleware/rate-limit.middleware.js";
import queuePlugin from "./plugins/queue.js";
import authServicePlugin from "./plugins/auth-service.js";
import permissionsServicePlugin from "./plugins/permissions-service.js";
import tripServicePlugin from "./plugins/trip-service.js";
import eventServicePlugin from "./plugins/event-service.js";
import accommodationServicePlugin from "./plugins/accommodation-service.js";
import memberTravelServicePlugin from "./plugins/member-travel-service.js";
import savedPlaceServicePlugin from "./plugins/saved-place-service.js";
import uploadServicePlugin from "./plugins/upload-service.js";
import invitationServicePlugin from "./plugins/invitation-service.js";
import guestMemberServicePlugin from "./plugins/guest-member-service.js";
import smsServicePlugin from "./plugins/sms-service.js";
import verificationServicePlugin from "./plugins/verification-service.js";
import healthServicePlugin from "./plugins/health-service.js";
import messageServicePlugin from "./plugins/message-service.js";
import notificationServicePlugin from "./plugins/notification-service.js";
import mutualsServicePlugin from "./plugins/mutuals-service.js";
import calendarServicePlugin from "./plugins/calendar-service.js";
import geocodingServicePlugin from "./plugins/geocoding-service.js";
import weatherServicePlugin from "./plugins/weather-service.js";
import flightServicePlugin from "./plugins/flight-service.js";
import imageProcessingServicePlugin from "./plugins/image-processing-service.js";
import photoServicePlugin from "./plugins/photo-service.js";
import pushServicePlugin from "./plugins/push-service.js";
import paymentServicePlugin from "./plugins/payment-service.js";
import balanceServicePlugin from "./plugins/balance-service.js";
import adminServicePlugin from "./plugins/admin-service.js";
import moderationServicePlugin from "./plugins/moderation-service.js";
import userServicePlugin from "./plugins/user-service.js";
import photoCacheServicePlugin from "./plugins/photo-cache-service.js";
import placeCacheServicePlugin from "./plugins/place-cache-service.js";
import queueWorkersPlugin from "./queues/index.js";

// Middleware
import { errorHandler } from "./middleware/error.middleware.js";

// Routes
import { healthRoutes } from "./routes/health.routes.js";
import { authRoutes } from "./routes/auth.routes.js";
import { tripRoutes } from "./routes/trip.routes.js";
import { eventRoutes } from "./routes/event.routes.js";
import { accommodationRoutes } from "./routes/accommodation.routes.js";
import { memberTravelRoutes } from "./routes/member-travel.routes.js";
import { savedPlaceRoutes } from "./routes/saved-place.routes.js";
import { invitationRoutes } from "./routes/invitation.routes.js";
import { guestMemberRoutes } from "./routes/guest-member.routes.js";
import { messageRoutes } from "./routes/message.routes.js";
import { notificationRoutes } from "./routes/notification.routes.js";
import { mutualsRoutes } from "./routes/mutuals.routes.js";
import { userRoutes } from "./routes/user.routes.js";
import { calendarRoutes } from "./routes/calendar.routes.js";
import { weatherRoutes } from "./routes/weather.routes.js";
import { flightRoutes } from "./routes/flight.routes.js";
import { photoRoutes } from "./routes/photo.routes.js";
import { pushRoutes } from "./routes/push.routes.js";
import { paymentRoutes } from "./routes/payment.routes.js";
import { balanceRoutes } from "./routes/balance.routes.js";
import { adminRoutes } from "./routes/admin.routes.js";
import { moderationRoutes } from "./routes/moderation.routes.js";
import { locationRoutes } from "./routes/location.routes.js";

// Config
import { env } from "./config/env.js";
import { mcpOAuthOptions, registerMcpOAuth } from "./mcp/oauth.js";
import { registerMcpOAuthInteraction } from "./mcp/oauth-interaction.js";
import { registerMcpServer } from "./mcp/server.js";
import { registerMcpApprovalRoutes } from "./mcp/approvals.js";
import { registerMcpReviewerRoutes } from "./mcp/reviewer-routes.js";
import { createReviewerDatabaseRuntime } from "./mcp/reviewer-runtime.js";
import { parseReviewerConfig } from "./mcp/reviewer-config.js";

// Import types to ensure module augmentations are loaded
import "./types/index.js";

export interface BuildAppOptions {
  /** Fastify server options (logger, etc.) */
  fastify?: FastifyServerOptions;
  /** Disable @fastify/under-pressure health monitoring (useful in tests) */
  disableUnderPressure?: boolean;
}

/**
 * Build and configure a Fastify application instance
 * Used by both the production server and test helpers
 */
export async function buildApp(
  opts: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    ...opts.fastify,
    trustProxy: env.TRUST_PROXY ?? false,
    // Google Places photo resource names (places/{id}/photos/{ref}) are ~350-500
    // chars, exceeding find-my-way's default 100-char param limit. Without this,
    // every /locations/photos/:photoRef request fails with FST_ERR_MAX_PARAM_LENGTH (414).
    // Router options belong under `routerOptions`; the top-level form is
    // deprecated in Fastify 5 and removed in Fastify 6 (FSTDEP022).
    routerOptions: {
      maxParamLength: 2000,
      ...opts.fastify?.routerOptions,
    },
    ajv: {
      customOptions: {
        useDefaults: true,
      },
    },
  });

  // Set Zod validator and serializer compilers
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Register config plugin (must be first - other plugins depend on it)
  await app.register(configPlugin);
  // Reviewer settings are deliberately parsed as an optional feature config.
  // Invalid reviewer-only values disable that account without affecting the
  // application database, ordinary auth/SMS, or the general MCP endpoint.
  app.decorate("mcpReviewerConfig", parseReviewerConfig({
    passwordHash: app.config.MCP_REVIEWER_PASSWORD_HASH,
    databaseUrl: app.config.MCP_REVIEWER_DATABASE_URL,
    migrationUrl: app.config.MCP_REVIEWER_MIGRATION_URL,
    liveDatabaseUrl: app.config.DATABASE_URL,
    oauthClientId: app.config.MCP_REVIEWER_OAUTH_CLIENT_ID,
    oauthRedirectUri: app.config.MCP_REVIEWER_OAUTH_REDIRECT_URI,
    reviewPhones: app.config.REVIEW_PHONES,
    nodeEnv: app.config.NODE_ENV,
  }));

  // Register database plugin
  await app.register(databasePlugin);

  // Keep the isolated database runtime available for retention cleanup even
  // when reviewer login is disabled. Every OAuth, MCP and browser entry point
  // still requires the separately validated `mcpReviewerConfig.enabled`.
  // A missing, stale, or inaccessible optional database must not affect the
  // ordinary API or MCP server.
  if (app.config.MCP_REVIEWER_DATABASE_URL.trim()) {
    const reviewerRuntime = await createReviewerDatabaseRuntime(app.config.MCP_REVIEWER_DATABASE_URL);
    app.decorate("mcpReviewerRuntime", reviewerRuntime);
    app.addHook("onClose", async () => reviewerRuntime.close());
    if (!reviewerRuntime.available) {
      app.log.warn({ reason: reviewerRuntime.reason }, "MCP reviewer data is unavailable");
    }
  }

  // Register queue plugin (pg-boss)
  await app.register(queuePlugin);

  // Register CORS
  const frontendOrigins = app.config.FRONTEND_URL.split(",").map((s) =>
    s.trim(),
  );
  await app.register(cors, {
    origin: [
      ...frontendOrigins,
      "capacitor://localhost", // bundled Capacitor WebView
      "http://localhost", // dev live reload
      "http://10.0.2.2:3000", // Android emulator accessing dev server
    ],
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Journiful-Approval"],
    exposedHeaders: ["X-Total-Count"],
    maxAge: 86400, // 24 hours
  });

  // Register helmet (security headers)
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    strictTransportSecurity: {
      maxAge: 31536000, // 1 year
      includeSubDomains: true,
    },
    crossOriginResourcePolicy: { policy: "cross-origin" },
    hidePoweredBy: true,
  });

  // Register cookie plugin (must be before JWT)
  await app.register(cookie);

  // Register JWT plugin
  await app.register(jwt, {
    secret: app.config.JWT_SECRET,
    sign: {
      expiresIn: "7d",
      algorithm: "HS256",
    },
    verify: {
      algorithms: ["HS256"],
    },
    cookie: {
      cookieName: "auth_token",
      signed: false,
    },
  });

  // Register rate limit plugin with PostgreSQL-backed store
  // Global limit is a safety net against abuse — per-route limits handle
  // fine-grained limits (see defaultRateLimitConfig / writeRateLimitConfig)
  // and every one of them is registered as route `config.rateLimit`, which is
  // the form that applies while `global` is true. It has to be: the global
  // hook below runs at `onRequest` and marks the request as limited before any
  // `preHandler` could, so a `fastify.rateLimit(...)` preHandler never fires.
  // A single trip page load fires ~15 parallel requests, so the global limit
  // must be high enough to not punish normal browsing.
  const PgRateLimitStore = createPgRateLimitStoreClass(app.db);
  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: "1 minute",
    keyGenerator: (request) =>
      (request as typeof request & { user?: { sub: string } }).user?.sub ||
      request.ip,
    // The keys that skip every limiter. The rule — loopback when no proxy is
    // trusted, plus the suite's own phone numbers while the fixed dev code is
    // on — is stated once in `rateLimitAllowList`, where it is tested; this is
    // only the wiring. @fastify/rate-limit compares the list against each
    // limiter's key rather than `request.ip`, so a loopback entry can only
    // match an address-keyed limiter and a phone entry only a phone-keyed one.
    allowList: rateLimitAllowList(env),
    skipOnError: false,
    store: PgRateLimitStore,
  });

  // Register multipart plugin (for file uploads)
  await app.register(multipart, {
    limits: {
      fileSize: app.config.MAX_FILE_SIZE,
      files: 5,
      fieldNameSize: 100,
      fields: 10,
      headerPairs: 2000,
    },
    throwFileSizeLimit: true,
  });

  // Register static file serving for local storage mode
  // S3 mode registers its own redirect route in the upload-service plugin
  if (env.STORAGE_PROVIDER !== "s3") {
    await app.register(fastifyStatic, {
      root: resolve(import.meta.dirname, "..", app.config.UPLOAD_DIR),
      prefix: "/uploads/",
      decorateReply: false,
    });
  }

  // Register under-pressure (health monitoring) — skip in test environments
  // to avoid spurious 503s from event loop delays during DB setup/teardown
  if (!opts.disableUnderPressure) {
    await app.register(underPressure, {
      maxEventLoopDelay: 1000,
      maxHeapUsedBytes: 1_000_000_000,
      maxRssBytes: 1_500_000_000,
      retryAfter: 50,
    });
  }

  // Register service plugins
  await app.register(smsServicePlugin);
  await app.register(geocodingServicePlugin);
  await app.register(verificationServicePlugin);
  await app.register(healthServicePlugin);
  await app.register(permissionsServicePlugin);
  await app.register(authServicePlugin);
  await app.register(eventServicePlugin);
  await app.register(accommodationServicePlugin);
  await app.register(memberTravelServicePlugin);
  await app.register(savedPlaceServicePlugin);
  await app.register(uploadServicePlugin);
  await app.register(notificationServicePlugin);
  // Must follow notification-service: trip-service declares it as a dependency
  // and Fastify checks `dependencies` synchronously at registration.
  await app.register(tripServicePlugin);
  await app.register(mutualsServicePlugin);
  await app.register(invitationServicePlugin);
  await app.register(guestMemberServicePlugin);
  await app.register(messageServicePlugin);
  await app.register(calendarServicePlugin);
  await app.register(weatherServicePlugin);
  await app.register(flightServicePlugin);
  await app.register(imageProcessingServicePlugin);
  await app.register(photoServicePlugin);
  await app.register(pushServicePlugin);
  await app.register(paymentServicePlugin);
  await app.register(balanceServicePlugin);
  await app.register(adminServicePlugin);
  await app.register(moderationServicePlugin);
  await app.register(userServicePlugin);
  await app.register(photoCacheServicePlugin);
  await app.register(placeCacheServicePlugin);
  await app.register(queueWorkersPlugin);

  // Register Swagger/OpenAPI documentation (non-production only)
  if (app.config.NODE_ENV !== "production") {
    await app.register(swaggerPlugin);
  }

  // Register error handler
  app.setErrorHandler(errorHandler);

  // Register routes
  await app.register(healthRoutes, { prefix: "/api/health" });
  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(tripRoutes, { prefix: "/api/trips" });
  await app.register(eventRoutes, { prefix: "/api" });
  await app.register(accommodationRoutes, { prefix: "/api" });
  await app.register(memberTravelRoutes, { prefix: "/api" });
  await app.register(savedPlaceRoutes, { prefix: "/api" });
  await app.register(invitationRoutes, { prefix: "/api" });
  await app.register(guestMemberRoutes, { prefix: "/api" });
  await app.register(messageRoutes, { prefix: "/api" });
  await app.register(notificationRoutes, { prefix: "/api" });
  await app.register(mutualsRoutes, { prefix: "/api" });
  await app.register(userRoutes, { prefix: "/api/users" });
  await app.register(calendarRoutes, { prefix: "/api" });
  await app.register(weatherRoutes, { prefix: "/api" });
  await app.register(flightRoutes, { prefix: "/api" });
  await app.register(photoRoutes, { prefix: "/api/trips/:id/photos" });
  await app.register(pushRoutes, { prefix: "/api" });
  await app.register(paymentRoutes, { prefix: "/api" });
  await app.register(balanceRoutes, { prefix: "/api" });
  await app.register(adminRoutes, { prefix: "/api/admin" });
  await app.register(moderationRoutes, { prefix: "/api" });
  await app.register(locationRoutes, { prefix: "/api/locations" });

  if (app.config.MCP_ENABLED) {
    await registerMcpApprovalRoutes(app);
    const oauth = registerMcpOAuth(app, mcpOAuthOptions(app.config));
    await registerMcpReviewerRoutes(app);
    await registerMcpOAuthInteraction(app, oauth);
    await registerMcpServer(app, oauth);
  }

  // Not-found handler for unmatched routes
  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      success: false,
      error: {
        code: "NOT_FOUND",
        message: `Route ${request.method} ${request.url} not found`,
      },
      requestId: request.id,
    });
  });

  return app;
}
