import { createSavedPlaceSchema, updateSavedPlaceSchema } from "@journiful/shared/schemas";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { lookupPlacesAutocomplete, lookupPlaceDetails, PlacesError } from "@/services/places.service.js";
import { eventTypeForPlace } from "@journiful/shared/utils";
import { McpToolError, type McpToolRegistry } from "./tool-registry.js";
import { LookupRateLimitError } from "@/services/lookup-budget.service.js";

const id = z.string().uuid();
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { ...read, readOnlyHint: false, idempotentHint: false } as const;
const update = { ...write, destructiveHint: true, idempotentHint: true } as const;
const setState = { ...write, idempotentHint: true } as const;
const searchPlacesSchema = z.strictObject({
  q: z.string().trim().min(2).max(200),
  lat: z.number().min(-90).max(90).optional(),
  lon: z.number().min(-180).max(180).optional(),
  country: z.string().regex(/^[A-Za-z]{2}$/).transform((country) => country.toUpperCase()).optional(),
  sessionToken: z.uuid().optional(),
}).superRefine(({ lat, lon }, context) => {
  if ((lat === undefined) !== (lon === undefined)) {
    context.addIssue({ code: "custom", path: [lat === undefined ? "lat" : "lon"], message: "Provide lat and lon together." });
  }
});
const placeDetailsSchema = z.strictObject({
  placeId: z.string().trim().min(1).max(512),
  sessionToken: z.uuid(),
  shortName: z.string().trim().min(1).max(255),
  types: z.array(z.string().max(100)).max(20).optional(),
});

export function registerPlaceTools(registry: McpToolRegistry): void {
  registry.register("search_places", {
    title: "Search places",
    description: "Search Google Places for selectable destination or location candidates. The query and optional location bias are sent to Google Places. Reuse the returned session token when resolving a candidate.",
    inputSchema: searchPlacesSchema,
    annotations: { ...read, openWorldHint: true },
    scope: "journiful:read",
  }, async ({ q, lat, lon, country, sessionToken }, { app, userId }) => {
    const apiKey = app.config.GOOGLE_MAPS_API_KEY;
    if (!apiKey) throw new McpToolError("PLACE_PROVIDER_UNAVAILABLE", "Google Places is not configured for this server.");
    const token = sessionToken ?? randomUUID();
    try {
      const places = await lookupPlacesAutocomplete({
        input: q,
        sessionToken: token,
        lat,
        lon,
        country,
        apiKey,
        db: app.db,
        userId,
      });
      return {
        summary: places.length ? `Found ${places.length} place candidate(s).` : "No matching places found.",
        data: { places, sessionToken: token },
      };
    } catch (error) {
      if (error instanceof LookupRateLimitError) {
        throw new McpToolError(error.code, error.message);
      }
      if (error instanceof PlacesError) {
        throw new McpToolError("PLACE_PROVIDER_UNAVAILABLE", "Google Places could not complete the search. You can continue with a typed location.");
      }
      throw error;
    }
  });

  registry.register("get_place_details", {
    title: "Resolve a selected place",
    description: "Resolve a selected Google Places candidate with the session token from search. The selected place ID is sent to Google Places. Keep the candidate short name as the place name in the form.",
    inputSchema: placeDetailsSchema,
    annotations: { ...read, openWorldHint: true },
    scope: "journiful:read",
  }, async ({ placeId, sessionToken, shortName, types = [] }, { app, userId }) => {
    const apiKey = app.config.GOOGLE_MAPS_API_KEY;
    if (!apiKey) throw new McpToolError("PLACE_PROVIDER_UNAVAILABLE", "Google Places is not configured for this server.");
    try {
      const details = await lookupPlaceDetails({ placeId, sessionToken, apiKey, db: app.db, userId });
      return {
        summary: `Selected ${shortName}${details.address ? `, ${details.address}` : ""}.`,
        data: {
          place: {
            placeProvider: "google",
            placeId: details.placeId,
            name: shortName,
            address: details.address,
            lat: details.lat,
            lon: details.lon,
            country: details.country,
            locality: details.locality,
          },
          categoryHint: eventTypeForPlace(types),
          sessionToken,
        },
      };
    } catch (error) {
      if (error instanceof LookupRateLimitError) {
        throw new McpToolError(error.code, error.message);
      }
      if (error instanceof PlacesError) {
        throw new McpToolError("PLACE_PROVIDER_UNAVAILABLE", "Google Places could not resolve this candidate. Choose another candidate or continue with a typed location.");
      }
      throw error;
    }
  });

  registry.register("list_trip_places", { title: "List trip places", description: "List saved places for a trip, including organizer pins.", inputSchema: z.strictObject({ tripId: id }), annotations: read, scope: "journiful:read" }, async ({ tripId }, { app, userId }) => {
    if (!await app.tripService.getTripById(tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const places = await app.savedPlaceService.getSavedPlacesByTrip(tripId, app.placeCache, "list", userId);
    return {
      summary: `${places.length} saved place(s).`,
      data: { places: places.map(({ createdBy: _createdBy, createdAt: _createdAt, updatedAt: _updatedAt, ...place }) => place) },
    };
  });
  registry.register("save_trip_place", { title: "Save a trip place", description: "Save a place to a trip. Any trip member may save places.", inputSchema: z.strictObject({ tripId: id, place: createSavedPlaceSchema }), annotations: write, scope: "journiful:write" }, async ({ tripId, place }, { app, userId }) => {
    if (!await app.tripService.getTripById(tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const savedPlace = await app.savedPlaceService.createSavedPlace(userId, tripId, place);
    const { createdBy: _createdBy, createdAt: _createdAt, updatedAt: _updatedAt, ...safePlace } = savedPlace;
    return { summary: `Saved ${savedPlace.name}.`, data: { place: safePlace } };
  });
  registry.register("update_trip_place", { title: "Update a trip place", description: "Edit a place you saved or a place on a trip you organize. Supplied fields replace their current values.", inputSchema: z.strictObject({ placeId: id, changes: updateSavedPlaceSchema }), annotations: update, scope: "journiful:write" }, async ({ placeId, changes }, { app, userId }) => {
    const current = await app.savedPlaceService.getSavedPlace(placeId);
    if (!current || !await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("SAVED_PLACE_NOT_FOUND", "Saved place not found.");
    const place = await app.savedPlaceService.updateSavedPlace(userId, placeId, changes);
    const { createdBy: _createdBy, createdAt: _createdAt, updatedAt: _updatedAt, ...safePlace } = place;
    return { summary: `Updated ${place.name}.`, data: { place: safePlace } };
  });
  registry.register("delete_trip_place", { title: "Remove a trip place", description: "Remove a place you saved or a place on a trip you organize.", inputSchema: z.strictObject({ placeId: id }), annotations: { ...write, destructiveHint: true }, scope: "journiful:write" }, async ({ placeId }, { app, userId }) => {
    const current = await app.savedPlaceService.getSavedPlace(placeId);
    if (!current || !await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("SAVED_PLACE_NOT_FOUND", "Saved place not found.");
    await app.savedPlaceService.deleteSavedPlace(userId, placeId);
    return { summary: "Removed saved place.", data: { placeId } };
  });
  registry.register("pin_trip_place", { title: "Pin a trip place", description: "Set whether a saved place is pinned. Organizers only. Repeating the same value leaves the pin unchanged.", inputSchema: z.strictObject({ placeId: id, pinned: z.boolean() }), annotations: setState, scope: "journiful:write" }, async ({ placeId, pinned }, { app, userId }) => {
    const current = await app.savedPlaceService.getSavedPlace(placeId);
    if (!current || !await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("SAVED_PLACE_NOT_FOUND", "Saved place not found.");
    const place = await app.savedPlaceService.setSavedPlacePinned(userId, placeId, pinned);
    const { createdBy: _createdBy, createdAt: _createdAt, updatedAt: _updatedAt, ...safePlace } = place;
    return { summary: `${pinned ? "Pinned" : "Unpinned"} ${place.name}.`, data: { place: safePlace } };
  });
}
