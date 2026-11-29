import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "@/config/env.js";
import { buildTestApp } from "../helpers.js";
import { callMcpTool, createMcpTestAccount, MCP_TEST_ORIGIN } from "../mcp-helpers.js";

type Account = Awaited<ReturnType<typeof createMcpTestAccount>>;
// MCP structured results are dynamic JSON; the assertions inspect tool-specific shapes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolResponse = { result: { isError?: boolean; structuredContent: Record<string, any> } };

const originalEnv = { ...env };
let app: FastifyInstance;
let organizer: Account;

beforeAll(async () => {
  vi.stubEnv("GEOCODING_STUB", "false");
  env.MCP_ENABLED = true;
  env.MCP_PUBLIC_ORIGIN = MCP_TEST_ORIGIN;
  env.FRONTEND_URL = "http://localhost:8081";
  env.GOOGLE_MAPS_API_KEY = "test-google-key";
  app = await buildTestApp();
  organizer = await createMcpTestAccount(app);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await app?.close();
  Object.assign(env, originalEnv);
});

describe("MCP place form parity", () => {
  it("searches, resolves, and saves a selected place through trip, event, stay, and saved-place forms", async () => {
    const fetchMock = vi.fn().mockImplementation((input: string | URL) => {
      if (String(input).includes("places:autocomplete")) {
        return new Response(JSON.stringify({ suggestions: [{ placePrediction: {
          placeId: "mcp-form-place-1",
          text: { text: "Cafe Lisboa, Lisbon, Portugal" },
          structuredFormat: { mainText: { text: "Cafe Lisboa" }, secondaryText: { text: "Lisbon, Portugal" } },
          types: ["restaurant"],
        } }] }), { status: 200 });
      }
      if (String(input).includes("maps.googleapis.com/maps/api/timezone/json")) {
        return new Response(JSON.stringify({ timeZoneId: "Europe/Lisbon", status: "OK" }), { status: 200 });
      }
      return new Response(JSON.stringify({
        id: "mcp-form-place-1",
        formattedAddress: "Rua Augusta 100, Lisbon, Portugal",
        location: { latitude: 38.711, longitude: -9.137 },
        addressComponents: [
          { longText: "Portugal", shortText: "PT", types: ["country"], languageCode: "en" },
          { longText: "Lisbon", shortText: "Lisbon", types: ["locality"], languageCode: "en" },
        ],
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const search = await callMcpTool(app, organizer.token, "search_places", {
      q: "Cafe Lisboa", country: "PT",
    });
    const candidates = search.json<ToolResponse>().result.structuredContent;
    expect(candidates.places).toHaveLength(1);
    const candidate = candidates.places[0];
    const resolved = await callMcpTool(app, organizer.token, "get_place_details", {
      placeId: candidate.placeId,
      sessionToken: candidates.sessionToken,
      shortName: candidate.shortName,
      types: candidate.types,
    });
    const detailResult = resolved.json<ToolResponse>().result.structuredContent;
    expect(detailResult.categoryHint).toBe("food_and_drink");
    const place = detailResult.place;
    expect(place).toMatchObject({
      placeProvider: "google", placeId: "mcp-form-place-1", name: "Cafe Lisboa",
      address: "Rua Augusta 100, Lisbon, Portugal", lat: 38.711, lon: -9.137,
    });
    const tripResponse = await callMcpTool(app, organizer.token, "create_trip", {
      name: "Lisbon food weekend",
      destination: "Lisbon, Portugal",
      timezone: "UTC",
      placeProvider: place.placeProvider,
      placeId: place.placeId,
      placeName: place.name,
      placeAddress: place.address,
      destinationLat: place.lat,
      destinationLon: place.lon,
    });
    expect(tripResponse.json<ToolResponse>().result.isError).toBeUndefined();
    const timezoneRequest = fetchMock.mock.calls.find(([input]) => String(input).includes("maps.googleapis.com/maps/api/timezone/json"));
    expect(String(timezoneRequest?.[0])).toContain("location=38.711%2C-9.137");
    const trip = tripResponse.json<ToolResponse>().result.structuredContent.trip;
    expect(trip).toMatchObject({
      destination: "Lisbon, Portugal", placeProvider: "google", placeId: place.placeId,
      placeName: "Cafe Lisboa", placeAddress: place.address,
      destinationLat: 38.711, destinationLon: -9.137, preferredTimezone: "Europe/Lisbon",
    });
    const tripUpdate = await callMcpTool(app, organizer.token, "update_trip", {
      tripId: trip.id, name: "Lisbon food trip",
    });
    expect(tripUpdate.json<ToolResponse>().result.structuredContent.trip).toMatchObject({
      placeId: place.placeId, placeName: place.name, destinationLat: 38.711,
    });

    const eventResponse = await callMcpTool(app, organizer.token, "create_trip_event", {
      tripId: trip.id,
      event: {
        name: "Dinner at Cafe Lisboa", eventType: detailResult.categoryHint,
        startTime: "2032-08-01T19:00:00.000Z", location: place.name,
        placeProvider: place.placeProvider, placeId: place.placeId,
        placeName: place.name, placeAddress: place.address,
        locationLat: place.lat, locationLon: place.lon,
      },
    });
    const event = eventResponse.json<ToolResponse>().result.structuredContent.event;
    expect(eventResponse.json<ToolResponse>().result.isError).toBeUndefined();
    expect(event).toMatchObject({
      eventType: "food_and_drink", location: "Cafe Lisboa", placeProvider: "google",
      placeId: place.placeId, placeName: place.name, placeAddress: place.address,
      locationLat: 38.711, locationLon: -9.137,
    });
    const eventUpdate = await callMcpTool(app, organizer.token, "update_trip_event", {
      eventId: event.id, changes: { name: "Dinner at the cafe" },
    });
    expect(eventUpdate.json<ToolResponse>().result.structuredContent.event).toMatchObject({
      placeId: place.placeId, placeName: place.name, locationLat: 38.711,
    });

    const stayResponse = await callMcpTool(app, organizer.token, "create_trip_stay", {
      tripId: trip.id,
      stay: {
        name: "Lisbon hotel", address: place.address,
        placeProvider: place.placeProvider, placeId: place.placeId,
        placeName: place.name, placeAddress: place.address,
        addressLat: place.lat, addressLon: place.lon,
      },
    });
    const stay = stayResponse.json<ToolResponse>().result.structuredContent.stay;
    expect(stayResponse.json<ToolResponse>().result.isError).toBeUndefined();
    expect(stay).toMatchObject({
      address: place.address, placeProvider: "google", placeId: place.placeId,
      placeName: place.name, placeAddress: place.address, addressLat: 38.711, addressLon: -9.137,
    });
    const stayUpdate = await callMcpTool(app, organizer.token, "update_trip_stay", {
      stayId: stay.id, changes: { name: "Lisbon hotel stay" },
    });
    expect(stayUpdate.json<ToolResponse>().result.structuredContent.stay).toMatchObject({
      placeId: place.placeId, placeName: place.name, addressLat: 38.711,
    });

    const savedPlaceResponse = await callMcpTool(app, organizer.token, "save_trip_place", {
      tripId: trip.id,
      place: {
        name: place.name, address: place.address, placeType: detailResult.categoryHint,
        placeProvider: place.placeProvider, placeId: place.placeId,
      },
    });
    const savedPlace = savedPlaceResponse.json<ToolResponse>().result.structuredContent.place;
    expect(savedPlaceResponse.json<ToolResponse>().result.isError).toBeUndefined();
    expect(savedPlace).toMatchObject({ name: "Cafe Lisboa", address: place.address, placeType: "food_and_drink" });
    const savedPlaceUpdate = await callMcpTool(app, organizer.token, "update_trip_place", {
      placeId: savedPlace.id, changes: { notes: "Book ahead" },
    });
    expect(savedPlaceUpdate.json<ToolResponse>().result.structuredContent.place).toMatchObject({
      placeType: "food_and_drink", name: "Cafe Lisboa", address: place.address,
    });

    const typed = await callMcpTool(app, organizer.token, "save_trip_place", {
      tripId: trip.id, place: { name: "Neighborhood bakery", address: "Rua do Sol, Lisbon" },
    });
    expect(typed.json<ToolResponse>().result.structuredContent.place).toMatchObject({
      name: "Neighborhood bakery", address: "Rua do Sol, Lisbon", placeType: "misc",
    });
    expect(typed.json<ToolResponse>().result.structuredContent.place.placeId).toBeNull();

    const readTrip = await callMcpTool(app, organizer.token, "get_trip", { tripId: trip.id });
    expect(readTrip.json<ToolResponse>().result.structuredContent.trip).toMatchObject({
      placeId: place.placeId, placeName: place.name, destinationLat: 38.711, destinationLon: -9.137,
    });
  });
});
