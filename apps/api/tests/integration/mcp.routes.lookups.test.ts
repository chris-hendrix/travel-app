import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "@/config/env.js";
import { rateLimitEntries } from "@/db/schema/index.js";
import { eq } from "drizzle-orm";
import { buildTestApp } from "../helpers.js";
import { callMcpTool, createMcpTestAccount, MCP_TEST_ORIGIN } from "../mcp-helpers.js";

type Account = Awaited<ReturnType<typeof createMcpTestAccount>>;
// MCP structured results are dynamic JSON; the assertions inspect tool-specific shapes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolResponse = { result: { isError?: boolean; content: { type: string; text: string }[]; structuredContent: Record<string, any> } };

const originalEnv = { ...env };
let app: FastifyInstance;
let account: Account;
let readOnlyAccount: Account;

beforeAll(async () => {
  env.MCP_ENABLED = true;
  env.MCP_PUBLIC_ORIGIN = MCP_TEST_ORIGIN;
  env.FRONTEND_URL = "http://localhost:8081";
  app = await buildTestApp();
  account = await createMcpTestAccount(app);
  readOnlyAccount = await createMcpTestAccount(app, "journiful:read");
  app.config.GOOGLE_MAPS_API_KEY = "test-google-key";
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app?.close();
  Object.assign(env, originalEnv);
});

function mockAutocomplete(suggestions: unknown[]) {
  const fetchMock = vi.fn().mockImplementation(() => new Response(JSON.stringify({ suggestions }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("MCP provider lookups", () => {
  it("looks up a flight without writing travel and distinguishes found, missing, and unavailable results", async () => {
    const lookup = vi.spyOn(app.flightService, "lookupFlight");
    const foundFlight = {
      departureAirport: { iata: "JFK", name: "John F. Kennedy International Airport" },
      departureTime: "2032-06-01T08:00-04:00",
      arrivalAirport: { iata: "LIS", name: "Lisbon Airport" },
      arrivalTime: "2032-06-01T20:00+01:00",
    };
    lookup
      .mockResolvedValueOnce({ available: true, flight: foundFlight })
      .mockResolvedValueOnce({ available: true, flight: null })
      .mockResolvedValueOnce({ available: false });

    const found = await callMcpTool(app, readOnlyAccount.token, "lookup_flight", {
      flightNumber: "ua123", date: "2032-06-01",
    });
    expect(found.json<ToolResponse>().result.structuredContent).toEqual({ available: true, flight: foundFlight });
    expect(found.json<ToolResponse>().result.content[0]?.text).toContain("Found UA123");
    expect(lookup).toHaveBeenLastCalledWith("ua123", "2032-06-01");

    const missing = await callMcpTool(app, readOnlyAccount.token, "lookup_flight", {
      flightNumber: "UA123", date: "2032-06-02",
    });
    expect(missing.json<ToolResponse>().result.structuredContent).toEqual({ available: true, flight: null });
    expect(missing.json<ToolResponse>().result.content[0]?.text).toContain("No matching flight");

    const unavailable = await callMcpTool(app, readOnlyAccount.token, "lookup_flight", {
      flightNumber: "UA123", date: "2032-06-03",
    });
    expect(unavailable.json<ToolResponse>().result.structuredContent).toEqual({ available: false });
    expect(unavailable.json<ToolResponse>().result.content[0]?.text).toContain("unavailable");

    const invalid = await callMcpTool(app, readOnlyAccount.token, "lookup_flight", {
      flightNumber: "invalid!", date: "2032-06-04",
    });
    expect(invalid.json<ToolResponse>().result.isError).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("limits flight provider calls per account before invoking the flight service", async () => {
    const key = `mcp:lookup:flight:${account.user.id}`;
    await app.db.insert(rateLimitEntries).values({
      key, count: 30, expiresAt: new Date(Date.now() + 60_000),
    }).onConflictDoUpdate({
      target: rateLimitEntries.key,
      set: { count: 30, expiresAt: new Date(Date.now() + 60_000) },
    });
    const lookup = vi.spyOn(app.flightService, "lookupFlight");
    try {
      const limited = await callMcpTool(app, account.token, "lookup_flight", {
        flightNumber: "UA123", date: "2032-06-01",
      });
      expect(limited.json<ToolResponse>().result.structuredContent.error.code).toBe("LOOKUP_RATE_LIMITED");
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      await app.db.delete(rateLimitEntries).where(eq(rateLimitEntries.key, key));
    }
  });

  it("searches ranked place candidates with optional bias and a reusable session token", async () => {
    const fetchMock = mockAutocomplete([
      { placePrediction: { placeId: "place-near", text: { text: "Lisbon, Portugal" }, structuredFormat: { mainText: { text: "Lisbon" }, secondaryText: { text: "Portugal" } }, types: ["locality"] } },
      { placePrediction: { placeId: "place-far", text: { text: "Lisbon Airport" }, structuredFormat: { mainText: { text: "Lisbon Airport" }, secondaryText: { text: "Portugal" } }, types: ["airport"] } },
    ]);
    const response = await callMcpTool(app, readOnlyAccount.token, "search_places", {
      q: "Lisbon", lat: 38.7223, lon: -9.1393, country: "PT",
    });
    const result = response.json<ToolResponse>().result;
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.places).toMatchObject([
      { placeId: "place-near", shortName: "Lisbon", displayAddress: "Portugal", types: ["locality"] },
      { placeId: "place-far", shortName: "Lisbon Airport" },
    ]);
    expect(result.structuredContent.sessionToken).toMatch(/^[0-9a-f-]{36}$/i);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({ input: "Lisbon", includedRegionCodes: ["PT"], origin: { latitude: 38.7223, longitude: -9.1393 } });

    const reused = await callMcpTool(app, readOnlyAccount.token, "search_places", {
      q: "airport", sessionToken: result.structuredContent.sessionToken,
    });
    expect(reused.json<ToolResponse>().result.structuredContent.sessionToken).toBe(result.structuredContent.sessionToken);
  });

  it("distinguishes no matches and provider failure and rejects malformed searches before fetch", async () => {
    const fetchMock = mockAutocomplete([]);
    const empty = await callMcpTool(app, account.token, "search_places", { q: "Xyzq" });
    expect(empty.json<ToolResponse>().result.structuredContent.places).toEqual([]);
    expect(empty.json<ToolResponse>().result.structuredContent.error).toBeUndefined();

    fetchMock.mockRejectedValueOnce(new Error("provider down"));
    const unavailable = await callMcpTool(app, account.token, "search_places", { q: "Lisbon" });
    expect(unavailable.json<ToolResponse>().result.structuredContent.error.code).toBe("PLACE_PROVIDER_UNAVAILABLE");

    fetchMock.mockClear();
    const invalidQuery = await callMcpTool(app, account.token, "search_places", { q: "x" });
    expect(invalidQuery.json<ToolResponse>().result.isError).toBe(true);
    const invalidBias = await callMcpTool(app, account.token, "search_places", { q: "Lisbon", lat: 40 });
    expect(invalidBias.json<ToolResponse>().result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves the selected place with the same session token and nullable coordinates", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "selected-id", formattedAddress: "Praça do Comércio, Lisboa, Portugal",
      addressComponents: [
        { longText: "Portugal", shortText: "PT", types: ["country"], languageCode: "en" },
        { longText: "Lisbon", shortText: "Lisbon", types: ["locality"], languageCode: "en" },
      ],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const sessionToken = randomUUID();
    const response = await callMcpTool(app, account.token, "get_place_details", {
      placeId: "selected-id", sessionToken, shortName: "Praça do Comércio",
    });
    expect(response.json<ToolResponse>().result.structuredContent.place).toMatchObject({
      placeId: "selected-id", name: "Praça do Comércio", address: "Praça do Comércio, Lisboa, Portugal",
      lat: null, lon: null, country: "PT", locality: "Lisbon",
    });
    expect(fetchMock.mock.calls[0]?.[0]).toContain(`sessionToken=${sessionToken}`);

    const unavailable = await callMcpTool(app, account.token, "get_place_details", {
      placeId: "selected-id", sessionToken: "not-a-uuid", shortName: "Selected",
    });
    expect(unavailable.json<ToolResponse>().result.isError).toBe(true);
  });

  it("enforces a shared Places lookup budget before spending the provider key", async () => {
    const key = `mcp:lookup:places:${account.user.id}`;
    await app.db.insert(rateLimitEntries).values({ key, count: 100, expiresAt: new Date(Date.now() + 60_000) })
      .onConflictDoUpdate({ target: rateLimitEntries.key, set: { count: 100, expiresAt: new Date(Date.now() + 60_000) } });
    const fetchMock = mockAutocomplete([]);
    const limitedSearch = await callMcpTool(app, account.token, "search_places", { q: "Lisbon" });
    const limitedDetails = await callMcpTool(app, account.token, "get_place_details", {
      placeId: "selected-id", sessionToken: randomUUID(), shortName: "Selected",
    });
    expect(limitedSearch.json<ToolResponse>().result.structuredContent.error.code).toBe("LOOKUP_RATE_LIMITED");
    expect(limitedDetails.json<ToolResponse>().result.structuredContent.error.code).toBe("LOOKUP_RATE_LIMITED");
    expect(fetchMock).not.toHaveBeenCalled();
    await app.db.delete(rateLimitEntries).where(eq(rateLimitEntries.key, key));
  });
});
