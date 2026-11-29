import {
  trips,
  members,
  users,
  events,
  weatherCache,
  type Trip,
  type Member,
  type User,
} from "@/db/schema/index.js";
import {
  eq,
  inArray,
  and,
  asc,
  sql,
  count,
  isNull,
  getTableColumns,
  gt,
  isNotNull,
  or,
  ilike,
  min,
  max,
} from "drizzle-orm";
import type { CreateTripInput, UpdateTripInput } from "@journiful/shared/schemas";
import type { AppDatabase, AppDatabaseExecutor } from "@/types/index.js";
import type { IPermissionsService } from "./permissions.service.js";
import type { IGeocodingService } from "@/services/geocoding.service.js";
import type { INotificationService } from "./notification.service.js";
import type { IUploadService } from "./upload.service.js";
import type { Logger } from "@/types/logger.js";
import {
  applyPlaceBlockPatch,
  placeBlockPatch,
} from "./place-block.service.js";
import { blockedCounterpartIds } from "./moderation.service.js";
import {
  assertNoPaidExpenses,
  cascadeMemberRemoval,
} from "./member-removal.js";
import { phoneForViewer } from "@/lib/phone-visibility.js";
import {
  TripNotFoundError,
  PermissionDeniedError,
  MemberLimitExceededError,
  CoOrganizerNotFoundError,
  CannotRemoveCreatorError,
  CoOrganizerNotInTripError,
  DuplicateMemberError,
} from "../errors.js";
import { z } from "zod";
import { encodeCursor, decodeCursorAs } from "@/utils/pagination.js";

const tripCursorSchema = z.object({
  id: z.string(),
  startDate: z.string().nullable(),
});

/**
 * Trip Summary Type
 * Used for dashboard display of trips
 */
export type TripSummary = {
  id: string;
  name: string;
  destination: string;
  placeProvider: string | null;
  placeId: string | null;
  placeName: string | null;
  placeAddress: string | null;
  startDate: string | null;
  endDate: string | null;
  coverImageUrl: string | null;
  themeId: string | null;
  themeFont: string | null;
  isOrganizer: boolean;
  rsvpStatus: "going" | "not_going" | "maybe" | "no_response";
  organizerInfo: Array<{
    id: string;
    displayName: string;
    profilePhotoUrl: string | null;
  }>;
  memberCount: number;
  eventCount: number;
};

export type PaginatedTripsResult = {
  data: TripSummary[];
  meta: {
    total: number;
    limit: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
};

/**
 * Organizer info returned with trip detail responses
 */
type OrganizerInfo = {
  id: string;
  displayName: string;
  phoneNumber?: string;
  profilePhotoUrl: string | null;
  timezone: string | null;
};

/**
 * Membership metadata returned alongside trip detail responses
 */
type TripMembershipMeta = {
  organizers: OrganizerInfo[];
  memberCount: number;
  isPreview: boolean;
  userRsvpStatus: "going" | "not_going" | "maybe" | "no_response";
  isOrganizer: boolean;
};

/**
 * Preview trip fields - limited subset visible to non-Going, non-organizer members
 */
type TripPreview = Pick<
  Trip,
  | "id"
  | "name"
  | "destination"
  | "placeProvider"
  | "placeId"
  | "placeName"
  | "placeAddress"
  | "destinationLat"
  | "destinationLon"
  | "startDate"
  | "endDate"
  | "preferredTimezone"
  | "description"
  | "coverImageUrl"
  | "themeId"
  | "themeFont"
>;

/**
 * Full trip detail result: either all Trip fields (full) or preview-only fields,
 * combined with organizer/membership metadata.
 */
export type TripDetailResult = (Trip | TripPreview) & TripMembershipMeta;

export type TripCancellationSideEffects = {
  tripId: string;
  userId: string;
  deleterName: string;
  tripName: string;
  coverImageUrl: string | null;
};

/**
 * Trip Service Interface
 * Defines the contract for trip management operations
 */
export interface ITripService {
  /**
   * Creates a new trip with the creator as the first member
   * @param userId - The ID of the user creating the trip
   * @param data - The trip creation data
   * @returns Promise that resolves to the created trip
   * @throws MemberLimitExceededError if co-organizer count exceeds limit
   * @throws CoOrganizerNotFoundError if co-organizer phone not found
   */
  createTrip(userId: string, data: CreateTripInput): Promise<Trip>;

  /**
   * Gets a trip by ID with organizer and member information
   * Returns preview for non-Going members and full data for Going members/organizers
   * @param tripId - The UUID of the trip to retrieve
   * @param userId - The UUID of the user requesting the trip
   * @returns Promise that resolves to the trip with organizers, memberCount, and membership info, or null if not found or not authorized
   */
  getTripById(tripId: string, userId: string): Promise<TripDetailResult | null>;

  /**
   * Gets all trips for a user with summary information (cursor-based pagination)
   * @param userId - The UUID of the user
   * @param cursor - Opaque pagination cursor (omit for first page)
   * @param limit - Number of items per page (default 20)
   * @returns Promise that resolves to array of trip summaries with cursor metadata
   */
  getUserTrips(
    userId: string,
    cursor?: string,
    limit?: number,
    query?: string,
  ): Promise<PaginatedTripsResult>;

  /**
   * Updates a trip (to be implemented)
   * @param tripId - The UUID of the trip to update
   * @param userId - The UUID of the user requesting the update
   * @param data - The trip update data
   * @returns Promise that resolves to the updated trip
   */
  updateTrip(
    tripId: string,
    userId: string,
    data: UpdateTripInput,
  ): Promise<Trip & { timezoneAutoUpdated?: boolean }>;

  /**
   * Cancels a trip (soft delete)
   * @param tripId - The UUID of the trip to cancel
   * @param userId - The ID of the user attempting to cancel
   * @returns Promise that resolves when the trip is cancelled
   */
  cancelTrip(tripId: string, userId: string): Promise<void>;

  cancelTripInTransaction(
    tripId: string,
    userId: string,
    executor: AppDatabaseExecutor,
  ): Promise<TripCancellationSideEffects | null>;
  completeTripCancellation(work: TripCancellationSideEffects | null): Promise<void>;

  /**
   * Adds co-organizers to a trip (to be implemented)
   * @param tripId - The UUID of the trip
   * @param userId - The UUID of the user adding co-organizers
   * @param phoneNumbers - Array of phone numbers to add as co-organizers
   * @returns Promise that resolves when co-organizers are added
   */
  addCoOrganizers(
    tripId: string,
    userId: string,
    phoneNumbers: string[],
  ): Promise<void>;

  /**
   * Removes a co-organizer from a trip (to be implemented)
   * @param tripId - The UUID of the trip
   * @param userId - The UUID of the user requesting removal
   * @param coOrgUserId - The UUID of the co-organizer to remove
   * @returns Promise that resolves when the co-organizer is removed
   */
  removeCoOrganizer(
    tripId: string,
    userId: string,
    coOrgUserId: string,
  ): Promise<void>;

  /**
   * Gets all co-organizers for a trip (to be implemented)
   * @param tripId - The UUID of the trip
   * @returns Promise that resolves to array of User objects
   */
  getCoOrganizers(tripId: string): Promise<User[]>;

  /**
   * Gets all members of a trip (to be implemented)
   * @param tripId - The UUID of the trip
   * @returns Promise that resolves to array of members
   */
  getTripMembers(tripId: string): Promise<Member[]>;

  /**
   * Gets the count of members for a trip (to be implemented)
   * @param tripId - The UUID of the trip
   * @returns Promise that resolves to the member count
   */
  getMemberCount(tripId: string): Promise<number>;

  /**
   * Gets the effective date range for a trip by combining trip dates and event times
   * @param tripId - The UUID of the trip
   * @returns Promise that resolves to the earliest start and latest end across trip dates and events
   */
  getEffectiveDateRange(
    tripId: string,
  ): Promise<{ start: Date | null; end: Date | null }>;
}

/**
 * Trip Service Implementation
 * Handles trip creation, management, and member operations
 */
export class TripService implements ITripService {
  constructor(
    private db: AppDatabase,
    private permissionsService: IPermissionsService,
    private geocodingService: IGeocodingService,
    private notificationService: INotificationService,
    private uploadService: IUploadService,
    private logger?: Logger,
  ) {}

  /**
   * Creates a new trip with the creator as the first member
   * Validates co-organizers and checks member limits before creating
   * @param userId - The ID of the user creating the trip
   * @param data - The trip creation data
   * @returns The created trip
   * @throws MemberLimitExceededError if member limit exceeded
   * @throws CoOrganizerNotFoundError if co-organizer not found
   */
  async createTrip(userId: string, data: CreateTripInput): Promise<Trip> {
    // Validate co-organizers and check member limit
    let coOrganizerUserIds: string[] = [];

    if (data.coOrganizerPhones && data.coOrganizerPhones.length > 0) {
      // Check member limit: creator (1) + co-organizers must be <= 25
      if (1 + data.coOrganizerPhones.length > 25) {
        throw new MemberLimitExceededError(
          "Member limit exceeded: maximum 25 members allowed (including creator)",
        );
      }

      // Lookup users by phone number
      const coOrganizerUsers = await this.db
        .select({ id: users.id, phoneNumber: users.phoneNumber })
        .from(users)
        .where(inArray(users.phoneNumber, data.coOrganizerPhones));

      // Verify all phone numbers were found
      if (coOrganizerUsers.length !== data.coOrganizerPhones.length) {
        const foundPhones = coOrganizerUsers.map((u) => u.phoneNumber);
        const missingPhones = data.coOrganizerPhones.filter(
          (phone: string) => !foundPhones.includes(phone),
        );
        throw new CoOrganizerNotFoundError(
          `Co-organizer not found: ${missingPhones[0]}`,
        );
      }

      await this.assertCoOrganizerPhonesNotBlocked(userId, coOrganizerUsers);

      coOrganizerUserIds = coOrganizerUsers.map((u) => u.id);
    }

    // Geocode destination and look up timezone if provided (best-effort, failure does not block creation)
    // Skip geocoding if the frontend already provided coordinates from autocomplete selection
    let destinationLat: number | null = null;
    let destinationLon: number | null = null;
    let placeName: string | null = null;
    let geocodedTimezone: string | null = null;
    if (data.destination) {
      if (data.destinationLat != null && data.destinationLon != null) {
        destinationLat = data.destinationLat;
        destinationLon = data.destinationLon;
        placeName = data.placeName ?? null;
        geocodedTimezone = await this.geocodingService
          .getTimezoneByCoords(data.destinationLat, data.destinationLon)
          .catch(() => null);
      } else {
        const coords = await this.geocodingService
          .geocode(data.destination)
          .catch(() => null);
        if (coords) {
          destinationLat = coords.lat;
          destinationLon = coords.lon;
          placeName = data.placeName ?? coords.displayName ?? null;
          geocodedTimezone = await this.geocodingService
            .getTimezoneByCoords(coords.lat, coords.lon)
            .catch(() => null);
        } else {
          placeName = data.placeName ?? null;
        }
      }
    }

    // Wrap all inserts in a transaction for atomicity
    const trip = await this.db.transaction(async (tx) => {
      // Insert trip record
      const [newTrip] = await tx
        .insert(trips)
        .values({
          name: data.name,
          destination: data.destination,
          destinationLat,
          destinationLon,
          placeName,
          placeAddress: data.placeAddress ?? null,
          placeProvider: data.placeProvider != null && data.placeId != null ? data.placeProvider : null,
          placeId: data.placeProvider != null && data.placeId != null ? data.placeId : null,
          startDate: data.startDate || null,
          endDate: data.endDate || null,
          preferredTimezone: geocodedTimezone ?? data.timezone,
          description: data.description || null,
          coverImageUrl:
            data.coverImageUrl === null ? null : data.coverImageUrl || null,
          themeId: data.themeId ?? null,
          themeFont: data.themeFont ?? null,
          createdBy: userId,
          allowMembersToAddEvents: data.allowMembersToAddEvents,
          showAllMembers: data.showAllMembers,
        })
        .returning();

      if (!newTrip) {
        throw new Error("Failed to create trip");
      }

      // Insert creator as member with status='going' and isOrganizer=true
      await tx.insert(members).values({
        tripId: newTrip.id,
        userId: userId,
        status: "going",
        isOrganizer: true,
      });

      // Insert co-organizers as members with status='going' and isOrganizer=true
      if (coOrganizerUserIds.length > 0) {
        await tx.insert(members).values(
          coOrganizerUserIds.map((coOrgUserId) => ({
            tripId: newTrip.id,
            userId: coOrgUserId,
            status: "going" as const,
            isOrganizer: true,
          })),
        );
      }

      return newTrip;
    });

    return trip;
  }

  /**
   * Gets a trip by ID with organizer and member information
   * Returns null if trip not found or user is not a member (security best practice)
   * Returns preview for non-Going members and full data for Going members/organizers
   * @param tripId - The UUID of the trip to retrieve
   * @param userId - The UUID of the user requesting the trip
   * @returns Promise that resolves to the trip with organizers, memberCount, and membership info, or null if not found or not authorized
   */
  async getTripById(
    tripId: string,
    userId: string,
  ): Promise<TripDetailResult | null> {
    // Check if user is a member of the trip (select only needed columns)
    const membershipCheck = await this.db
      .select({ status: members.status, isOrganizer: members.isOrganizer })
      .from(members)
      .where(and(eq(members.tripId, tripId), eq(members.userId, userId)))
      .limit(1);

    // Return null if user is not a member (security best practice: same response as "not found")
    if (membershipCheck.length === 0) {
      return null;
    }

    const memberRecord = membershipCheck[0]!;
    const userRsvpStatus = memberRecord.status;
    const userIsOrganizer = memberRecord.isOrganizer;

    // Determine if this is a preview: non-Going members who are not organizers see preview
    const isPreview = userRsvpStatus !== "going" && !userIsOrganizer;

    // Load the trip
    const tripResult = await this.db
      .select(getTableColumns(trips))
      .from(trips)
      .where(eq(trips.id, tripId))
      .limit(1);

    // Return null if trip doesn't exist
    if (tripResult.length === 0) {
      return null;
    }

    const trip = tripResult[0]!;

    // A cancelled trip reads as gone, for every viewer. Returning null is what
    // makes the route answer 404, so a stale link, a back button or an old push
    // all land on "nothing here" rather than on a trip that is already off
    // everyone's list. It lands after the membership check so a non-member
    // still gets the same null for the same reason, and the route's 404 stays
    // indistinguishable between the two.
    if (trip.cancelled) return null;

    // Load organizers with user info in a single JOIN query. Guests can
    // never be organizers (enforced in updateMemberRole), so filter to
    // user-backed rows and innerJoin: selecting users.id directly keeps the
    // id namespace honest (COALESCE(users.id, members.id) mixed user and
    // member namespaces).
    const organizerUsers = await this.db
      .select({
        id: users.id,
        displayName: sql<string>`COALESCE(${users.displayName}, ${members.guestDisplayName}, 'Guest')`,
        phoneNumber: users.phoneNumber,
        // Read so the phone number can be withheld below: a soft-deleted
        // account's number is a `deleted:<uuid>` tombstone.
        deletedAt: users.deletedAt,
        profilePhotoUrl: users.profilePhotoUrl,
        timezone: users.timezone,
      })
      .from(members)
      .innerJoin(users, eq(members.userId, users.id))
      .where(
        and(
          eq(members.tripId, tripId),
          eq(members.isOrganizer, true),
          isNotNull(members.userId),
        ),
      );

    // Load member count
    const memberCount = await this.getMemberCount(tripId);

    const meta: TripMembershipMeta = {
      organizers: organizerUsers.map((u) => {
        // Whose number this is decides whether the payload may carry it, and
        // the rule lives in one helper rather than at each reader. A deleted
        // account has no number to show; every other organizer's number is
        // one the viewer may read, because the viewer is an organizer too.
        // The field is absent rather than null: the client renders absence as
        // no number line.
        const phoneNumber = phoneForViewer(
          { phoneNumber: u.phoneNumber, deletedAt: u.deletedAt },
          { isOrg: userIsOrganizer },
        );

        return {
          id: u.id,
          displayName: u.displayName,
          ...(phoneNumber !== null ? { phoneNumber } : {}),
          profilePhotoUrl: u.profilePhotoUrl,
          timezone: u.timezone,
        };
      }),
      memberCount,
      isPreview,
      userRsvpStatus,
      isOrganizer: userIsOrganizer,
    };

    // For preview mode, return only the allowed subset of trip fields
    // Preview excludes sensitive/internal fields like createdBy, allowMembersToAddEvents, cancelled, etc.
    if (isPreview) {
      return {
        id: trip.id,
        name: trip.name,
        destination: trip.destination,
        placeProvider: trip.placeProvider,
        placeId: trip.placeId,
        placeName: trip.placeName,
        placeAddress: trip.placeAddress,
        destinationLat: trip.destinationLat,
        destinationLon: trip.destinationLon,
        startDate: trip.startDate,
        endDate: trip.endDate,
        preferredTimezone: trip.preferredTimezone,
        description: trip.description,
        coverImageUrl: trip.coverImageUrl,
        themeId: trip.themeId,
        themeFont: trip.themeFont,
        ...meta,
      };
    }

    // Return full trip data with membership info
    return {
      ...trip,
      ...meta,
    };
  }

  /**
   * Gets all trips for a user with summary information (cursor-based pagination)
   * Returns trip summaries for dashboard display
   * Sort order: startDate ASC NULLS LAST, id ASC
   *
   * @param userId - The UUID of the user
   * @param cursor - Opaque pagination cursor (omit for first page)
   * @param limit - Number of items per page (default 20)
   * @returns Promise that resolves to array of trip summaries ordered by start date
   */
  async getUserTrips(
    userId: string,
    cursor?: string,
    limit = 20,
    query?: string,
  ): Promise<PaginatedTripsResult> {
    // Get all trip memberships for user
    const userMemberships = await this.db
      .select({
        tripId: members.tripId,
        status: members.status,
        isOrganizer: members.isOrganizer,
      })
      .from(members)
      .where(eq(members.userId, userId));

    // Return empty result if user has no trips
    if (userMemberships.length === 0) {
      return {
        data: [],
        meta: { total: 0, limit, hasMore: false, nextCursor: null },
      };
    }

    const tripIds = userMemberships.map((m) => m.tripId);
    // Search terms are treated literally: escape LIKE metacharacters so a
    // query such as "100% Alps" searches for the percent sign itself.
    const escapedQuery = query?.trim().replace(/[\\%_]/g, "\\$&");
    const searchCondition = escapedQuery
      ? or(
          ilike(trips.name, `%${escapedQuery}%`),
          ilike(trips.destination, `%${escapedQuery}%`),
        )!
      : undefined;

    // Count total non-cancelled trips for pagination meta
    const [totalResult] = await this.db
      .select({ value: count() })
      .from(trips)
      .where(and(inArray(trips.id, tripIds), eq(trips.cancelled, false), ...(searchCondition ? [searchCondition] : [])));
    const total = totalResult?.value ?? 0;

    // Build cursor WHERE conditions for keyset pagination
    // Sort order: startDate ASC NULLS LAST, id ASC
    const baseConditions = [
      inArray(trips.id, tripIds),
      eq(trips.cancelled, false),
    ];
    if (searchCondition) baseConditions.push(searchCondition);

    if (cursor) {
      const decoded = decodeCursorAs(cursor, tripCursorSchema);
      const cursorStartDate = decoded.startDate;
      const cursorId = decoded.id;

      if (cursorStartDate !== null) {
        // Cursor has a non-null startDate:
        // Next rows are those with (startDate > cursorStartDate)
        // OR (startDate == cursorStartDate AND id > cursorId)
        // OR (startDate IS NULL) -- nulls come last
        baseConditions.push(
          or(
            and(
              isNotNull(trips.startDate),
              gt(trips.startDate, cursorStartDate),
            ),
            and(
              isNotNull(trips.startDate),
              eq(trips.startDate, cursorStartDate),
              gt(trips.id, cursorId),
            ),
            isNull(trips.startDate),
          )!,
        );
      } else {
        // Cursor has a null startDate (we're in the NULLS LAST section):
        // Next rows are those with (startDate IS NULL AND id > cursorId)
        baseConditions.push(
          and(isNull(trips.startDate), gt(trips.id, cursorId))!,
        );
      }
    }

    // Load paginated trips (fetch limit+1)
    const userTrips = await this.db
      .select({
        id: trips.id,
        name: trips.name,
        destination: trips.destination,
        placeProvider: trips.placeProvider,
        placeId: trips.placeId,
        placeName: trips.placeName,
        placeAddress: trips.placeAddress,
        startDate: trips.startDate,
        endDate: trips.endDate,
        coverImageUrl: trips.coverImageUrl,
        themeId: trips.themeId,
        themeFont: trips.themeFont,
      })
      .from(trips)
      .where(and(...baseConditions))
      .orderBy(
        sql`CASE WHEN ${trips.startDate} IS NULL THEN 1 ELSE 0 END`,
        asc(trips.startDate),
        asc(trips.id),
      )
      .limit(limit + 1);

    const hasMore = userTrips.length > limit;
    const pageTrips = hasMore ? userTrips.slice(0, limit) : userTrips;

    // If no trips on this page, return empty
    if (pageTrips.length === 0) {
      return {
        data: [],
        meta: { total, limit, hasMore: false, nextCursor: null },
      };
    }

    // Build next cursor from the last row
    let nextCursor: string | null = null;
    if (hasMore) {
      const lastTrip = pageTrips[pageTrips.length - 1]!;
      nextCursor = encodeCursor({
        startDate: lastTrip.startDate,
        id: lastTrip.id,
      });
    }

    // Batch: get all members for all trips on this page (fix N+1)
    const pageTripIds = pageTrips.map((t) => t.id);

    const allMembers = await this.db
      .select({
        tripId: members.tripId,
        userId: members.userId,
        isOrganizer: members.isOrganizer,
      })
      .from(members)
      .where(inArray(members.tripId, pageTripIds));

    // Batch: get organizer user IDs (members with isOrganizer=true)
    const organizerMembersByTrip = new Map<string, string[]>();
    const memberCountByTrip = new Map<string, number>();

    for (const m of allMembers) {
      // Count all members per trip
      memberCountByTrip.set(
        m.tripId,
        (memberCountByTrip.get(m.tripId) ?? 0) + 1,
      );

      // Track organizer userIds (isOrganizer=true; guests can never be organizers)
      if (m.isOrganizer && m.userId) {
        if (!organizerMembersByTrip.has(m.tripId)) {
          organizerMembersByTrip.set(m.tripId, []);
        }
        organizerMembersByTrip.get(m.tripId)!.push(m.userId);
      }
    }

    // Batch: get event counts (non-deleted only)
    const eventCounts = await this.db
      .select({ tripId: events.tripId, value: count() })
      .from(events)
      .where(and(inArray(events.tripId, pageTripIds), isNull(events.deletedAt)))
      .groupBy(events.tripId);

    const eventCountByTrip = new Map<string, number>(
      eventCounts.map((e) => [e.tripId, e.value]),
    );

    // Batch: get all organizer user info
    const allOrganizerUserIds = new Set<string>();
    for (const ids of organizerMembersByTrip.values()) {
      for (const id of ids) {
        allOrganizerUserIds.add(id);
      }
    }

    const organizerUsers =
      allOrganizerUserIds.size > 0
        ? await this.db
            .select({
              id: users.id,
              displayName: users.displayName,
              profilePhotoUrl: users.profilePhotoUrl,
            })
            .from(users)
            .where(inArray(users.id, [...allOrganizerUserIds]))
        : [];

    const organizerUserMap = new Map(organizerUsers.map((u) => [u.id, u]));

    // Build trip summaries
    const membershipMap = new Map(
      userMemberships.map((m) => [
        m.tripId,
        { status: m.status, isOrganizer: m.isOrganizer },
      ]),
    );

    const summaries: TripSummary[] = pageTrips.map((trip) => {
      const membership = membershipMap.get(trip.id);
      const rsvpStatus = membership?.status ?? "no_response";
      const isOrganizer = membership?.isOrganizer ?? false;

      const tripOrganizerIds = organizerMembersByTrip.get(trip.id) ?? [];
      const organizerInfo = tripOrganizerIds
        .map((id) => organizerUserMap.get(id))
        .filter((u): u is NonNullable<typeof u> => u != null);

      return {
        id: trip.id,
        name: trip.name,
        destination: trip.destination,
        placeProvider: trip.placeProvider,
        placeId: trip.placeId,
        placeName: trip.placeName,
        placeAddress: trip.placeAddress,
        startDate: trip.startDate,
        endDate: trip.endDate,
        coverImageUrl: trip.coverImageUrl,
        themeId: trip.themeId,
        themeFont: trip.themeFont,
        isOrganizer,
        rsvpStatus,
        organizerInfo,
        memberCount: memberCountByTrip.get(trip.id) ?? 0,
        eventCount: eventCountByTrip.get(trip.id) ?? 0,
      };
    });

    return {
      data: summaries,
      meta: { total, limit, hasMore, nextCursor },
    };
  }

  /**
   * Updates a trip
   * Only organizers (creator or co-organizers) can update trips
   * @param tripId - The UUID of the trip to update
   * @param userId - The UUID of the user requesting the update
   * @param data - The trip update data
   * @returns Promise that resolves to the updated trip
   * @throws TripNotFoundError if trip not found
   * @throws PermissionDeniedError if user lacks permission
   */
  async updateTrip(
    tripId: string,
    userId: string,
    data: UpdateTripInput,
  ): Promise<Trip> {
    // Check permissions
    const canEdit = await this.permissionsService.canEditTrip(userId, tripId);
    if (!canEdit) {
      // Check if trip exists to provide better error message
      const tripExists = await this.db
        .select({ id: trips.id })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1);

      if (tripExists.length === 0) {
        throw new TripNotFoundError();
      }

      throw new PermissionDeniedError(
        "Permission denied: only organizers can update trips",
      );
    }

    // Build update data with field mapping
    const updateData: Record<string, unknown> = {
      ...data,
      updatedAt: new Date(),
    };

    // Map timezone to preferredTimezone if provided
    if (data.timezone !== undefined) {
      updateData.preferredTimezone = data.timezone;
      delete updateData.timezone;
    }

    // The place block's rule lives in place-block.service.ts, shared
    // with the event and accommodation updates. The stored pair is read
    // only when the request carries a real pair, so an update that
    // leaves the place alone costs no extra query.
    applyPlaceBlockPatch(
      updateData,
      await placeBlockPatch(data, () =>
        this.db
          .select({
            placeProvider: trips.placeProvider,
            placeId: trips.placeId,
          })
          .from(trips)
          .where(eq(trips.id, tripId))
          .limit(1)
          .then((rows) => rows[0]),
      ),
    );

    // If destination changed, geocode and update coordinates + look up timezone + delete weather cache
    // Only re-geocode if the destination value actually differs from the current one
    let destinationChanged = false;
    let geocodedTimezone: string | null = null;
    if (data.destination !== undefined) {
      // Fetch current trip to compare destination
      const [currentTrip] = await this.db
        .select({ destination: trips.destination })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1);

      if (data.destination !== currentTrip?.destination) {
        destinationChanged = true;
        let newLat: number | null = null;
        let newLon: number | null = null;
        let newDisplayName: string | null = null;
        if (data.destinationLat != null && data.destinationLon != null) {
          newLat = data.destinationLat;
          newLon = data.destinationLon;
          geocodedTimezone = await this.geocodingService
            .getTimezoneByCoords(data.destinationLat, data.destinationLon)
            .catch(() => null);
        } else {
          const coords = await this.geocodingService
            .geocode(data.destination)
            .catch(() => null);
          if (coords) {
            newLat = coords.lat;
            newLon = coords.lon;
            newDisplayName = coords.displayName;
            geocodedTimezone = await this.geocodingService
              .getTimezoneByCoords(coords.lat, coords.lon)
              .catch(() => null);
          }
        }
        updateData.destinationLat = newLat;
        updateData.destinationLon = newLon;
        // The place snapshot owns `place_name`: a live pair in the
        // request keeps its snapshot (set by the place-block
        // normalization above), so the geocoder must not overwrite it
        // with the destination's display string. Only unlinked
        // destinations take the geocoded display name.
        const hasLivePair =
          data.placeProvider != null && data.placeId != null;
        if (!hasLivePair) updateData.placeName = newDisplayName;

        // Auto-update timezone if geocoding returned one
        if (geocodedTimezone) {
          updateData.preferredTimezone = geocodedTimezone;
        }

        // Delete weather cache when destination changes (regardless of geocoding result)
        await this.db
          .delete(weatherCache)
          .where(eq(weatherCache.tripId, tripId));
      }
    }

    // Clear weather cache if trip dates changed (cached forecast may not cover new range)
    if (data.startDate !== undefined || data.endDate !== undefined) {
      await this.db.delete(weatherCache).where(eq(weatherCache.tripId, tripId));
    }

    // Perform update
    const result = await this.db
      .update(trips)
      .set(updateData)
      .where(eq(trips.id, tripId))
      .returning();

    if (!result[0]) {
      throw new TripNotFoundError();
    }

    const updatedTrip: Trip & { timezoneAutoUpdated?: boolean } = {
      ...result[0],
      timezoneAutoUpdated: destinationChanged && !!geocodedTimezone,
    };
    return updatedTrip;
  }

  /**
   * Cancels a trip (soft delete - sets cancelled=true)
   * @param tripId - The UUID of the trip to cancel
   * @param userId - The ID of the user attempting to cancel
   * @returns Promise that resolves when the trip is cancelled
   */
  async cancelTrip(tripId: string, userId: string): Promise<void> {
    // 1. Check permissions - only organizers can cancel trips
    const canDelete = await this.permissionsService.canDeleteTrip(
      userId,
      tripId,
    );
    if (!canDelete) {
      // Check if trip exists for better error message
      const tripExists = await this.db
        .select({ id: trips.id })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1);

      if (tripExists.length === 0) {
        throw new TripNotFoundError();
      }

      throw new PermissionDeniedError(
        "Permission denied: only organizers can cancel trips",
      );
    }

    // 2. Read the deleter's name before the write, so a failure here fails the
    // request with the trip untouched. Inside the try it would swallow the read
    // and log, leaving a deleted trip whose members are told nothing.
    const [deleter] = await this.db
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const deleterName = deleter?.displayName ?? "The organizer";

    // 3. Soft delete, idempotence in the write itself: `cancelled = false` is
    // the condition, so of two concurrent cancels exactly one lands a row.
    // No row means the flag was already set before this call, so the notice
    // has already gone out — still a success, because "it is deleted" is true
    // either way, but the trip must not be texted twice. A trip that does not
    // exist cannot reach this statement: canDeleteTrip is false without a
    // membership row, so the branch above answered 404 first.
    const [cancelledTrip] = await this.db
      .update(trips)
      .set({ cancelled: true, updatedAt: new Date() })
      .where(and(eq(trips.id, tripId), eq(trips.cancelled, false)))
      .returning({
        id: trips.id,
        name: trips.name,
        coverImageUrl: trips.coverImageUrl,
      });

    if (!cancelledTrip) return;

    // 4. Tell the going members. Wrapped because the delete already happened:
    // a queue that is down must not fail it.
    try {
      await this.notificationService.notifyTripMembers({
        tripId,
        type: "trip_cancelled",
        title: "Trip deleted",
        body: `${deleterName} deleted ${cancelledTrip.name}`,
        data: { tripId },
        excludeUserId: userId,
        // The deleter is the actor: whoever they blocked must not be told
        // the trip is gone.
        actorUserId: userId,
      });
    } catch (err) {
      this.logger?.error(
        err,
        "Failed to notify trip members of cancellation",
      );
    }

    // The trip is soft-deleted and every read of it 404s from here on, so the
    // uploaded cover is the one piece of it nothing can name again — leaving it
    // orphans the object for good. Only the raw upload is ours to release:
    // `coverImageUrl` is the user's file, never the shared place photo, which
    // lives in `place_photo_cache` and belongs to every trip that picked the
    // same place.
    //
    // It goes with the trip: this is a soft delete, so a future restore would
    // bring the trip back without its cover. There is no restore path today, and
    // the alternative is a sweeper plus a table of pending keys, which is not
    // this change.
    //
    // Its own try, not the notification's: sharing that one would mean a storage
    // outage silently skips the notice, which is the only explanation a member
    // gets for a trip vanishing from their list.
    if (cancelledTrip.coverImageUrl) {
      try {
        await this.uploadService.deleteImage(cancelledTrip.coverImageUrl);
      } catch (err) {
        this.logger?.error(
          err,
          "Failed to release trip cover image on cancellation",
        );
      }
    }
  }

  /** Persist cancellation inside a caller-owned transaction. Notifications
   * and object storage cleanup are deferred until that transaction commits. */
  async cancelTripInTransaction(
    tripId: string,
    userId: string,
    executor: AppDatabaseExecutor,
  ): Promise<TripCancellationSideEffects | null> {
    const [deleter] = await executor
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const [cancelledTrip] = await executor
      .update(trips)
      .set({ cancelled: true, updatedAt: new Date() })
      .where(and(eq(trips.id, tripId), eq(trips.cancelled, false)))
      .returning({ name: trips.name, coverImageUrl: trips.coverImageUrl });
    if (!cancelledTrip) return null;
    return {
      tripId,
      userId,
      deleterName: deleter?.displayName ?? "The organizer",
      tripName: cancelledTrip.name,
      coverImageUrl: cancelledTrip.coverImageUrl,
    };
  }

  async completeTripCancellation(
    work: TripCancellationSideEffects | null,
  ): Promise<void> {
    if (!work) return;
    try {
      await this.notificationService.notifyTripMembers({
        tripId: work.tripId,
        type: "trip_cancelled",
        title: "Trip deleted",
        body: `${work.deleterName} deleted ${work.tripName}`,
        data: { tripId: work.tripId },
        excludeUserId: work.userId,
        actorUserId: work.userId,
      });
    } catch (err) {
      this.logger?.error(err, "Failed to notify trip members of cancellation");
    }
    if (work.coverImageUrl) {
      try {
        await this.uploadService.deleteImage(work.coverImageUrl);
      } catch (err) {
        this.logger?.error(err, "Failed to release trip cover image on cancellation");
      }
    }
  }

  /**
   * Adds co-organizers to a trip
   * Only organizers can add co-organizers
   * @param tripId - The UUID of the trip
   * @param userId - The UUID of the user adding co-organizers
   * @param phoneNumbers - Array of phone numbers to add as co-organizers
   * @returns Promise that resolves when co-organizers are added
   * @throws PermissionDeniedError if permission denied
   * @throws CoOrganizerNotFoundError if phone not found
   * @throws MemberLimitExceededError if member limit exceeded
   */
  async addCoOrganizers(
    tripId: string,
    userId: string,
    phoneNumbers: string[],
  ): Promise<void> {
    // 1. Check permissions - only organizers can manage co-organizers
    const canManage = await this.permissionsService.canManageCoOrganizers(
      userId,
      tripId,
    );
    if (!canManage) {
      // Check if trip exists for better error message
      const tripExists = await this.db
        .select({ id: trips.id })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1);

      if (tripExists.length === 0) {
        throw new TripNotFoundError();
      }

      throw new PermissionDeniedError(
        "Permission denied: only organizers can manage co-organizers",
      );
    }

    // 2. Lookup users by phone numbers
    const newCoOrganizerUsers = await this.db
      .select({ id: users.id, phoneNumber: users.phoneNumber })
      .from(users)
      .where(inArray(users.phoneNumber, phoneNumbers));

    // Verify all phone numbers were found
    if (newCoOrganizerUsers.length !== phoneNumbers.length) {
      const foundPhones = newCoOrganizerUsers.map((u) => u.phoneNumber);
      const missingPhones = phoneNumbers.filter(
        (phone: string) => !foundPhones.includes(phone),
      );
      throw new CoOrganizerNotFoundError(
        `Co-organizer not found: ${missingPhones[0]}`,
      );
    }

    await this.assertCoOrganizerPhonesNotBlocked(userId, newCoOrganizerUsers);

    // 3-6. Wrap count check + insert in transaction to prevent race conditions
    await this.db.transaction(async (tx) => {
      // 3-4. Get existing members (derive count from result length)
      const existingMembers = await tx
        .select({ userId: members.userId })
        .from(members)
        .where(eq(members.tripId, tripId));

      const currentMemberCount = existingMembers.length;

      const existingMemberUserIds = new Set(
        existingMembers.map((m) => m.userId),
      );

      // Filter out users who are already members
      const newCoOrganizerUserIds = newCoOrganizerUsers
        .filter((u) => !existingMemberUserIds.has(u.id))
        .map((u) => u.id);

      // 5. Check member limit: current + new members must be <= 25
      if (currentMemberCount + newCoOrganizerUserIds.length > 25) {
        throw new MemberLimitExceededError(
          "Member limit exceeded: maximum 25 members allowed (including creator)",
        );
      }

      // 6. Insert new co-organizers as members with status='going' and isOrganizer=true
      if (newCoOrganizerUserIds.length > 0) {
        try {
          await tx.insert(members).values(
            newCoOrganizerUserIds.map((coOrgUserId) => ({
              tripId: tripId,
              userId: coOrgUserId,
              status: "going" as const,
              isOrganizer: true,
            })),
          );
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            (error as Error & { code: string }).code === "23505"
          ) {
            throw new DuplicateMemberError(
              "User is already a member of this trip",
            );
          }
          throw error;
        }
      }
    });
  }

  /**
   * Guard: the number belongs to somebody the caller is in a block with,
   * either way round.
   *
   * A co-organizer is inserted as a `going` organizer member, so submitting a
   * blocked counterpart's number puts the pair on the same trip and hands the
   * new member every fan-out any *other* actor triggers: one of the two
   * inviting the other, which is the act a block forbids. The invitation door
   * refuses that act silently (the id lands in `skipped`) and the guest door
   * refuses it as an already-member phone; this door's refusal is the answer an
   * unknown number already gets, because the caller may be the side the block
   * was written against — an answer that named a block would tell them what the
   * block was meant to keep from them.
   *
   * The block relation has one definition (`blockedCounterpartIds`), and the
   * owner lookup is already in hand at both call sites, so this reads that
   * relation rather than asking the question its own way in SQL.
   */
  private async assertCoOrganizerPhonesNotBlocked(
    requesterUserId: string,
    coOrganizerUsers: { id: string; phoneNumber: string }[],
  ): Promise<void> {
    const blocked = await blockedCounterpartIds(this.db, requesterUserId);
    const blockedCoOrganizer = coOrganizerUsers.find((u) => blocked.has(u.id));
    if (blockedCoOrganizer) {
      throw new CoOrganizerNotFoundError(
        `Co-organizer not found: ${blockedCoOrganizer.phoneNumber}`,
      );
    }
  }

  /**
   * Removes a co-organizer from a trip
   * Only organizers can remove co-organizers
   * Cannot remove the trip creator
   * @param tripId - The UUID of the trip
   * @param userId - The UUID of the user requesting removal
   * @param coOrgUserId - The UUID of the co-organizer to remove
   * @returns Promise that resolves when the co-organizer is removed
   * @throws PermissionDeniedError if permission denied
   * @throws TripNotFoundError if trip not found
   * @throws CannotRemoveCreatorError if trying to remove creator
   * @throws CoOrganizerNotInTripError if co-organizer not in trip
   */
  async removeCoOrganizer(
    tripId: string,
    userId: string,
    coOrgUserId: string,
  ): Promise<void> {
    // 1. Check permissions - only organizers can manage co-organizers
    const canManage = await this.permissionsService.canManageCoOrganizers(
      userId,
      tripId,
    );
    if (!canManage) {
      // Check if trip exists for better error message
      const tripExists = await this.db
        .select({ id: trips.id })
        .from(trips)
        .where(eq(trips.id, tripId))
        .limit(1);

      if (tripExists.length === 0) {
        throw new TripNotFoundError();
      }

      throw new PermissionDeniedError(
        "Permission denied: only organizers can manage co-organizers",
      );
    }

    // 2. Load trip to check creator
    const [trip] = await this.db
      .select({ id: trips.id, createdBy: trips.createdBy })
      .from(trips)
      .where(eq(trips.id, tripId))
      .limit(1);

    if (!trip) {
      throw new TripNotFoundError();
    }

    // 3. Prevent removing trip creator
    if (trip.createdBy === coOrgUserId) {
      throw new CannotRemoveCreatorError();
    }

    // 4. Verify co-organizer is a member of the trip
    const [memberRecord] = await this.db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.tripId, tripId), eq(members.userId, coOrgUserId)))
      .limit(1);

    if (!memberRecord) {
      throw new CoOrganizerNotInTripError();
    }

    // The member row, their participant rows and the re-split shares land
    // together — the co-organizer path had no transaction before this, which
    // was survivable only while a participant row refused the delete outright
    // (`member-removal.ts`). A co-organizer who **paid** is still refused.
    await this.db.transaction(async (tx) => {
      await assertNoPaidExpenses(tx, memberRecord.id);
      await cascadeMemberRemoval(tx, memberRecord.id);
      await tx
        .delete(members)
        .where(
          and(eq(members.tripId, tripId), eq(members.userId, coOrgUserId)),
        );
    });
  }

  /**
   * Gets all co-organizers for a trip
   * Returns all members with isOrganizer=true (includes creator and co-organizers)
   * @param tripId - The UUID of the trip
   * @returns Promise that resolves to array of User objects
   */
  async getCoOrganizers(tripId: string): Promise<User[]> {
    // Single JOIN query: members with isOrganizer=true and their user info.
    // Guests are never organizers (enforced in updateMemberRole), so
    // innerJoin + isNotNull keeps the User type assertion honest — every
    // returned row resolves a non-null users row.
    const results = await this.db
      .select(getTableColumns(users))
      .from(members)
      .innerJoin(users, eq(members.userId, users.id))
      .where(
        and(
          eq(members.tripId, tripId),
          eq(members.isOrganizer, true),
          isNotNull(members.userId),
        ),
      );

    return results;
  }

  /**
   * Gets all members of a trip (placeholder implementation)
   * @param _tripId - The UUID of the trip
   * @returns Promise that resolves to array of members
   */
  async getTripMembers(_tripId: string): Promise<Member[]> {
    return [];
  }

  /**
   * Gets the count of members for a trip
   * @param tripId - The UUID of the trip
   * @returns Promise that resolves to the member count
   */
  async getMemberCount(tripId: string): Promise<number> {
    const [result] = await this.db
      .select({ value: count() })
      .from(members)
      .where(eq(members.tripId, tripId));
    return result?.value ?? 0;
  }

  /**
   * Gets the effective date range for a trip by combining trip dates and event times.
   * Returns the earliest of (trip.startDate, min event startTime) and
   * the latest of (trip.endDate, max event endTime or startTime).
   * @param tripId - The UUID of the trip
   * @returns The effective start and end dates, or nulls if no dates/events exist
   */
  async getEffectiveDateRange(
    tripId: string,
  ): Promise<{ start: Date | null; end: Date | null }> {
    // Query trip for startDate/endDate
    const [trip] = await this.db
      .select({ startDate: trips.startDate, endDate: trips.endDate })
      .from(trips)
      .where(eq(trips.id, tripId))
      .limit(1);

    if (!trip) {
      return { start: null, end: null };
    }

    // Query events for min(startTime) and max(coalesce(endTime, startTime))
    const [eventRange] = await this.db
      .select({
        minStart: min(events.startTime),
        maxEnd: max(
          sql<Date>`COALESCE(${events.endTime}, ${events.startTime})`,
        ),
      })
      .from(events)
      .where(and(eq(events.tripId, tripId), isNull(events.deletedAt)));

    const tripStart = trip.startDate ? new Date(trip.startDate) : null;
    const tripEnd = trip.endDate ? new Date(trip.endDate) : null;
    const eventStart = eventRange?.minStart
      ? new Date(eventRange.minStart)
      : null;
    const eventEnd = eventRange?.maxEnd ? new Date(eventRange.maxEnd) : null;

    // Determine effective start: earliest of trip start and event start
    const effectiveStart =
      tripStart && eventStart
        ? tripStart < eventStart
          ? tripStart
          : eventStart
        : (tripStart ?? eventStart);

    // Determine effective end: latest of trip end and event end
    const effectiveEnd =
      tripEnd && eventEnd
        ? tripEnd > eventEnd
          ? tripEnd
          : eventEnd
        : (tripEnd ?? eventEnd);

    return { start: effectiveStart, end: effectiveEnd };
  }
}
