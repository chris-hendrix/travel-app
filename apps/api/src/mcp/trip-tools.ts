import { createTripSchema, updateTripSchema, cursorPaginationSchema } from "@journiful/shared/schemas";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { McpToolError, type McpToolRegistry } from "./tool-registry.js";

const tripIdSchema = z.string().uuid();
const listSchema = cursorPaginationSchema.extend({ query: z.string().trim().max(100).optional() }).strict();
const { coOrganizerPhones: _coOrganizerPhones, ...tripFields } = createTripSchema.shape;
const createSchema = z.strictObject({ ...tripFields, coOrganizerPhones: z.never().optional() }).superRefine((input, context) => {
  const parsed = createTripSchema.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      context.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  }
});
const updateShape = Object.fromEntries(
  Object.entries(updateTripSchema.shape).map(([key, field]) => [key, field.optional()]),
);
// Zod 4 applies defaults inside optional fields when the key is absent. An
// update must distinguish omitted values from explicit false values.
const updateSchema = z.strictObject({
  ...updateShape,
  allowMembersToAddEvents: z.boolean().optional(),
  showAllMembers: z.boolean().optional(),
});
const updateInputSchema = z.strictObject({ tripId: tripIdSchema, ...updateSchema.shape })
  .superRefine(({ tripId: _tripId, ...changes }, context) => {
    const parsed = updateTripSchema.safeParse(changes);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        context.addIssue({ code: "custom", path: issue.path, message: issue.message });
      }
    }
  });
const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const writeAnnotations = { ...annotations, readOnlyHint: false, idempotentHint: false };

function tripUrl(app: FastifyInstance, tripId: string) {
  const origin = app.config.FRONTEND_URL.split(",")[0]?.trim() || "https://journiful.app";
  const url = new URL("/trips/detail", origin);
  url.searchParams.set("id", tripId);
  return url.toString();
}

export function registerTripTools(registry: McpToolRegistry): void {
  registry.register("list_trips", {
    title: "List Journiful trips",
    description: "Search and page through trips you belong to. Results include a link to each trip in Journiful.",
    inputSchema: listSchema,
    annotations,
    scope: "journiful:read",
  }, async ({ query, cursor, limit }, { app, userId }) => {
    const result = await app.tripService.getUserTrips(userId, cursor, limit, query);
    let data = result.data;
    const trips = data.map((trip) => ({ ...trip, url: tripUrl(app, trip.id) }));
    return {
      summary: trips.length ? trips.map((trip) => `${trip.name} in ${trip.destination}: ${tripUrl(app, trip.id)}`).join("\n") : "No matching trips.",
      data: { trips, total: result.meta.total, limit: result.meta.limit, hasMore: result.meta.hasMore, nextCursor: result.meta.nextCursor },
    };
  });

  registry.register("get_trip", {
    title: "View a Journiful trip",
    description: "View a trip you belong to. Members who have not RSVP'd Going receive the trip preview.",
    inputSchema: z.strictObject({ tripId: tripIdSchema }),
    annotations,
    scope: "journiful:read",
  }, async ({ tripId }, { app, userId }) => {
    const result = await app.tripService.getTripById(tripId, userId);
    if (!result) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const { isPreview, userRsvpStatus, isOrganizer, ...trip } = result;
    return {
      summary: `${trip.name} in ${trip.destination}: ${tripUrl(app, trip.id)}`,
      data: { trip: { ...trip, organizers: trip.organizers?.map(({ id, displayName, profilePhotoUrl, timezone }) => ({ id, displayName, profilePhotoUrl, timezone })), url: tripUrl(app, trip.id) }, isPreview, userRsvpStatus, isOrganizer },
    };
  });

  registry.register("create_trip", {
    title: "Create a Journiful trip",
    description: "Create a trip with you as its organizer. Add members separately after creation.",
    inputSchema: createSchema,
    annotations: writeAnnotations,
    scope: "journiful:write",
  }, async (input, { app, userId }) => {
    const trip = await app.tripService.createTrip(userId, input);
    const url = tripUrl(app, trip.id);
    return { summary: `Created ${trip.name} in ${trip.destination}: ${url}`, data: { trip: { ...trip, url } } };
  });

  registry.register("update_trip", {
    title: "Update a Journiful trip",
    description: "Update fields on a trip you organize. Only supplied fields are changed.",
    inputSchema: updateInputSchema,
    annotations: writeAnnotations,
    scope: "journiful:write",
  }, async ({ tripId, ...changes }, { app, userId }) => {
    const visibleTrip = await app.tripService.getTripById(tripId, userId);
    if (!visibleTrip) throw new McpToolError("TRIP_NOT_FOUND", "Trip not found.");
    const trip = await app.tripService.updateTrip(tripId, userId, changes);
    const url = tripUrl(app, trip.id);
    return { summary: `Updated ${trip.name}: ${url}`, data: { trip: { ...trip, url } } };
  });
}
