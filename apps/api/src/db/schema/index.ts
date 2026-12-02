import { sql } from "drizzle-orm";
import type { AdapterPayload } from "oidc-provider";
import {
  type AnyPgColumn,
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  index,
  date,
  boolean,
  pgEnum,
  unique,
  uniqueIndex,
  primaryKey,
  jsonb,
  integer,
  doublePrecision,
  check,
} from "drizzle-orm/pg-core";
import type {
  LinkItem,
  CachedPlaceDetails,
} from "@journiful/shared/types";
import { TRANSPORT_MODES } from "@journiful/shared/utils";

// Users table
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The account *is* the phone number, so deletion cannot blank it: the row
    // is kept (payments/members reference it) and the number is moved to a
    // `deleted:<uuid>` tombstone, which releases the number for a new signup.
    // The tombstone is 44 characters, hence 64 rather than the old 20.
    phoneNumber: varchar("phone_number", { length: 64 }).notNull().unique(),
    displayName: varchar("display_name", { length: 50 }).notNull(),
    profilePhotoUrl: text("profile_photo_url"),
    handles: jsonb("handles").$type<Record<string, string>>(),
    timezone: varchar("timezone", { length: 100 }),
    temperatureUnit: varchar("temperature_unit", { length: 10 }).default(
      "celsius",
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    calendarToken: uuid("calendar_token").unique(),
    smsConsentAt: timestamp("sms_consent_at", { withTimezone: true }),
    smsConsentVersion: varchar("sms_consent_version", { length: 20 }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    role: varchar("role", { length: 20 }).notNull().default("user"),
    status: varchar("status", { length: 20 }).notNull().default("active"),
    // Soft delete: the row survives because payments/members reference it, so
    // the flag is what marks it as a tombstone. Every authenticated read
    // filters on it being NULL.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [index("users_phone_number_idx").on(table.phoneNumber)],
);

// Inferred types for users table
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export const mcpOAuthRecords = pgTable(
  "mcp_oauth_records",
  {
    issuer: text("issuer").notNull(),
    model: text("model").notNull(),
    key: text("key").notNull(),
    payload: jsonb("payload").$type<AdapterPayload>().notNull(),
    uid: text("uid"),
    userCode: text("user_code"),
    grantId: text("grant_id"),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    reviewerRevision: varchar("reviewer_revision", { length: 64 }),
  },
  (table) => [
    primaryKey({ columns: [table.issuer, table.model, table.key] }),
    index("mcp_oauth_records_uid_idx").on(table.issuer, table.model, table.uid),
    index("mcp_oauth_records_user_code_idx").on(
      table.issuer,
      table.model,
      table.userCode,
    ),
    index("mcp_oauth_records_grant_id_idx").on(table.issuer, table.grantId),
    index("mcp_oauth_records_user_id_idx").on(table.issuer, table.userId),
    index("mcp_oauth_records_expires_at_idx").on(table.expiresAt),
  ],
);

/**
 * Explicit marker written only by reviewer-database provisioning. The live app
 * database may have this table after migration but must never receive the row.
 */
export const mcpReviewerMetadata = pgTable("mcp_reviewer_metadata", {
  id: varchar("id", { length: 32 }).primaryKey(),
  marker: varchar("marker", { length: 64 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const mcpOAuthBrowserStates = pgTable(
  "mcp_oauth_browser_states",
  {
    uid: text("uid").primaryKey(),
    csrf: text("csrf").notNull(),
    phoneNumber: varchar("phone_number", { length: 20 }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    reviewerRevision: varchar("reviewer_revision", { length: 64 }),
    returnPath: varchar("return_path", { length: 512 }),
  },
  (table) => [
    index("mcp_oauth_browser_states_expires_at_idx").on(table.expiresAt),
  ],
);

export const mcpWriteProposals = pgTable(
  "mcp_write_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorId: uuid("actor_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tripId: uuid("trip_id").notNull(),
    kind: varchar("kind", { length: 32 }).notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: varchar("status", { length: 16 }).notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    outcome: jsonb("outcome").$type<Record<string, unknown>>(),
    oauthGrantId: text("oauth_grant_id"),
    reviewerRevision: varchar("reviewer_revision", { length: 64 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("mcp_write_proposals_actor_idx").on(table.actorId, table.createdAt),
    index("mcp_write_proposals_expiry_idx").on(table.expiresAt),
    check("mcp_write_proposals_kind_check", sql`${table.kind} IN ('cancel_trip', 'import_event', 'import_stay', 'import_travel', 'invite')`),
    check("mcp_write_proposals_status_check", sql`${table.status} IN ('pending', 'approved', 'declined', 'applying', 'completed', 'expired')`),
  ],
);

// RSVP status enum
export const rsvpStatusEnum = pgEnum("rsvp_status", [
  "going",
  "not_going",
  "maybe",
  "no_response",
]);

// Event type enum
export const eventTypeEnum = pgEnum("event_type", [
  "travel",
  "food_and_drink",
  "arts_and_entertainment",
  "outdoors",
  "nightlife",
  "wellness",
  "shopping",
  "lodging",
  "misc",
]);

// Member travel type enum
export const memberTravelTypeEnum = pgEnum("member_travel_type", [
  "arrival",
  "departure",
]);

// Member travel transport mode enum
//
// The six ways a leg can be taken, read from the one declaration
// (`TRANSPORT_MODES`, `shared/utils/travel.ts`) that the request schemas'
// `z.enum` is built from too — so the column's type, the wire's type and
// the client's type cannot drift into three lists.
export const memberTravelTransportModeEnum = pgEnum(
  "member_travel_transport_mode",
  TRANSPORT_MODES,
);

// Invitation status enum
export const invitationStatusEnum = pgEnum("invitation_status", [
  "pending",
  "accepted",
  "declined",
  "failed",
]);

// Trips table
export const trips = pgTable(
  "trips",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: varchar("name", { length: 100 }).notNull(),
    destination: text("destination").notNull(),
    destinationLat: doublePrecision("destination_lat"),
    destinationLon: doublePrecision("destination_lon"),
    placeName: text("place_name"),
    placeAddress: text("place_address"),
    placeProvider: text("place_provider"),
    placeId: text("place_id"),
    startDate: date("start_date"),
    endDate: date("end_date"),
    preferredTimezone: varchar("preferred_timezone", { length: 100 }).notNull(),
    description: text("description"),
    coverImageUrl: text("cover_image_url"),
    themeId: varchar("theme_id", { length: 50 }),
    themeFont: varchar("theme_font", { length: 30 }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    allowMembersToAddEvents: boolean("allow_members_to_add_events")
      .notNull()
      .default(false),
    showAllMembers: boolean("show_all_members").notNull().default(false),
    cancelled: boolean("cancelled").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("trips_created_by_idx").on(table.createdBy)],
);

// Inferred types for trips table
export type Trip = typeof trips.$inferSelect;
export type NewTrip = typeof trips.$inferInsert;

// Members table (trip membership and RSVP status)
export const members = pgTable(
  "members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    guestDisplayName: varchar("guest_display_name", { length: 50 }),
    // Same class as `invitations.invitee_phone`: a phone that originates in
    // `users.phone_number`, which deletion can leave as a 44-character
    // `deleted:<uuid>` tombstone. Sized with that column (64) rather than the
    // old 20 so a guest row and the invitation it came from can hold the same
    // value — a column narrower than its source turns a copy into Postgres
    // 22001 mid-transaction.
    guestPhone: varchar("guest_phone", { length: 64 }),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    status: rsvpStatusEnum("status").notNull().default("no_response"),
    isOrganizer: boolean("is_organizer").notNull().default(false),
    sharePhone: boolean("share_phone").notNull().default(false),
    calendarExcluded: boolean("calendar_excluded").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("members_trip_id_idx").on(table.tripId),
    index("members_user_id_idx").on(table.userId),
    uniqueIndex("members_trip_user_unique")
      .on(table.tripId, table.userId)
      .where(sql`user_id IS NOT NULL`),
    uniqueIndex("members_trip_guest_phone_unique")
      .on(table.tripId, table.guestPhone)
      .where(sql`guest_phone IS NOT NULL`),
    index("members_trip_id_is_organizer_idx").on(
      table.tripId,
      table.isOrganizer,
    ),
  ],
);

// Inferred types for members table
export type Member = typeof members.$inferSelect;
export type NewMember = typeof members.$inferInsert;

// Invitations table
export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    inviterId: uuid("inviter_id")
      .notNull()
      .references(() => users.id),
    // A copy of the invitee's `users.phone_number`, written verbatim, so it is
    // as wide as that column (64): a `deleted:<uuid>` tombstone is 44
    // characters, and a narrower column raises Postgres 22001 mid-transaction
    // — which aborts the batch, not just the one invitation.
    inviteePhone: varchar("invitee_phone", { length: 64 }).notNull(),
    status: invitationStatusEnum("status").notNull().default("pending"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("invitations_trip_id_idx").on(table.tripId),
    index("invitations_invitee_phone_idx").on(table.inviteePhone),
    unique("invitations_trip_phone_unique").on(
      table.tripId,
      table.inviteePhone,
    ),
  ],
);

// Inferred types for invitations table
export type Invitation = typeof invitations.$inferSelect;
export type NewInvitation = typeof invitations.$inferInsert;

// Events table
export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    eventType: eventTypeEnum("event_type").notNull(),
    location: text("location"),
    locationLat: doublePrecision("location_lat"),
    locationLon: doublePrecision("location_lon"),
    placeProvider: text("place_provider"),
    placeId: text("place_id"),
    placeName: text("place_name"),
    placeAddress: text("place_address"),
    startTime: timestamp("start_time", { withTimezone: true }).notNull(),
    endTime: timestamp("end_time", { withTimezone: true }),
    allDay: boolean("all_day").notNull().default(false),
    links: jsonb("links").$type<LinkItem[]>(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: uuid("deleted_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("events_trip_id_idx").on(table.tripId),
    index("events_created_by_idx").on(table.createdBy),
    index("events_start_time_idx").on(table.startTime),
    index("events_deleted_at_idx").on(table.deletedAt),
    index("events_trip_id_deleted_at_idx").on(table.tripId, table.deletedAt),
    index("events_trip_id_not_deleted_idx")
      .on(table.tripId)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

// Inferred types for events table
export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;

// Accommodations table
export const accommodations = pgTable(
  "accommodations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    name: varchar("name", { length: 255 }).notNull(),
    address: text("address"),
    addressLat: doublePrecision("address_lat"),
    addressLon: doublePrecision("address_lon"),
    placeProvider: text("place_provider"),
    placeId: text("place_id"),
    placeName: text("place_name"),
    placeAddress: text("place_address"),
    description: text("description"),
    checkIn: timestamp("check_in", { withTimezone: true }),
    checkOut: timestamp("check_out", { withTimezone: true }),
    links: jsonb("links").$type<LinkItem[]>(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: uuid("deleted_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("accommodations_trip_id_idx").on(table.tripId),
    index("accommodations_created_by_idx").on(table.createdBy),
    index("accommodations_check_in_idx").on(table.checkIn),
    index("accommodations_deleted_at_idx").on(table.deletedAt),
    index("accommodations_trip_id_deleted_at_idx").on(
      table.tripId,
      table.deletedAt,
    ),
    index("accommodations_trip_id_not_deleted_idx")
      .on(table.tripId)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

// Inferred types for accommodations table
export type Accommodation = typeof accommodations.$inferSelect;
export type NewAccommodation = typeof accommodations.$inferInsert;

// Saved places table — member-saved spots per trip (typed place or Google
// place pair), pinnable. Partial unique on (trip, member, place_id) so a
// member cannot save the same Google place twice, while typed places
// (place_id NULL) stay unrestricted.
export const savedPlaces = pgTable(
  "saved_places",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    name: varchar("name", { length: 255 }).notNull(),
    address: text("address"),
    placeProvider: text("place_provider"),
    placeId: text("place_id"),
    placeType: eventTypeEnum("place_type").notNull().default("misc"),
    notes: text("notes"),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }),
    pinnedBy: uuid("pinned_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("saved_places_trip_id_idx").on(table.tripId),
    index("saved_places_created_by_idx").on(table.createdBy),
    index("saved_places_trip_id_pinned_at_idx").on(
      table.tripId,
      table.pinnedAt,
    ),
    uniqueIndex("saved_places_member_place_unique")
      .on(table.tripId, table.createdBy, table.placeId)
      .where(sql`${table.placeId} IS NOT NULL`),
  ],
);

// Inferred types for saved_places table
export type SavedPlace = typeof savedPlaces.$inferSelect;
export type NewSavedPlace = typeof savedPlaces.$inferInsert;

// Place cache table — versioned normalized snapshot of provider place
// details, keyed (provider, place_id) with a 30-day TTL-on-read. No foreign
// key from the entity columns: the two sides have different lifetimes (a
// durable id vs a 30-day cache), so an FK would force either
// ON DELETE SET NULL (erasing the durable id on purge) or ON DELETE
// RESTRICT (blocking the purge).
export const placeCache = pgTable(
  "place_cache",
  {
    provider: text("provider").notNull(),
    placeId: text("place_id").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    details: jsonb("details").$type<CachedPlaceDetails>().notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.provider, table.placeId] }),
    index("place_cache_fetched_at_idx").on(table.fetchedAt),
  ],
);

// Inferred types for place_cache table
export type PlaceCache = typeof placeCache.$inferSelect;
export type NewPlaceCache = typeof placeCache.$inferInsert;

// Member travel table
export const memberTravel = pgTable(
  "member_travel",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    travelType: memberTravelTypeEnum("travel_type").notNull(),
    // How the leg is taken. Per direction, on the row: flying in and
    // taking the train home is two rows, one call each, so a member-level
    // mode could not express it. NOT NULL with a default because there is
    // no "unknown" anyone should have to render, and the default is what
    // files every leg written before this column — plus any client that
    // sends no mode — as the flight it was assumed to be.
    transportMode: memberTravelTransportModeEnum("transport_mode")
      .notNull()
      .default("flight"),
    departureLocation: text("departure_location"),
    departureTime: timestamp("departure_time", { withTimezone: true }),
    arrivalLocation: text("arrival_location"),
    arrivalTime: timestamp("arrival_time", { withTimezone: true }),
    details: text("details"),
    flightNumber: text("flight_number"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: uuid("deleted_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("member_travel_trip_id_idx").on(table.tripId),
    index("member_travel_member_id_idx").on(table.memberId),
    index("member_travel_arrival_time_idx").on(table.arrivalTime),
    index("member_travel_departure_time_idx").on(table.departureTime),
    index("member_travel_deleted_at_idx").on(table.deletedAt),
    index("member_travel_member_id_deleted_at_idx").on(
      table.memberId,
      table.deletedAt,
    ),
    index("member_travel_trip_id_deleted_at_idx").on(
      table.tripId,
      table.deletedAt,
    ),
    index("member_travel_trip_id_not_deleted_idx")
      .on(table.tripId)
      .where(sql`${table.deletedAt} IS NULL`),
    // One live row per member and direction — the feature's identity, and
    // the backstop for the read-then-write the create path cannot make
    // atomic on its own. Partial on `deleted_at IS NULL` so a soft-deleted
    // row never blocks the replacement the member files next.
    uniqueIndex("member_travel_pair_live_unique")
      .on(table.tripId, table.memberId, table.travelType)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

// Inferred types for member_travel table
export type MemberTravel = typeof memberTravel.$inferSelect;
export type NewMemberTravel = typeof memberTravel.$inferInsert;

// Messages table
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => messages.id, {
      onDelete: "cascade",
    }),
    content: text("content").notNull(),
    isPinned: boolean("is_pinned").notNull().default(false),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: uuid("deleted_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("messages_trip_id_created_at_idx").on(table.tripId, table.createdAt),
    index("messages_parent_id_idx").on(table.parentId),
    index("messages_author_id_idx").on(table.authorId),
    index("messages_trip_toplevel_idx")
      .on(table.tripId, table.createdAt)
      .where(sql`${table.parentId} IS NULL AND ${table.deletedAt} IS NULL`),
    index("messages_trip_id_not_deleted_idx")
      .on(table.tripId)
      .where(sql`${table.deletedAt} IS NULL AND ${table.parentId} IS NULL`),
  ],
);

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;

// Message reactions table
export const messageReactions = pgTable(
  "message_reactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: varchar("emoji", { length: 20 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("message_reactions_message_id_idx").on(table.messageId),
    index("message_reactions_user_id_idx").on(table.userId),
    unique("message_reactions_message_user_emoji_unique").on(
      table.messageId,
      table.userId,
      table.emoji,
    ),
  ],
);

export type MessageReaction = typeof messageReactions.$inferSelect;
export type NewMessageReaction = typeof messageReactions.$inferInsert;

// Notifications table
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tripId: uuid("trip_id").references(() => trips.id, {
      onDelete: "cascade",
    }),
    type: varchar("type", { length: 50 }).notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    data: jsonb("data"),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("notifications_user_id_created_at_idx").on(
      table.userId,
      table.createdAt,
    ),
    index("notifications_user_id_created_at_desc_idx").on(
      table.userId,
      table.createdAt.desc(),
    ),
    index("notifications_user_unread_idx")
      .on(table.userId, table.createdAt)
      .where(sql`${table.readAt} IS NULL`),
    index("notifications_trip_user_created_at_idx").on(
      table.tripId,
      table.userId,
      table.createdAt,
    ),
  ],
);

export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;

// Notification preferences table
export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    dailyItinerary: boolean("daily_itinerary").notNull().default(true),
    tripMessages: boolean("trip_messages").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("notification_preferences_user_trip_unique").on(
      table.userId,
      table.tripId,
    ),
  ],
);

export type NotificationPreference =
  typeof notificationPreferences.$inferSelect;
export type NewNotificationPreference =
  typeof notificationPreferences.$inferInsert;

// Muted members table
export const mutedMembers = pgTable(
  "muted_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    mutedBy: uuid("muted_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("muted_members_trip_user_unique").on(table.tripId, table.userId),
  ],
);

export type MutedMember = typeof mutedMembers.$inferSelect;
export type NewMutedMember = typeof mutedMembers.$inferInsert;

// Sent reminders table
export const sentReminders = pgTable(
  "sent_reminders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: varchar("type", { length: 50 }).notNull(),
    referenceId: text("reference_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("sent_reminders_type_ref_user_unique").on(
      table.type,
      table.referenceId,
      table.userId,
    ),
    index("sent_reminders_type_ref_idx").on(table.type, table.referenceId),
  ],
);

export type SentReminder = typeof sentReminders.$inferSelect;
export type NewSentReminder = typeof sentReminders.$inferInsert;

// Token Blacklist
export const blacklistedTokens = pgTable(
  "blacklisted_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jti: text("jti").notNull().unique(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("blacklisted_tokens_expires_at_idx").on(table.expiresAt)],
);

export type BlacklistedToken = typeof blacklistedTokens.$inferSelect;
export type NewBlacklistedToken = typeof blacklistedTokens.$inferInsert;

// Auth Attempts (Account Lockout)
export const authAttempts = pgTable("auth_attempts", {
  phoneNumber: text("phone_number").primaryKey(),
  failedCount: integer("failed_count").notNull().default(0),
  lastFailedAt: timestamp("last_failed_at", { withTimezone: true }),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});

export type AuthAttempt = typeof authAttempts.$inferSelect;
export type NewAuthAttempt = typeof authAttempts.$inferInsert;

// Rate Limit Entries
export const rateLimitEntries = pgTable(
  "rate_limit_entries",
  {
    key: text("key").primaryKey(),
    count: integer("count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("rate_limit_entries_expires_at_idx").on(table.expiresAt)],
);

export type RateLimitEntry = typeof rateLimitEntries.$inferSelect;
export type NewRateLimitEntry = typeof rateLimitEntries.$inferInsert;

// Weather Cache
export const weatherCache = pgTable("weather_cache", {
  tripId: uuid("trip_id")
    .primaryKey()
    .references(() => trips.id, { onDelete: "cascade" }),
  response: jsonb("response").notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type WeatherCache = typeof weatherCache.$inferSelect;
export type NewWeatherCache = typeof weatherCache.$inferInsert;

// Flight Cache
export const flightCache = pgTable(
  "flight_cache",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    flightNumber: text("flight_number").notNull(),
    date: date("date").notNull(),
    response: jsonb("response"),
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("flight_cache_flight_number_date_unique").on(
      table.flightNumber,
      table.date,
    ),
  ],
);

export type FlightCache = typeof flightCache.$inferSelect;
export type NewFlightCache = typeof flightCache.$inferInsert;

// Trip Photos
export const photoStatusEnum = pgEnum("photo_status", [
  "processing",
  "ready",
  "failed",
]);

export const tripPhotos = pgTable(
  "trip_photos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => users.id),
    url: text("url"),
    caption: varchar("caption", { length: 200 }),
    status: photoStatusEnum("status").notNull().default("processing"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("trip_photos_trip_id_idx").on(table.tripId),
    index("trip_photos_uploaded_by_idx").on(table.uploadedBy),
  ],
);

export type TripPhoto = typeof tripPhotos.$inferSelect;
export type NewTripPhoto = typeof tripPhotos.$inferInsert;

// Push Subscriptions
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    token: text("token"),
    platform: text("platform", { enum: ["ios", "android", "web"] }),
    // "apns" is the iOS device-token provider. The column is `text`, so this
    // widening is type-only and needs no migration. A `CHECK` in the table's
    // constraints is what makes the vocabulary real in the database, since
    // Drizzle's enum here is a TypeScript-level one.
    provider: text("provider", { enum: ["vapid", "fcm", "apns"] })
      .notNull()
      .default("vapid"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("push_subscriptions_user_id_idx").on(table.userId),
    check(
      "push_subscriptions_provider_check",
      sql`${table.provider} IN ('vapid', 'fcm', 'apns')`,
    ),
  ],
);

export type PushSubscription = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscription = typeof pushSubscriptions.$inferInsert;

// Payments (expenses and settlements)
export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    description: text("description").notNull(),
    // "how was it paid" — a separate fact from what it was (nullable)
    note: varchar("note", { length: 280 }),
    amount: integer("amount").notNull(), // cents to avoid floating point
    // How the cost is shared. `custom` is the only scope that stores rows in
    // `payment_participants`; the two roster scopes store none and are
    // resolved against the trip's members on every read, so a member added
    // later is in a shared cost without an edit per expense.
    splitScope: varchar("split_scope", { length: 12 })
      .notNull()
      .default("custom"),
    // Payer — a trip member (guests allowed; organizer records who paid)
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "restrict" }),
    date: timestamp("date", { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    // No `deleted_at`: settle hard-deletes (`0059`), and payments are the one
    // table where soft delete was actively harmful. `member_id` is a
    // RESTRICT foreign key to `members`, so a soft-deleted expense still
    // blocked removing the person who paid it — while every read filtered the
    // row out, leaving no screen that could explain or undo the refusal. A row
    // nobody can see must never block a roster change. Events, stays, travel
    // and messages keep their soft deletes: nothing else's constraint reads
    // them, and a message's deleted row is what holds its replies together.
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("payments_trip_id_idx").on(table.tripId),
    index("payments_member_id_idx").on(table.memberId),
    // `varchar({ length })` is type-only in Drizzle, as the enum is: nothing in
    // the database rejects a fourth scope, and a row carrying one would make
    // `paymentEntitySchema` (built from `SPLIT_SCOPES`) fail on read. The CHECK
    // is the database half of the vocabulary, spelled to match
    // `shared/utils/split.ts`'s `SPLIT_SCOPES`.
    check(
      "payments_split_scope_check",
      sql`${table.splitScope} IN ('custom', 'all_going', 'all_invited')`,
    ),
  ],
);

export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;

// Payment Participants (who owes for a payment)
//
// A row is a person on a cost. The **amounts are not stored**: a share is a
// fact about the whole trip (`shared/utils/split.ts:spreadShares` — the
// leftover cents follow the trip's running rounding debt, not the row order),
// so `payment_participants.share_amount` is a second, staler opinion and no
// read consults it any more.
//
// The column is still there, and still written (`PaymentService`,
// `member-removal.ts`), for one release: the *previous* image reads it, and a
// release that drops a column cannot also be the one that stops maintaining it
// or a rollback lands an image that is wrong about the schema
// (`DEPLOYMENT.md`, the expand/contract rule). It is `DEFAULT 0` so a row that
// omits it — a fixture, the seed — still inserts; that zero is read by nobody
// on this release. Drop the column in the release after the one that stops
// writing it, and `equalShares` with it.
export const paymentParticipants = pgTable(
  "payment_participants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    paymentId: uuid("payment_id")
      .notNull()
      .references(() => payments.id, { onDelete: "cascade" }),
    // Participant — a trip member (guests allowed)
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "restrict" }),
    /**
     * Vestigial: kept and maintained for the previous release's read only.
     * See the table comment above.
     */
    shareAmount: integer("share_amount").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("payment_participants_payment_id_idx").on(table.paymentId),
    index("payment_participants_member_id_idx").on(table.memberId),
  ],
);

export type PaymentParticipant = typeof paymentParticipants.$inferSelect;
export type NewPaymentParticipant = typeof paymentParticipants.$inferInsert;

// Geocode Cache (DB-backed dedupe for Google Geocoding; TTL-on-read, 30 days)
export const geocodeCache = pgTable("geocode_cache", {
  query: text("query").primaryKey(),
  lat: doublePrecision("lat").notNull(),
  lon: doublePrecision("lon").notNull(),
  displayName: text("display_name").notNull(),
  timezone: varchar("timezone", { length: 100 }),
  cachedAt: timestamp("cached_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type GeocodeCache = typeof geocodeCache.$inferSelect;
export type NewGeocodeCache = typeof geocodeCache.$inferInsert;

// User blocks. The relation is symmetric even though the row is directed:
// whoever wrote it, the pair does not see each other. `blocked_id` is indexed
// because "who blocked me" is the other half of every read.
export const userBlocks = pgTable(
  "user_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    blockerId: uuid("blocker_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    blockedId: uuid("blocked_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("user_blocks_blocker_blocked_unique").on(
      table.blockerId,
      table.blockedId,
    ),
    index("user_blocks_blocked_id_idx").on(table.blockedId),
  ],
);

export type UserBlock = typeof userBlocks.$inferSelect;
export type NewUserBlock = typeof userBlocks.$inferInsert;

// User reports. The trip is optional: a report has to outlive the trip it was
// made in, so deleting the trip clears the column instead of the row. The
// reason vocabulary is the one the mobile reason list offers.
export const userReports = pgTable(
  "user_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reporterId: uuid("reporter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reportedId: uuid("reported_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tripId: uuid("trip_id").references(() => trips.id, {
      onDelete: "set null",
    }),
    reason: text("reason", {
      enum: ["spam", "harassment", "impersonation", "other"],
    }).notNull(),
    note: text("note"),
    status: text("status", {
      enum: ["open", "reviewed", "actioned", "dismissed"],
    })
      .notNull()
      .default("open"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("user_reports_reported_id_idx").on(table.reportedId),
    index("user_reports_status_idx").on(table.status),
    // `text({ enum })` is type-only in Drizzle: nothing in the database rejects
    // a fifth reason or a status outside the four the response serializer
    // knows, and a row carrying one makes `userReportSchema` fail on read. The
    // CHECK is the database half of the vocabulary.
    check(
      "user_reports_reason_check",
      sql`${table.reason} IN ('spam', 'harassment', 'impersonation', 'other')`,
    ),
    check(
      "user_reports_status_check",
      sql`${table.status} IN ('open', 'reviewed', 'actioned', 'dismissed')`,
    ),
  ],
);

export type UserReport = typeof userReports.$inferSelect;
export type NewUserReport = typeof userReports.$inferInsert;
