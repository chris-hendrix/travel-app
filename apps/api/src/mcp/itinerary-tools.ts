import {
  createEventSchema, updateEventSchema,
  createAccommodationSchema, updateAccommodationSchema,
} from "@journiful/shared/schemas";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { McpToolError, type McpToolRegistry } from "./tool-registry.js";

const id = z.string().uuid();
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { ...read, readOnlyHint: false, idempotentHint: false } as const;

async function requireItineraryAccess(app: FastifyInstance, userId: string, tripId: string) {
  const trip = await app.tripService.getTripById(tripId, userId);
  if (!trip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
  if (!trip.isOrganizer && trip.isPreview) throw new McpToolError("PREVIEW_ACCESS_ONLY", "Full itinerary access requires Going RSVP status.");
}

export function registerItineraryTools(registry: McpToolRegistry): void {
  registry.register("list_trip_events", { title: "List trip events", description: "List events on a trip. Full itinerary access requires organizer or Going status.", inputSchema: z.strictObject({ tripId: id }), annotations: read, scope: "journiful:read" }, async ({ tripId }, { app, userId }) => {
    await requireItineraryAccess(app, userId, tripId);
    const events = await app.eventService.getEventsByTrip(tripId);
    return { summary: `${events.length} event(s) on the trip.`, data: { events } };
  });
  registry.register("get_trip_event", { title: "View trip event", description: "View an event by ID, subject to its parent trip access.", inputSchema: z.strictObject({ eventId: id }), annotations: read, scope: "journiful:read" }, async ({ eventId }, { app, userId }) => {
    const event = await app.eventService.getEvent(eventId);
    if (!event) throw new McpToolError("EVENT_NOT_FOUND", "Event not found.");
    await requireItineraryAccess(app, userId, event.tripId);
    return { summary: event.name, data: { event } };
  });
  registry.register("create_trip_event", { title: "Create trip event", description: "Create an event on a trip. Organizers and members allowed by trip settings may add events.", inputSchema: z.strictObject({ tripId: id, event: createEventSchema }), annotations: write, scope: "journiful:write" }, async ({ tripId, event: input }, { app, userId }) => {
    if (!await app.tripService.getTripById(tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const event = await app.eventService.createEvent(userId, tripId, input);
    return { summary: `Created event: ${event.name}.`, data: { event } };
  });
  registry.register("update_trip_event", { title: "Update trip event", description: "Update an event when allowed by the event creator or organizer rules.", inputSchema: z.strictObject({ eventId: id, changes: updateEventSchema }), annotations: write, scope: "journiful:write" }, async ({ eventId, changes }, { app, userId }) => {
    const current = await app.eventService.getEvent(eventId);
    if (!current) throw new McpToolError("EVENT_NOT_FOUND", "Event not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const event = await app.eventService.updateEvent(userId, eventId, changes);
    return { summary: `Updated event: ${event.name}.`, data: { event } };
  });
  registry.register("delete_trip_event", { title: "Delete trip event", description: "Soft-delete an event when authorized.", inputSchema: z.strictObject({ eventId: id }), annotations: { ...write, destructiveHint: true }, scope: "journiful:write" }, async ({ eventId }, { app, userId }) => {
    const current = await app.eventService.getEvent(eventId);
    if (!current) throw new McpToolError("EVENT_NOT_FOUND", "Event not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    await app.eventService.deleteEvent(userId, eventId);
    return { summary: "Deleted event.", data: { eventId } };
  });

  registry.register("list_trip_stays", { title: "List trip stays", description: "List stays on a trip. Full itinerary access requires organizer or Going status.", inputSchema: z.strictObject({ tripId: id }), annotations: read, scope: "journiful:read" }, async ({ tripId }, { app, userId }) => {
    await requireItineraryAccess(app, userId, tripId);
    const stays = await app.accommodationService.getAccommodationsByTrip(tripId);
    return { summary: `${stays.length} stay(s) on the trip.`, data: { stays } };
  });
  registry.register("get_trip_stay", { title: "View trip stay", description: "View a stay by ID, subject to its parent trip access.", inputSchema: z.strictObject({ stayId: id }), annotations: read, scope: "journiful:read" }, async ({ stayId }, { app, userId }) => {
    const stay = await app.accommodationService.getAccommodation(stayId);
    if (!stay) throw new McpToolError("ACCOMMODATION_NOT_FOUND", "Stay not found.");
    await requireItineraryAccess(app, userId, stay.tripId);
    return { summary: stay.name, data: { stay } };
  });
  registry.register("create_trip_stay", { title: "Create trip stay", description: "Create a stay on a trip. Organizers only.", inputSchema: z.strictObject({ tripId: id, stay: createAccommodationSchema }), annotations: write, scope: "journiful:write" }, async ({ tripId, stay: input }, { app, userId }) => {
    if (!await app.tripService.getTripById(tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const stay = await app.accommodationService.createAccommodation(userId, tripId, input);
    return { summary: `Created stay: ${stay.name}.`, data: { stay } };
  });
  registry.register("update_trip_stay", { title: "Update trip stay", description: "Update a stay. Organizers only.", inputSchema: z.strictObject({ stayId: id, changes: updateAccommodationSchema }), annotations: write, scope: "journiful:write" }, async ({ stayId, changes }, { app, userId }) => {
    const current = await app.accommodationService.getAccommodation(stayId);
    if (!current) throw new McpToolError("ACCOMMODATION_NOT_FOUND", "Stay not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const stay = await app.accommodationService.updateAccommodation(userId, stayId, changes);
    return { summary: `Updated stay: ${stay.name}.`, data: { stay } };
  });
  registry.register("delete_trip_stay", { title: "Delete trip stay", description: "Soft-delete a stay. Organizers only.", inputSchema: z.strictObject({ stayId: id }), annotations: { ...write, destructiveHint: true }, scope: "journiful:write" }, async ({ stayId }, { app, userId }) => {
    const current = await app.accommodationService.getAccommodation(stayId);
    if (!current) throw new McpToolError("ACCOMMODATION_NOT_FOUND", "Stay not found.");
    if (!await app.tripService.getTripById(current.tripId, userId)) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    await app.accommodationService.deleteAccommodation(userId, stayId);
    return { summary: "Deleted stay.", data: { stayId } };
  });
}
