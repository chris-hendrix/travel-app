// Event validation schemas for the Journiful platform

import { z } from "zod";
import { stripControlChars } from "../utils/sanitize";
import {
  placePairFields,
  isCompletePlacePair,
  placePairIncompleteMessage,
} from "./place";
import { linkItemSchema, linksArraySchema } from "./link";
import { placeSummarySchema } from "./place";

/**
 * Base event data schema (without cross-field validation)
 * - Used as the foundation for both create and update schemas
 */
const baseEventSchema = z.object({
  name: z
    .string()
    .min(1, {
      error: "Event name must be at least 1 character",
    })
    .max(255, {
      error: "Event name must not exceed 255 characters",
    })
    .transform(stripControlChars),
  description: z
    .string()
    .max(2000, {
      error: "Description must not exceed 2000 characters",
    })
    .optional(),
  eventType: z.enum(["travel", "food_and_drink", "arts_and_entertainment", "outdoors", "nightlife", "wellness", "shopping", "lodging", "misc"], {
    error: "Event type must be one of: travel, food_and_drink, arts_and_entertainment, outdoors, nightlife, wellness, shopping, lodging, misc",
  }),
  location: z.string().max(500).optional(),
  locationLat: z.number().nullable().optional(),
  locationLon: z.number().nullable().optional(),
  ...placePairFields,
  startTime: z.string().datetime(),
  endTime: z.string().datetime().optional(),
  allDay: z.boolean(),
  timezone: z.string().max(100).optional(),
  links: linksArraySchema.optional(),
});

/**
 * Validates event creation data
 * - name: 1-255 characters (required)
 * - description: max 2000 characters (optional)
 * - eventType: one of "travel", "meal", "activity" (required)
 * - location: string (optional)
 * - startTime: ISO 8601 datetime string (required)
 * - endTime: ISO 8601 datetime string (optional), must be > startTime
 * - allDay: boolean (defaults to false)
 * - links: array of `{ url, name? }` objects, max 10 items (optional)
 */
export const createEventSchema = baseEventSchema.extend({
  allDay: z.boolean().default(false),
})
  .refine(
    (data) => {
      // Cross-field validation: endTime must be > startTime
      if (data.endTime) {
        return new Date(data.endTime) > new Date(data.startTime);
      }
      return true;
    },
    {
      message: "End time must be after start time",
      path: ["endTime"],
    },
  )
  .refine(isCompletePlacePair, {
    message: placePairIncompleteMessage,
    path: ["placeId"],
  });

/**
 * Validates event update data (all fields optional)
 * - Allows partial updates to any event field
 * - Same validation rules as createEventSchema when fields are provided
 */
export const updateEventSchema = baseEventSchema
  .partial()
  .refine(
    (data) => {
      // Cross-field validation: endTime must be > startTime (when both provided)
      if (data.startTime && data.endTime) {
        return new Date(data.endTime) > new Date(data.startTime);
      }
      return true;
    },
    {
      message: "End time must be after start time",
      path: ["endTime"],
    },
  )
  .refine(isCompletePlacePair, {
    message: placePairIncompleteMessage,
    path: ["placeId"],
  });

// --- Response schemas ---

/** Event entity as returned by the API */
const eventEntitySchema = z.object({
  id: z.string(),
  tripId: z.string(),
  createdBy: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  eventType: z.enum(["travel", "food_and_drink", "arts_and_entertainment", "outdoors", "nightlife", "wellness", "shopping", "lodging", "misc"]),
  location: z.string().nullable(),
  locationLat: z.number().nullable(),
  locationLon: z.number().nullable(),
  startTime: z.date(),
  endTime: z.date().nullable(),
  allDay: z.boolean(),
  links: z.array(linkItemSchema).nullable(),
  place: placeSummarySchema.nullable(),
  placeName: z.string().nullable(),
  placeAddress: z.string().nullable(),
  deletedAt: z.date().nullable(),
  deletedBy: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  creatorAttending: z.boolean().optional(),
  creatorName: z.string().optional(),
  creatorProfilePhotoUrl: z.string().nullable().optional(),
});

/** GET /api/trips/:tripId/events - Event list */
export const eventListResponseSchema = z.object({
  success: z.literal(true),
  events: z.array(eventEntitySchema),
});

/** GET/POST/PUT/restore single event */
export const eventResponseSchema = z.object({
  success: z.literal(true),
  event: eventEntitySchema,
});

// Inferred TypeScript types from schemas
export type CreateEventInput = z.infer<typeof createEventSchema>;
export type UpdateEventInput = z.infer<typeof updateEventSchema>;
