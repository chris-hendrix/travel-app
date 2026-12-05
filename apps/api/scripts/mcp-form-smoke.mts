import assert from "node:assert/strict";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, rename } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { once } from "node:events";

const apiOrigin = process.env.MCP_SMOKE_API_ORIGIN ?? "http://127.0.0.1:18000";
const frontendOrigin = process.env.MCP_SMOKE_FRONTEND_ORIGIN ?? "http://127.0.0.1:18081";
const fixedCode = "123456";
const reviewerDemoPhone = "+12145550100";
const protocolVersion = "2025-11-25";
const oauthTimeoutMs = Number(process.env.MCP_SMOKE_OAUTH_TIMEOUT_MS ?? 60_000);
const evidencePath = process.env.MCP_SMOKE_EVIDENCE_DIR
  ? resolve(process.env.MCP_SMOKE_EVIDENCE_DIR)
  : undefined;
const workspaceRoot = resolve(process.cwd(), "../..");

if (evidencePath) {
  const fromWorkspace = relative(workspaceRoot, evidencePath);
  assert.ok(
    fromWorkspace === ".." || fromWorkspace.startsWith(`..${sep}`),
    "MCP_SMOKE_EVIDENCE_DIR must be outside the Git workspace",
  );
  await mkdir(evidencePath, { recursive: true });
}

async function captureEvidence(page: import("playwright").Page, name: string) {
  if (!evidencePath) return;
  await page.screenshot({ path: resolve(evidencePath, name), fullPage: true });
}

function assertLoopbackHttp(value: string, label: string): URL {
  const url = new URL(value);
  assert.equal(url.protocol, "http:", `${label} must use local HTTP`);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), `${label} must resolve to loopback`);
  return url;
}

const apiUrl = assertLoopbackHttp(apiOrigin, "MCP_SMOKE_API_ORIGIN");
const frontendUrl = assertLoopbackHttp(frontendOrigin, "MCP_SMOKE_FRONTEND_ORIGIN");
const apiBase = apiUrl.origin;
const frontendBase = frontendUrl.origin;

function phoneNumber(): string {
  return `+1555${randomInt(0, 10_000_000).toString().padStart(7, "0")}`;
}

function requireOk(condition: unknown, message: string): asserts condition {
  assert.ok(condition, message);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json() as T & { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${body.error?.message ?? JSON.stringify(body)}`);
  }
  return body;
}

type OAuthMetadata = {
  authorization_endpoint: string;
  registration_endpoint: string;
  token_endpoint: string;
};

type OAuthToken = { access_token: string; token_type: string };

async function authorizeAccount(
  page: import("playwright").Page,
  displayName: string,
  onAccountCreated: (phone: string) => void,
  options: { existingPhone?: string; captureConsent?: boolean; demoPassword?: string } = {},
) {
  const metadata = await fetchJson<OAuthMetadata>(`${apiBase}/.well-known/oauth-authorization-server`);
  let finishCallback!: (error: Error | null, code?: string) => void;
  const expectedState = randomUUID();
  const callbackServer = createServer((request, response) => {
    const callback = new URL(request.url ?? "/", "http://127.0.0.1");
    const state = callback.searchParams.get("state");
    if (callback.pathname !== "/callback" || state !== expectedState) {
      response.writeHead(400, { "content-type": "text/plain" }).end("OAuth state mismatch");
      finishCallback(new Error("OAuth callback state did not match."));
      return;
    }
    const error = callback.searchParams.get("error");
    const code = callback.searchParams.get("code");
    response.writeHead(error ? 400 : 200, { "content-type": "text/html; charset=utf-8" });
    response.end(error ? `Authorization failed: ${error}` : "<p>Journiful connected. Return to the local smoke command.</p>");
    if (error || !code) finishCallback(new Error(`OAuth authorization failed: ${error ?? "missing code"}`));
    else finishCallback(null, code);
  });
  const callbackResult = new Promise<string>((resolveCallback, rejectCallback) => {
    finishCallback = (error, code) => error ? rejectCallback(error) : resolveCallback(code!);
  });
  try {
    callbackServer.listen(0, "127.0.0.1");
    await once(callbackServer, "listening");
    const address = callbackServer.address();
    if (!address || typeof address === "string") throw new Error("Could not open the local OAuth callback.");
    const redirectUri = `http://127.0.0.1:${address.port}/callback`;
    const redirect = new URL(redirectUri);
    const client = await fetchJson<{ client_id: string }>(metadata.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Journiful local form smoke",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [redirectUri],
      }),
    });
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const resource = `${apiBase}/mcp`;
    const authorizeUrl = new URL(metadata.authorization_endpoint);
    authorizeUrl.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource,
      state: expectedState,
      scope: "journiful:read journiful:write",
    }).toString();

    const onNavigation = (frame: import("playwright").Frame) => {
      if (frame !== page.mainFrame()) return;
      try {
        const callback = new URL(frame.url());
        if (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname) return;
        if (callback.searchParams.get("state") !== expectedState) {
          finishCallback(new Error("OAuth browser redirect state did not match."));
        } else if (callback.searchParams.get("error")) {
          finishCallback(new Error(`OAuth authorization failed: ${callback.searchParams.get("error")}`));
        } else {
          const code = callback.searchParams.get("code");
          if (code) finishCallback(null, code);
          else finishCallback(new Error("OAuth browser redirect did not include an authorization code."));
        }
      } catch {
        // Intermediate browser URLs can be non-HTTP schemes.
      }
    };
    let resumeInfo = "no OAuth resume response captured";
    const onResponse = (response: import("playwright").Response) => {
      const responseUrl = new URL(response.url());
      if (!responseUrl.pathname.startsWith("/mcp/oauth/authorize/")) return;
      void response.text().then((body) => {
        resumeInfo = `HTTP ${response.status()} ${response.url()} CSP=${response.headers()["content-security-policy"] ?? "none"} ${body.replace(/\s+/g, " ").trim().slice(0, 1000)}`;
      }).catch(() => {
        resumeInfo = `HTTP ${response.status()} ${response.statusText()}`;
      });
    };

    try {
      page.on("framenavigated", onNavigation);
      page.on("response", onResponse);
      if (options.captureConsent) await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(authorizeUrl.toString(), { waitUntil: "domcontentloaded" });
      const phone = options.demoPassword ? reviewerDemoPhone : options.existingPhone ?? phoneNumber();
      if (!options.existingPhone && !options.demoPassword) onAccountCreated(phone);
      if (options.demoPassword) {
        assert.match(options.demoPassword, /^[A-Za-z0-9_-]{43}$/, "MCP_SMOKE_DEMO_PASSWORD must be a 32-byte base64url credential");
      }
      await page.getByLabel("Phone number").fill(phone);
      if (!options.demoPassword) {
        await page.getByRole("checkbox").check();
      }
      await page.getByRole("button", { name: "Continue" }).click();
      if (options.demoPassword) {
        await page.getByLabel("Demo password").waitFor();
        await captureEvidence(page, "mcp-demo-password-form.png");
        await page.getByLabel("Demo password").fill(options.demoPassword);
        await page.getByRole("button", { name: "Verify" }).click();
      } else {
        await page.getByLabel("Verification code").waitFor();
        await page.getByLabel("Verification code").fill(fixedCode);
        await page.getByRole("button", { name: "Verify code" }).click();
      }

      const displayNameInput = page.locator('input[name="displayName"]');
      if (await displayNameInput.count()) {
        await displayNameInput.fill(displayName);
        await page.getByRole("button", { name: "Continue" }).click();
      }
      await page.getByRole("button", { name: "Allow access" }).waitFor();
      if (options.captureConsent) {
        await page.setViewportSize({ width: 1440, height: 1000 });
        await captureEvidence(page, "consent-desktop.png");
        await page.setViewportSize({ width: 390, height: 844 });
        await captureEvidence(page, "consent-narrow.png");
        await page.setViewportSize({ width: 1440, height: 1000 });
      }
      await page.getByRole("button", { name: "Allow access" }).click();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const code = await Promise.race([
        callbackResult,
        new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error(`OAuth sign-in timed out at ${new URL(page.url()).origin}${new URL(page.url()).pathname}; ${resumeInfo}.`)), oauthTimeoutMs); }),
      ]).finally(() => { if (timeout) clearTimeout(timeout); });
      const issued = await fetchJson<OAuthToken>(metadata.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: client.client_id,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource,
        }),
      });
      return { token: issued.access_token, phone };
    } finally {
      page.off("framenavigated", onNavigation);
      page.off("response", onResponse);
    }
  } finally {
    callbackServer.close();
  }
}

type ToolResult<T> = { isError?: boolean; content?: { text?: string }[]; structuredContent: T };

function createMcpClient(token: string) {
  let requestId = 0;
  async function request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(`${apiBase}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "mcp-protocol-version": protocolVersion,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    });
    const body = await response.json() as { error?: { message?: string }; result?: T };
    if (!response.ok || body.error || !body.result) {
      throw new Error(`${method} failed: ${body.error?.message ?? response.statusText}`);
    }
    return body.result;
  }
  return {
    request,
    async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const result = await request<ToolResult<T>>("tools/call", { name, arguments: args });
      if (result.isError) throw new Error(`${name}: ${result.content?.map(({ text }) => text).join("\n") ?? "tool failed"} ${JSON.stringify(result.structuredContent)}`);
      return result.structuredContent;
    },
  };
}

type Proposal = { id: string; url: string };

async function approveInApp(
  page: import("playwright").Page,
  proposal: Proposal,
  phone: string,
  signIn: boolean,
  demoPassword?: string,
  evidencePrefix?: string,
) {
  await page.goto(proposal.url, { waitUntil: "domcontentloaded" });
  if (signIn) {
    await page.getByRole("button", { name: "Continue to sign in" }).click();
    const phoneInput = page.getByRole("textbox", { name: "Phone number" });
    await phoneInput.fill(phone);
    if (demoPassword) {
      await page.getByRole("button", { name: "Continue" }).click();
      const passwordInput = page.getByRole("textbox", { name: "Demo password" });
      await passwordInput.waitFor();
      await captureEvidence(page, "fe-demo-password-form.png");
      await page.getByLabel("Demo password").fill(demoPassword);
      await page.getByRole("button", { name: "Verify" }).click();
    } else {
      await page.getByRole("checkbox").click();
      await page.getByRole("button", { name: "Continue" }).click();
      try {
        await page.waitForURL("**/verify", { timeout: 8_000 });
      } catch {
        throw new Error(`Sign-in did not reach verification at ${page.url()}: ${(await page.locator("body").innerText()).slice(0, 500)}`);
      }
      await page.getByRole("textbox", { name: "Code" }).fill(fixedCode);
    }
    await page.waitForURL((url) => url.pathname === "/mcp/approval" && url.searchParams.get("id") === proposal.id);
  }
  await page.getByRole("button", { name: "Approve change" }).waitFor();
  if (evidencePrefix) {
    await captureEvidence(page, `${evidencePrefix}-before.png`);
  }
  const approveButton = page.getByRole("button", { name: "Approve change" });
  await approveButton.click();
  await approveButton.waitFor({ state: "hidden" });
  await page.reload();
  await page.getByRole("button", { name: "Approve change" }).waitFor({ state: "hidden" });
  if (evidencePrefix) {
    await captureEvidence(page, `${evidencePrefix}-after.png`);
  }
}

async function applyAndReplay(client: ReturnType<typeof createMcpClient>, proposalId: string) {
  const first = await client.call<Record<string, unknown>>("apply_mcp_approval", { proposalId });
  const replay = await client.call<Record<string, unknown>>("apply_mcp_approval", { proposalId });
  assert.deepEqual(replay, first, "replaying a completed approval should return its saved outcome");
  return first;
}

async function appTokenFor(phone: string, demoPassword?: string): Promise<string> {
  if (demoPassword) {
    const verified = await fetchJson<{ token: string }>(`${apiBase}/api/auth/verify-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phoneNumber: phone, code: demoPassword, smsConsent: false }),
    });
    return verified.token;
  }
  await fetchJson(`${apiBase}/api/auth/request-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phoneNumber: phone, smsConsent: true }),
  });
  const verified = await fetchJson<{ token: string }>(`${apiBase}/api/auth/verify-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phoneNumber: phone, code: fixedCode, smsConsent: true }),
  });
  return verified.token;
}

async function deleteLocalAccount(token: string) {
  await fetchJson(`${apiBase}/api/users/me`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ confirm: "delete" }),
  });
}

async function main() {
  const requireFromMobile = createRequire(resolve(process.cwd(), "../mobile/package.json"));
  const { chromium } = requireFromMobile("@playwright/test") as typeof import("playwright");
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext(evidencePath
    ? { recordVideo: { dir: evidencePath, size: { width: 1440, height: 1000 } } }
    : {});
  const page = await context.newPage();
  if (evidencePath) await page.setViewportSize({ width: 1440, height: 1000 });
  const video = page.video();
  const cleanupPhones: string[] = [];
  let smokeSucceeded = false;
  const demoPassword = process.env.MCP_SMOKE_DEMO_PASSWORD;
  try {
    console.log(demoPassword
      ? "Connecting the seeded demo organizer and creating a local traveler through mock SMS…"
      : "Creating two local test accounts through Journiful OAuth and mock SMS…");
    const organizer = await authorizeAccount(
      page,
      "MCP Smoke Organizer",
      (phone) => cleanupPhones.push(phone),
      { captureConsent: Boolean(evidencePath), ...(demoPassword ? { demoPassword } : {}) },
    );
    const memberOAuthPage = await browser.newPage();
    const member = await authorizeAccount(memberOAuthPage, "MCP Smoke Member", (phone) => cleanupPhones.push(phone));
    await memberOAuthPage.close();
    console.log(`Local organizer ${demoPassword ? "seeded demo account" : organizer.phone} and traveler ${member.phone} are ready.`);
    const client = createMcpClient(organizer.token);
    const memberClient = createMcpClient(member.token);

    const discovery = await client.request<{ tools: { name: string }[] }>("tools/list");
    const toolNames = new Set(discovery.tools.map(({ name }) => name));
    for (const tool of ["search_places", "get_place_details", "lookup_flight", "list_trip_travelers"]) {
      assert.ok(toolNames.has(tool), `expected MCP tool ${tool} to be discoverable`);
    }

    console.log("Searching Google Places for a trip destination and event location…");
    const citySearch = await client.call<{ places: { placeId: string; shortName: string; displayAddress: string; types: string[] }[]; sessionToken: string }>("search_places", { q: "Lisbon", country: "PT" });
    requireOk(citySearch.places.length > 0, "Google Places returned no Lisbon candidates");
    const cityCandidate = citySearch.places[0]!;
    const cityResult = await client.call<{ place: { placeProvider: string; placeId: string; name: string; address: string | null; lat: number | null; lon: number | null }; categoryHint: string }>("get_place_details", {
      placeId: cityCandidate.placeId, sessionToken: citySearch.sessionToken,
      shortName: cityCandidate.shortName, types: cityCandidate.types,
    });
    const city = cityResult.place;

    const venueSearch = await client.call<{ places: { placeId: string; shortName: string; displayAddress: string; types: string[] }[]; sessionToken: string }>("search_places", { q: "restaurant Lisbon", country: "PT" });
    requireOk(venueSearch.places.length > 0, "Google Places returned no Lisbon venue candidates");
    const venueCandidate = venueSearch.places[0]!;
    const venueResult = await client.call<{ place: typeof city; categoryHint: string }>("get_place_details", {
      placeId: venueCandidate.placeId, sessionToken: venueSearch.sessionToken,
      shortName: venueCandidate.shortName, types: venueCandidate.types,
    });
    const venue = venueResult.place;

    const tripName = `MCP form smoke ${new Date().toISOString()}`;
    const tripResult = await client.call<{ trip: { id: string; name: string; destination: string } }>("create_trip", {
      name: tripName,
      destination: city.name,
      timezone: "Europe/Lisbon",
      startDate: "2032-08-01",
      endDate: "2032-08-04",
      showAllMembers: true,
      allowMembersToAddEvents: true,
      placeProvider: city.placeProvider,
      placeId: city.placeId,
      placeName: city.name,
      placeAddress: city.address,
      ...(city.lat === null ? {} : { destinationLat: city.lat }),
      ...(city.lon === null ? {} : { destinationLon: city.lon }),
    });
    const tripId = tripResult.trip.id;
    const editedTrip = await client.call<{ trip: { name: string } }>("update_trip", { tripId, name: `${tripName} edited` });
    assert.equal(editedTrip.trip.name, `${tripName} edited`);
    const currentTripName = editedTrip.trip.name;
    const readBack = await client.call<{ trip: { id: string; name: string; destination: string; showAllMembers: boolean } }>("get_trip", { tripId });
    assert.equal(readBack.trip.showAllMembers, true);
    assert.equal(readBack.trip.name, currentTripName);
    console.log(`Created, updated, and read back ${currentTripName} (${tripId}).`);

    const flight = await client.call<{ available: boolean; flight?: unknown }>("lookup_flight", { flightNumber: "TP123", date: "2032-08-01" });
    console.log(`Flight lookup ${flight.available ? (flight.flight ? "found a result" : "had no match") : "was unavailable"}.`);

    const eventName = "MCP smoke dinner";
    const eventResult = await client.call<{ event: { id: string; name: string; allDay: boolean } }>("create_trip_event", {
      tripId,
      event: {
        name: eventName,
        eventType: venueResult.categoryHint,
        startTime: "2032-08-02T19:00:00.000Z",
        timezone: "Europe/Lisbon",
        allDay: true,
        location: venue.name,
        placeProvider: venue.placeProvider,
        placeId: venue.placeId,
        placeName: venue.name,
        placeAddress: venue.address,
        ...(venue.lat === null ? {} : { locationLat: venue.lat }),
        ...(venue.lon === null ? {} : { locationLon: venue.lon }),
      },
    });
    const editedEvent = await client.call<{ event: { id: string; name: string; allDay: boolean } }>("update_trip_event", {
      eventId: eventResult.event.id, changes: { name: `${eventName} edited` },
    });
    assert.equal(editedEvent.event.allDay, true);

    const stayResult = await client.call<{ stay: { id: string; name: string } }>("create_trip_stay", {
      tripId,
      stay: {
        name: "MCP smoke stay",
        address: city.address,
        placeProvider: city.placeProvider,
        placeId: city.placeId,
        placeName: city.name,
        placeAddress: city.address,
        ...(city.lat === null ? {} : { addressLat: city.lat }),
        ...(city.lon === null ? {} : { addressLon: city.lon }),
      },
    });
    const editedStay = await client.call<{ stay: { id: string; name: string } }>("update_trip_stay", { stayId: stayResult.stay.id, changes: { name: "MCP smoke stay edited" } });

    const savedPlace = await client.call<{ place: { id: string; name: string } }>("save_trip_place", {
      tripId,
      place: {
        name: venue.name,
        address: venue.address,
        placeType: venueResult.categoryHint,
        placeProvider: venue.placeProvider,
        placeId: venue.placeId,
      },
    });
    await client.call("update_trip_place", { placeId: savedPlace.place.id, changes: { notes: "MCP local smoke" } });
    await client.call("pin_trip_place", { placeId: savedPlace.place.id, pinned: true });
    const places = await client.call<{ places: { id: string; pinnedAt: string | null }[] }>("list_trip_places", { tripId });
    assert.ok(places.places.some((place) => place.id === savedPlace.place.id && place.pinnedAt));
    const typedPlace = await client.call<{ place: { id: string; name: string; address: string; placeId: string | null } }>("save_trip_place", {
      tripId,
      place: { name: "MCP smoke typed place", address: "Rua do Sol, Lisbon" },
    });
    assert.equal(typedPlace.place.placeId, null, "typed place should not receive a guessed provider ID");
    assert.equal(typedPlace.place.address, "Rua do Sol, Lisbon");
    await client.call("delete_trip_place", { placeId: typedPlace.place.id });

    const ownTravel = await client.call<{ travel: { id: string } }>("create_trip_travel", {
      tripId,
      travel: { travelType: "arrival", arrivalTime: "2032-08-01T18:00:00.000Z", arrivalLocation: "LIS", flightNumber: "TP123" },
    });
    await client.call("update_trip_travel", { travelId: ownTravel.travel.id, changes: { details: "Organizer travel edited" } });
    const memberInvitation = await client.call<{ proposal: Proposal }>("preview_trip_invitation", { tripId, phoneNumbers: [member.phone] });
    await approveInApp(page, memberInvitation.proposal, organizer.phone, true, demoPassword, "invitation-approval");
    await applyAndReplay(client, memberInvitation.proposal.id);

    const travelers = await client.call<{ travelers: { id: string; displayName: string }[] }>("list_trip_travelers", { tripId });
    const traveler = travelers.travelers.find(({ displayName }) => displayName === "MCP Smoke Member");
    requireOk(traveler, "invited member did not appear in the organizer traveler picker");
    const memberTravel = await memberClient.call<{ travel: { id: string } }>("create_trip_travel", {
      tripId,
      travel: { travelType: "departure", departureTime: "2032-08-04T10:00:00.000Z", departureLocation: "LIS" },
    });
    await memberClient.call("update_trip_travel", { travelId: memberTravel.travel.id, changes: { details: "Member travel edited" } });
    await memberClient.call("delete_trip_travel", { travelId: memberTravel.travel.id });
    const delegatedTravel = await client.call<{ travel: { id: string } }>("create_trip_travel", {
      tripId,
      travel: { memberId: traveler.id, travelType: "departure", departureTime: "2032-08-04T11:00:00.000Z", departureLocation: "LIS" },
    });
    await client.call("delete_trip_travel", { travelId: delegatedTravel.travel.id });
    await client.call("delete_trip_travel", { travelId: ownTravel.travel.id });

    console.log("Opening the created trip in the Expo web app and checking the saved form data…");
    await page.goto(`${frontendBase}/trips/detail?id=${encodeURIComponent(tripId)}`, { waitUntil: "domcontentloaded" });
    await page.getByText(currentTripName).last().waitFor();
    await page.getByText(city.name, { exact: true }).first().waitFor();
    await page.getByText(`${eventName} edited`, { exact: true }).first().waitFor();
    await page.getByText(editedStay.stay.name, { exact: true }).first().waitFor();
    await captureEvidence(page, "created-trip-detail.png");
    await page.goto(`${frontendBase}/trips/places?id=${encodeURIComponent(tripId)}`, { waitUntil: "domcontentloaded" });
    await page.getByText(venue.name, { exact: true }).first().waitFor();
    await page.getByText("Pinned", { exact: true }).first().waitFor();

    await client.call("delete_trip_event", { eventId: editedEvent.event.id });
    await client.call("delete_trip_stay", { stayId: editedStay.stay.id });
    await client.call("delete_trip_place", { placeId: savedPlace.place.id });

    const reservation = await client.call<{ proposal: Proposal }>("preview_reservation_import", {
      kind: "event",
      tripId,
      event: {
        name: "MCP smoke reservation",
        eventType: "food_and_drink",
        startTime: "2032-08-03T18:30:00.000Z",
        timezone: "Europe/Lisbon",
        location: venue.name,
        placeProvider: venue.placeProvider,
        placeId: venue.placeId,
        placeName: venue.name,
        placeAddress: venue.address,
        ...(venue.lat === null ? {} : { locationLat: venue.lat }),
        ...(venue.lon === null ? {} : { locationLon: venue.lon }),
      },
    });
    await approveInApp(page, reservation.proposal, organizer.phone, false);
    const imported = await applyAndReplay(client, reservation.proposal.id);
    const eventId = (imported.event as { id?: unknown } | undefined)?.id;
    requireOk(typeof eventId === "string", "Applied reservation did not return an event ID");
    const importedEvent = await client.call<{ event: { name: string } }>("get_trip_event", { eventId });
    assert.equal(importedEvent.event.name, "MCP smoke reservation");
    await page.reload();
    await page.getByRole("button", { name: "Approve change" }).waitFor({ state: "hidden" });

    console.log("Capturing Profile disconnect and reconnecting the same organizer account…");
    const organizerAppToken = await appTokenFor(organizer.phone, demoPassword);
    await page.addInitScript((token: string) => localStorage.setItem("journiful.authToken", token), organizerAppToken);
    await page.goto(`${frontendBase}/profile`, { waitUntil: "domcontentloaded" });
    const disconnectButton = page.getByRole("button", { name: "Disconnect MCP access" });
    await disconnectButton.waitFor();
    await disconnectButton.click();
    await page.getByText("You will need to reconnect your MCP client before it can access Journiful again. Continue?").waitFor();
    await captureEvidence(page, "profile-disconnect-confirmation.png");
    await page.getByRole("button", { name: "Confirm disconnect" }).click();
    const disconnectSuccess = page.getByText("MCP access disconnected. Connect Journiful again in your MCP client to reconnect.");
    await disconnectSuccess.waitFor();
    await captureEvidence(page, "profile-disconnect-success.png");

    await assert.rejects(client.request("tools/list"), /tools\/list failed/, "disconnect should revoke the existing MCP access token");
    const reconnectPage = await browser.newPage();
    const reconnected = await authorizeAccount(
      reconnectPage,
      "MCP Smoke Organizer",
      () => {},
      { existingPhone: organizer.phone, ...(demoPassword ? { demoPassword } : {}) },
    );
    await reconnectPage.close();
    const reconnectedClient = createMcpClient(reconnected.token);
    const reconnectedTools = await reconnectedClient.request<{ tools: { name: string }[] }>("tools/list");
    assert.ok(reconnectedTools.tools.some(({ name }) => name === "create_trip"), "the same organizer should reconnect and regain consented access");

    const cancellation = await reconnectedClient.call<{ proposal: Proposal }>("propose_trip_cancellation", { tripId });
    await approveInApp(page, cancellation.proposal, organizer.phone, false);
    await applyAndReplay(reconnectedClient, cancellation.proposal.id);
    const hidden = await reconnectedClient.call<{ error: { code: string } }>("get_trip", { tripId }).catch((error: Error) => {
      if (error.message.includes("TRIP_NOT_FOUND")) return { error: { code: "TRIP_NOT_FOUND" } };
      throw error;
    });
    assert.equal(hidden.error.code, "TRIP_NOT_FOUND");

    smokeSucceeded = true;
    console.log("Local MCP form smoke passed, including OAuth signup, disconnect/reconnect, selected and typed places, trip/event/stay/travel CRUD, app readback, and browser approvals.");
  } finally {
    const cleanupFailures: string[] = [];
    for (const phone of cleanupPhones) {
      try {
        await deleteLocalAccount(await appTokenFor(phone));
      } catch (error) {
        cleanupFailures.push(`${phone}: ${error instanceof Error ? error.message : error}`);
      }
    }
    await context.close();
    if (video && evidencePath) {
      await rename(await video.path(), resolve(evidencePath, "mcp-form-smoke.webm"));
    }
    await browser.close();
    if (cleanupFailures.length) {
      const message = `Could not remove generated local accounts: ${cleanupFailures.join("; ")}`;
      if (smokeSucceeded) throw new Error(message);
      console.error(message);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
