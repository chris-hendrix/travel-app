import { createSavedPlaceSchema, updateSavedPlaceSchema } from "@journiful/shared/schemas";
import { z } from "zod";
import { McpToolError, type McpToolRegistry } from "./tool-registry.js";

const id = z.string().uuid();
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { ...read, readOnlyHint: false, idempotentHint: false } as const;

export function registerPlaceTools(registry: McpToolRegistry): void {
  registry.register("list_trip_places", { title: "List trip places", description: "List saved places for a trip, including organizer pins.", inputSchema: z.strictObject({ tripId: id }), annotations: read, scope: "journiful:read" }, async ({ tripId }, { app, userId }) => {
    if (!await app.tripService.getTripById(tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const places = await app.savedPlaceService.getSavedPlacesByTrip(tripId, app.placeCache, "list");
    return { summary: `${places.length} saved place(s).`, data: { places } };
  });
  registry.register("save_trip_place", { title: "Save a trip place", description: "Save a place to a trip. Any trip member may save places.", inputSchema: z.strictObject({ tripId: id, place: createSavedPlaceSchema }), annotations: write, scope: "journiful:write" }, async ({ tripId, place }, { app, userId }) => {
    if (!await app.tripService.getTripById(tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const savedPlace = await app.savedPlaceService.createSavedPlace(userId, tripId, place);
    return { summary: `Saved ${savedPlace.name}.`, data: { place: savedPlace } };
  });
  registry.register("update_trip_place", { title: "Update a trip place", description: "Edit a place you saved or a place on a trip you organize.", inputSchema: z.strictObject({ placeId: id, changes: updateSavedPlaceSchema }), annotations: write, scope: "journiful:write" }, async ({ placeId, changes }, { app, userId }) => {
    const current = await app.savedPlaceService.getSavedPlace(placeId);
    if (!current) throw new McpToolError("SAVED_PLACE_NOT_FOUND", "Saved place not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const place = await app.savedPlaceService.updateSavedPlace(userId, placeId, changes);
    return { summary: `Updated ${place.name}.`, data: { place } };
  });
  registry.register("delete_trip_place", { title: "Remove a trip place", description: "Remove a place you saved or a place on a trip you organize.", inputSchema: z.strictObject({ placeId: id }), annotations: { ...write, destructiveHint: true }, scope: "journiful:write" }, async ({ placeId }, { app, userId }) => {
    const current = await app.savedPlaceService.getSavedPlace(placeId);
    if (!current) throw new McpToolError("SAVED_PLACE_NOT_FOUND", "Saved place not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    await app.savedPlaceService.deleteSavedPlace(userId, placeId);
    return { summary: "Removed saved place.", data: { placeId } };
  });
  registry.register("pin_trip_place", { title: "Pin a trip place", description: "Pin or unpin a saved place. Organizers only.", inputSchema: z.strictObject({ placeId: id, pinned: z.boolean() }), annotations: write, scope: "journiful:write" }, async ({ placeId, pinned }, { app, userId }) => {
    const current = await app.savedPlaceService.getSavedPlace(placeId);
    if (!current) throw new McpToolError("SAVED_PLACE_NOT_FOUND", "Saved place not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const place = await app.savedPlaceService.setSavedPlacePinned(userId, placeId, pinned);
    return { summary: `${pinned ? "Pinned" : "Unpinned"} ${place.name}.`, data: { place } };
  });
}
