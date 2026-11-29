import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { env } from "@/config/env.js";
import { buildTestApp } from "../helpers.js";
import { callMcpTool, createMcpTestAccount, MCP_TEST_ORIGIN } from "../mcp-helpers.js";

type ToolResponse = { result: { isError?: boolean; structuredContent: { error?: { code: string }; places?: unknown[] } } };
const originalEnv = { ...env };
let app: FastifyInstance;

beforeAll(async () => {
  env.MCP_ENABLED = true;
  env.MCP_PUBLIC_ORIGIN = MCP_TEST_ORIGIN;
  env.GOOGLE_MAPS_API_KEY = "test-places-key";
  app = await buildTestApp();
});

afterAll(async () => {
  await app?.close();
  Object.assign(env, originalEnv);
});

describe("Places cache budget and record hiding", () => {
  it("charges REST and MCP cold reads to one account budget and hides inaccessible direct records", async () => {
    const owner = await createMcpTestAccount(app);
    const outsider = await createMcpTestAccount(app);
    const trip = await app.tripService.createTrip(owner.user.id, {
      name: `Budget trip ${randomUUID()}`, destination: "Lisbon", timezone: "Europe/Lisbon",
    });
    const placeA = `mcp-rest-a-${randomUUID()}`;
    const placeB = `mcp-rest-b-${randomUUID()}`;
    await app.savedPlaceService.createSavedPlace(owner.user.id, trip.id, {
      name: "REST place", placeProvider: "google", placeId: placeA,
    });
    await app.savedPlaceService.createSavedPlace(owner.user.id, trip.id, {
      name: "MCP place", placeProvider: "google", placeId: placeB,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      id: "provider-id", formattedAddress: "Lisbon", addressComponents: [],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const key = `lookup:places:${owner.user.id}`;
    try {
      await app.db.execute(sql`INSERT INTO rate_limit_entries (key, count, expires_at)
        VALUES (${key}, 99, now() + interval '1 minute')
        ON CONFLICT (key) DO UPDATE SET count = 99, expires_at = now() + interval '1 minute'`);
      app.config.GOOGLE_MAPS_API_KEY = "test-places-key";
      const rest = await app.inject({
        method: "GET", url: `/api/trips/${trip.id}/saved-places`,
        cookies: { auth_token: app.jwt.sign({ sub: owner.user.id }) },
      });
      expect(rest.statusCode).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const mcp = await callMcpTool(app, owner.token, "list_trip_places", { tripId: trip.id });
      expect(mcp.json<ToolResponse>().result.isError).toBeUndefined();
      // REST used the last available lookup; MCP's distinct cold miss is
      // denied by the same account counter and degrades to stored text.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const counter = await app.db.execute<{ count: number }>(sql`SELECT count FROM rate_limit_entries WHERE key = ${key}`);
      expect(Number(counter.rows[0]?.count)).toBe(102);

      const hidden = await callMcpTool(app, outsider.token, "get_trip_event", { eventId: randomUUID() });
      const foreignEvent = await app.eventService.createEvent(owner.user.id, trip.id, {
        name: "Private", eventType: "misc", startTime: "2032-01-01T12:00:00Z",
      });
      const hiddenExisting = await callMcpTool(app, outsider.token, "get_trip_event", { eventId: foreignEvent.id });
      expect(hidden.json<ToolResponse>().result.structuredContent.error?.code).toBe("EVENT_NOT_FOUND");
      expect(hiddenExisting.json<ToolResponse>().result.structuredContent.error?.code).toBe("EVENT_NOT_FOUND");
    } finally {
      fetchSpy.mockRestore();
      await app.db.execute(sql`DELETE FROM rate_limit_entries WHERE key = ${key}`);
    }
  });
});
