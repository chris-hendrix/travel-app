import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import * as schema from "@/db/schema/index.js";
import * as relations from "@/db/schema/relations.js";
import { env } from "@/config/env.js";
import { createIsolatedPool, pool as livePool } from "@/config/database.js";
import { readSchemaState, type SchemaState } from "@/lib/schema-state.js";
import type { AppDatabase } from "@/types/index.js";
import { TripService } from "@/services/trip.service.js";
import { EventService } from "@/services/event.service.js";
import { AccommodationService } from "@/services/accommodation.service.js";
import { MemberTravelService } from "@/services/member-travel.service.js";
import { SavedPlaceService } from "@/services/saved-place.service.js";
import { PermissionsService } from "@/services/permissions.service.js";
import { MutualsService } from "@/services/mutuals.service.js";
import { PlaceCacheService } from "@/services/place-cache.service.js";
import { InvitationService } from "@/services/invitation.service.js";
import { NotificationService } from "@/services/notification.service.js";
import { FlightService } from "@/services/flight.service.js";
import type { ISMSService } from "@/services/sms.service.js";
import type { PgBoss } from "pg-boss";
import { primaryOrigin } from "@/config/env.js";
import type { IGeocodingService } from "@/services/geocoding.service.js";
import type { INotificationService } from "@/services/notification.service.js";
import type { IUploadService } from "@/services/upload.service.js";

const REVIEWER_MARKER = "journiful-mcp-reviewer-v1";
const REVIEWER_DB_POOL_SIZE = 4;

export interface ReviewerExternalEffects {
  notificationAttempts: number;
  storageAttempts: number;
  placeProviderCalls: number;
  smsAttempts: number;
  localQueueStubCalls: number;
}

export interface ReviewerServices {
  permissionsService: PermissionsService;
  tripService: TripService;
  eventService: EventService;
  accommodationService: AccommodationService;
  memberTravelService: MemberTravelService;
  savedPlaceService: SavedPlaceService;
  mutualsService: MutualsService;
  placeCache: PlaceCacheService;
  invitationService: InvitationService;
  flightService: FlightService;
  externalEffects: ReviewerExternalEffects;
}

/**
 * Construct the existing domain services against the supplied database with
 * deterministic provider stubs. The reviewer runtime never receives live
 * notification, geocoding, or object-storage clients.
 */
export function createReviewerServices(database: AppDatabase): ReviewerServices {
  const externalEffects: ReviewerExternalEffects = {
    notificationAttempts: 0,
    storageAttempts: 0,
    placeProviderCalls: 0,
    smsAttempts: 0,
    localQueueStubCalls: 0,
  };
  const permissionsService = new PermissionsService(database);
  const geocodingService: IGeocodingService = {
    async geocode(query) {
      const key = query.toLowerCase();
      if (key.includes("portland")) {
        return { lat: 43.6591, lon: -70.2568, displayName: "Portland, Maine" };
      }
      if (key.includes("boston")) {
        return { lat: 42.3601, lon: -71.0589, displayName: "Boston, Massachusetts" };
      }
      return null;
    },
    async getTimezone(query) {
      return query.toLowerCase().includes("portland") ? "America/New_York" : null;
    },
    async getTimezoneByCoords() {
      return "America/New_York";
    },
  };
  const notificationService = {
    async notifyTripMembers() {
      externalEffects.notificationAttempts += 1;
    },
  } as unknown as INotificationService;
  const uploadService = {
    async uploadImage() {
      externalEffects.storageAttempts += 1;
      throw new Error("Reviewer demo storage cannot upload files.");
    },
    async deleteImage() {
      externalEffects.storageAttempts += 1;
    },
    async validateImage() {
      externalEffects.storageAttempts += 1;
      throw new Error("Reviewer demo storage cannot upload files.");
    },
  } as unknown as IUploadService;
  const invitationNotifications = new NotificationService(database);
  const noSms: ISMSService = {
    async sendMessage() {
      externalEffects.smsAttempts += 1;
      throw new Error("Reviewer demo cannot send SMS.");
    },
  };
  const offlineQueue = {
    async insert() {
      externalEffects.localQueueStubCalls += 1;
      return [];
    },
  } as unknown as PgBoss;

  return {
    permissionsService,
    tripService: new TripService(
      database,
      permissionsService,
      geocodingService,
      notificationService,
      uploadService,
    ),
    eventService: new EventService(database, permissionsService),
    accommodationService: new AccommodationService(database, permissionsService),
    memberTravelService: new MemberTravelService(database, permissionsService),
    savedPlaceService: new SavedPlaceService(database, permissionsService),
    mutualsService: new MutualsService(database, permissionsService),
    placeCache: new PlaceCacheService(database, async () => {
      externalEffects.placeProviderCalls += 1;
      return null;
    }),
    invitationService: new InvitationService(
      database,
      permissionsService,
      noSms,
      invitationNotifications,
      undefined,
      offlineQueue,
      primaryOrigin(env.FRONTEND_URL),
    ),
    flightService: new FlightService(database, null),
    externalEffects,
  };
}

export interface ReviewerDatabaseIdentity {
  host: string;
  port: string;
  database: string;
}

export interface ReviewerStorageFacts {
  configured: boolean;
  liveDatabase: string;
  liveUser: string;
  reviewerDatabase: string;
  reviewerUser: string;
  reviewerIsPrivileged: boolean;
  reviewerCanConnectToLive: boolean;
  marker: string | null;
  schemaState: SchemaState;
}

export type ReviewerStorageDecision =
  | { available: true }
  | {
      available: false;
      reason:
        | "not-configured"
        | "invalid-database-url"
        | "database-collision"
        | "same-database-role"
        | "privileged-role"
        | "live-database-access"
        | "marker-missing"
        | "marker-invalid"
        | "schema-behind"
        | "schema-unknown"
        | "database-unavailable";
    };

export interface ReviewerDatabaseRuntime {
  available: boolean;
  reason?: Extract<ReviewerStorageDecision, { available: false }>["reason"];
  db?: AppDatabase;
  services?: ReviewerServices;
  close(): Promise<void>;
}

declare module "fastify" {
  interface FastifyInstance {
    mcpReviewerRuntime?: ReviewerDatabaseRuntime;
  }
}

/** Normalize a Postgres URL to the server and database it identifies. */
export function reviewerDatabaseIdentity(value: string): ReviewerDatabaseIdentity | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") return null;
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, "")).replace(/\/$/, "");
    if (!parsed.hostname || !database) return null;
    return {
      host: parsed.hostname.toLowerCase(),
      port: parsed.port || "5432",
      database,
    };
  } catch {
    return null;
  }
}

/** Pure policy check used before exposing reviewer storage to request handlers. */
export function classifyReviewerStorage(facts: ReviewerStorageFacts): ReviewerStorageDecision {
  if (!facts.configured) return { available: false, reason: "not-configured" };
  if (facts.liveDatabase === facts.reviewerDatabase) {
    return { available: false, reason: "database-collision" };
  }
  if (facts.liveUser === facts.reviewerUser) {
    return { available: false, reason: "same-database-role" };
  }
  if (facts.reviewerIsPrivileged) return { available: false, reason: "privileged-role" };
  if (facts.reviewerCanConnectToLive) {
    return { available: false, reason: "live-database-access" };
  }
  if (facts.marker === null) return { available: false, reason: "marker-missing" };
  if (facts.marker !== REVIEWER_MARKER) return { available: false, reason: "marker-invalid" };
  if (facts.schemaState === "behind") return { available: false, reason: "schema-behind" };
  if (facts.schemaState === "unknown") return { available: false, reason: "schema-unknown" };
  return { available: true };
}

/**
 * Build a lazily configured, low-privilege connection for reviewer data.
 * Invalid optional configuration is intentionally local to this feature and
 * cannot prevent ordinary API, SMS or MCP startup.
 */
export async function createReviewerDatabaseRuntime(
  reviewerUrl = env.MCP_REVIEWER_DATABASE_URL,
  applicationPool: Pool = livePool,
): Promise<ReviewerDatabaseRuntime> {
  if (!reviewerUrl.trim()) return unavailable("not-configured");
  const reviewerUrlIdentity = reviewerDatabaseIdentity(reviewerUrl);
  const liveUrlIdentity = reviewerDatabaseIdentity(env.DATABASE_URL);
  if (!reviewerUrlIdentity) return unavailable("invalid-database-url");
  if (
    liveUrlIdentity &&
    reviewerUrlIdentity.host === liveUrlIdentity.host &&
    reviewerUrlIdentity.port === liveUrlIdentity.port &&
    reviewerUrlIdentity.database === liveUrlIdentity.database
  ) {
    return unavailable("database-collision");
  }

  const reviewerPool = createIsolatedPool(
    reviewerUrl,
    "journiful-mcp-reviewer",
    REVIEWER_DB_POOL_SIZE,
  );

  try {
    const liveIdentityResult = await applicationPool.query<{ database: string; username: string }>(
      "SELECT current_database() AS database, current_user AS username",
    );
    const liveIdentity = liveIdentityResult.rows[0];
    if (!liveIdentity) {
      await reviewerPool.end();
      return unavailable("database-unavailable");
    }
    const reviewerIdentityResult = await reviewerPool.query<{
      database: string;
      username: string;
      privileged: boolean;
      can_connect_live: boolean;
    }>(
      `SELECT current_database() AS database,
              current_user AS username,
              (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls
                 FROM pg_roles WHERE rolname = current_user)
                OR pg_get_userbyid((SELECT datdba FROM pg_database WHERE datname = current_database())) = current_user
                OR has_database_privilege(current_user, current_database(), 'CREATE')
                OR has_schema_privilege(current_user, 'public', 'CREATE') AS privileged,
              COALESCE((SELECT has_database_privilege(current_user, datname, 'CONNECT')
                          FROM pg_database WHERE datname = $1), false) AS can_connect_live`,
      [liveIdentity.database],
    );

    const reviewerIdentity = reviewerIdentityResult.rows[0];
    if (!liveIdentity || !reviewerIdentity) {
      await reviewerPool.end();
      return unavailable("database-unavailable");
    }
    if (reviewerIdentity.database === liveIdentity.database) {
      await reviewerPool.end();
      return unavailable("database-collision");
    }

    let marker: string | null = null;
    try {
      const markerResult = await reviewerPool.query<{ marker: string }>(
        "SELECT marker FROM mcp_reviewer_metadata WHERE id = 'reviewer'",
      );
      marker = markerResult.rows[0]?.marker ?? null;
    } catch {
      // Missing table means the explicit reviewer migration has not completed.
    }

    const schemaState = await readSchemaState(async () => {
      const result = await reviewerPool.query<{ newest: string | null }>(
        "SELECT max(created_at)::text AS newest FROM drizzle.__drizzle_migrations",
      );
      const newest = result.rows[0]?.newest;
      return newest === null || newest === undefined ? null : Number(newest);
    });
    const decision = classifyReviewerStorage({
      configured: true,
      liveDatabase: liveIdentity.database,
      liveUser: liveIdentity.username,
      reviewerDatabase: reviewerIdentity.database,
      reviewerUser: reviewerIdentity.username,
      reviewerIsPrivileged: reviewerIdentity.privileged,
      reviewerCanConnectToLive: reviewerIdentity.can_connect_live,
      marker,
      schemaState,
    });
    if (!decision.available) {
      await reviewerPool.end();
      return unavailable(decision.reason);
    }

    const database = drizzle(reviewerPool, { schema: { ...schema, ...relations } });
    return {
      available: true,
      db: database,
      services: createReviewerServices(database),
      close: () => reviewerPool.end(),
    };
  } catch {
    await reviewerPool.end().catch(() => undefined);
    return unavailable("database-unavailable");
  }
}

function unavailable(
  reason: Extract<ReviewerStorageDecision, { available: false }>["reason"],
): ReviewerDatabaseRuntime {
  return { available: false, reason, close: async () => undefined };
}
