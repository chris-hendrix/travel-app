/**
 * API shape -> mobile shape, one pure function per domain.
 *
 * No React, no fetch, no react-native imports: node-importable like
 * `lib/api.ts`, so the mapping stays unit-testable in plain node.
 * Screens keep consuming the mobile shapes (`Trip`, `ItineraryEvent`,
 * `Member`, `Notification`, `Profile`, `Stay`, `MockTravel`); the query
 * options in `lib/queries/` will apply these in `select`/on receipt.
 */

import type { Trip } from "@/components/trip/TripCard";
import type { ItineraryEvent } from "@/lib/itinerary";
import type { Member } from "@/lib/members";
import type { Notification } from "@/lib/notifications";
import type { Profile } from "@/lib/profile";
import type { Stay } from "@/lib/stays";
import type { MockTravel } from "@/mocks/travel";
import type { BalanceMove, Payment } from "@/lib/payments";
import type { SavedPlace } from "@/lib/saved-places";
import type {
  Accommodation,
  BalanceEntry as ApiBalanceEntry,
  Event,
  MemberTravel,
  MemberWithProfile,
  Notification as ApiNotification,
  Payment as ApiPayment,
  SavedPlace as ApiSavedPlace,
  TripDetail,
  TripSummary,
  User,
} from "@journiful/shared/types";

import { resolveUploadUrl } from "@/lib/uploads";
import { coverImage, placePhotoCredit } from "@/lib/place-images";

/** The API hands back `Date`s; the wire hands back ISO strings. */
function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

/** Nullable variant of {@link iso} — null stays null. */
function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function deletedAtOf(value: Date | string | null): string | null {
  return isoOrNull(value);
}

function handlesOf(
  handles: Record<string, string> | null | undefined,
): { venmo?: string; instagram?: string } | null {
  if (!handles) return null;
  const picked: { venmo?: string; instagram?: string } = {};
  if (typeof handles.venmo === "string" && handles.venmo) {
    picked.venmo = handles.venmo;
  }
  if (typeof handles.instagram === "string" && handles.instagram) {
    picked.instagram = handles.instagram;
  }
  // Absent, not empty: a record with neither platform is no handles.
  return Object.keys(picked).length > 0 ? picked : null;
}

/**
 * A trip's detail onto the mobile `Trip`. `going` is the server's
 * member count, so the header and the roster can never disagree.
 */
export function toTrip(detail: TripDetail): Trip {
  const coverImageUrl = resolveUploadUrl(detail.coverImageUrl);
  const cover = coverImage({ coverImageUrl, place: detail.place, id: detail.id });
  return {
    id: detail.id,
    title: detail.name,
    location: detail.destination,
    image: cover.url,
    coverImageUrl,
    photoSourceUri: cover.photoSourceUri,
    // The linked destination can still have a Google photo when the
    // trip has its own uploaded cover. Credit only the image we resolved.
    photoCredit:
      cover.source === "place" ? placePhotoCredit(detail.place ?? null) : null,
    going: detail.memberCount,
    startDate: detail.startDate ?? "",
    endDate: detail.endDate ?? "",
    description: detail.description,
    preferredTimezone: detail.preferredTimezone,
    destinationLat: detail.destinationLat ?? null,
    destinationLon: detail.destinationLon ?? null,
    placeId: detail.place?.placeId ?? null,
    placeName: detail.placeName ?? null,
    placeAddress: detail.placeAddress ?? null,
    placeCountry: detail.place?.country ?? null,
    createdBy: detail.createdBy,
  };
}

/** A list summary onto the mobile `Trip`: `going` is `memberCount`. */
export function toTripSummary(summary: TripSummary): Trip {
  const coverImageUrl = resolveUploadUrl(summary.coverImageUrl);
  const cover = coverImage({ coverImageUrl, place: summary.place, id: summary.id });
  return {
    id: summary.id,
    title: summary.name,
    location: summary.destination,
    image: cover.url,
    coverImageUrl,
    photoSourceUri: cover.photoSourceUri,
    photoCredit:
      cover.source === "place" ? placePhotoCredit(summary.place ?? null) : null,
    going: summary.memberCount,
    startDate: summary.startDate ?? "",
    endDate: summary.endDate ?? "",
    description: null,
    preferredTimezone: "",
    // Summaries carry no coordinates (`TripSummary` has no lat/lon),
    // so list-sourced trips bias nothing — only detail reads do.
    destinationLat: null,
    destinationLon: null,
    placeId: summary.place?.placeId ?? null,
    placeName: summary.placeName ?? null,
    placeAddress: summary.placeAddress ?? null,
    placeCountry: summary.place?.country ?? null,
  };
}

/**
 * An API event onto `ItineraryEvent`: `eventType` -> `type`,
 * `location` -> `place`.
 */
export function toEvent(event: Event): ItineraryEvent {
  const cover = coverImage({ place: event.place, id: event.id });
  return {
    id: event.id,
    name: event.name,
    type: event.eventType,
    description: event.description,
    startTime: iso(event.startTime),
    endTime: event.endTime === null ? null : iso(event.endTime),
    allDay: event.allDay,
    place: event.location ?? "",
    placeId: event.place?.placeId ?? null,
    // The detail block's snapshot (`lib/place-rows.ts`): the entity's own
    // stored columns, null when unlinked. Never the place cache: the
    // snapshot must survive cache expiry and Google-side renames.
    placeName: event.placeName ?? null,
    placeAddress: event.placeAddress ?? null,
    locationLat: event.locationLat ?? null,
    locationLon: event.locationLon ?? null,
    image: cover.url,
    photoSourceUri: cover.photoSourceUri,
    photoCredit: placePhotoCredit(event.place ?? null),
    deletedAt: deletedAtOf(event.deletedAt),
  };
}

/**
 * An API saved place onto the mobile `SavedPlace`: `placeType` -> `type`.
 *
 * The entity carries `createdBy` (a user id) and no name at all, so the
 * name is handed over in args — the roster lookup lives with the caller
 * (`useSavedPlaces` resolves it per render off the cached roster), not
 * the pure mapper. The photo triple follows `toEvent` exactly: the
 * linked place's resolved view, null when the words were typed.
 * `isPinned` crosses as-is — the wire has no `pinnedAt` (Task 5).
 */
export function toSavedPlace(
  place: ApiSavedPlace,
  creatorName = "",
): SavedPlace {
  const cover = coverImage({ place: place.place, id: place.id });
  return {
    id: place.id,
    tripId: place.tripId,
    createdBy: place.createdBy,
    creatorName,
    name: place.name,
    address: place.address,
    type: place.placeType,
    notes: place.notes,
    isPinned: place.isPinned,
    createdAt: iso(place.createdAt),
    placeId: place.place?.placeId ?? null,
    image: cover.url,
    photoSourceUri: cover.photoSourceUri,
    photoCredit: placePhotoCredit(place.place ?? null),
  };
}

/**
 * An accommodation onto `Stay`: `address` -> `place`-side fields stay
 * as-is, times pass through (null = the untimed stay).
 */
export function toStay(accommodation: Accommodation): Stay {
  const cover = coverImage({
    place: accommodation.place,
    id: accommodation.id,
  });
  return {
    id: accommodation.id,
    name: accommodation.name,
    address: accommodation.address,
    placeId: accommodation.place?.placeId ?? null,
    // The detail block's snapshot (`lib/place-rows.ts`): the entity's own
    // stored columns, null when unlinked. Never the place cache: the
    // snapshot must survive cache expiry and Google-side renames.
    placeName: accommodation.placeName ?? null,
    placeAddress: accommodation.placeAddress ?? null,
    placeArea: accommodation.place?.locality ?? null,
    placeCountry: accommodation.place?.country ?? null,
    addressLat: accommodation.addressLat,
    addressLon: accommodation.addressLon,
    description: accommodation.description,
    checkIn: accommodation.checkIn,
    checkOut: accommodation.checkOut,
    image: cover.url,
    photoSourceUri: cover.photoSourceUri,
    photoCredit: placePhotoCredit(accommodation.place ?? null),
    links: (accommodation.links ?? []).map((link) => ({
      url: link.url,
      name: link.name ?? link.url,
    })),
    deletedAt: deletedAtOf(accommodation.deletedAt),
  };
}

/** A member-travel row onto `MockTravel`: both ends of the leg, its mode. */
export function toTravel(travel: MemberTravel): MockTravel {
  return {
    id: travel.id,
    memberId: travel.memberId,
    memberName: travel.memberName ?? "",
    travelType: travel.travelType,
    transportMode: travel.transportMode,
    departureTime: travel.departureTime === null ? null : iso(travel.departureTime),
    departureLocation: travel.departureLocation,
    arrivalTime: travel.arrivalTime === null ? null : iso(travel.arrivalTime),
    arrivalLocation: travel.arrivalLocation,
    flightNumber: travel.flightNumber,
    details: travel.details,
    deletedAt: deletedAtOf(travel.deletedAt),
  };
}

/**
 * A roster row onto `Member`. Phone visibility is server-side (the
 * column arrives only when the viewer may see it), so an absent number
 * maps to "" rather than a guess.
 */
export function toMember(member: MemberWithProfile): Member {
  return {
    id: member.id,
    userId: member.userId,
    name: member.displayName,
    status: member.status,
    isOrganizer: member.isOrganizer,
    phone: member.phoneNumber ?? member.guestPhone ?? "",
    guestPhone: member.guestPhone,
    sharePhone: member.sharePhone ?? false,
    handles: handlesOf(member.handles),
  };
}

/** A notification row onto the mobile `Notification` (1:1 minus userId). */
export function toNotification(notification: ApiNotification): Notification {
  return {
    id: notification.id,
    type: notification.type,
    title: notification.title,
    body: notification.body,
    tripId: notification.tripId,
    data: notification.data,
    readAt: notification.readAt,
    createdAt: notification.createdAt,
  };
}

/** A user onto the flat `Profile` (nested `handles` pass through). */
export function toProfile(user: User): Profile {
  return {
    id: user.id,
    displayName: user.displayName,
    phoneNumber: user.phoneNumber,
    profilePhotoUrl: resolveUploadUrl(user.profilePhotoUrl),
    handles: handlesOf(user.handles),
    timezone: user.timezone,
    temperatureUnit: user.temperatureUnit ?? "fahrenheit",
  };
}

/**
 * An API expense onto the mobile `Payment`.
 *
 * Two things this mapper owns: `date` and `createdAt` cross the wire as
 * ISO strings and go through the private `iso()`, and `note` — a column
 * the client only sees at all because it is in `paymentEntitySchema`,
 * the response serializer — is normalised to an explicit null so the
 * row's second line can test for absence without also testing for
 * `undefined`.
 *
 * The two id spaces pass through untouched and stay distinct:
 * `createdBy` is a user id, `payerMemberId` and every participant's
 * `memberId` are member ids.
 */
export function toPayment(payment: ApiPayment): Payment {
  return {
    id: payment.id,
    tripId: payment.tripId,
    description: payment.description,
    note: payment.note ?? null,
    amount: payment.amount,
    splitScope: payment.splitScope,
    payerMemberId: payment.payerMemberId,
    payerName: payment.payerName ?? "",
    date: iso(payment.date),
    createdBy: payment.createdBy,
    participants: payment.participants.map((participant) => ({
      id: participant.id,
      memberId: participant.memberId,
      name: participant.name ?? "",
      shareAmount: participant.shareAmount,
    })),
    createdAt: iso(payment.createdAt),
  };
}

/**
 * One simplified move onto `BalanceMove`. Amounts stay integer cents;
 * the people are copied rather than passed through so the mobile shape
 * owns its own object identity.
 */
export function toBalance(entry: ApiBalanceEntry): BalanceMove {
  return {
    from: { id: entry.from.id, name: entry.from.name },
    to: { id: entry.to.id, name: entry.to.name },
    amount: entry.amount,
  };
}
