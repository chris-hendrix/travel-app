# Journiful

Itineraries in 2 minutes. Collaborative trip planning for groups — shared itineraries, RSVPs, and phone-native invites.

## Quick Start

```bash
make install                                       # Install workspace dependencies
make up                                            # Start PostgreSQL + MinIO
cp apps/api/.env.example apps/api/.env             # Backend env (set JWT_SECRET, DATABASE_URL)
make migrate                                       # Run database migrations
make dev                                           # Run Expo web (8081) + api (8000)
```

```bash
# Optional: build the Android APK from apps/mobile (see apps/mobile/AGENTS.md)
make android-apk
```

Requires **Node.js 22+**, **pnpm 10+**, and **Docker** with Compose v2.

## Ports

| Service        | Port  | URL                            |
| -------------- | ----- | ------------------------------ |
| Expo web / mockup | 8081 | http://localhost:8081          |
| API backend    | 8000  | http://localhost:8000          |
| PostgreSQL     | 5433  | localhost:5433                 |
| MinIO API      | 9000  | http://localhost:9000          |
| MinIO Console  | 9001  | http://localhost:9001          |
| Android emulator | —   | adb over TCP:5037              |

## Stack

| Layer         | Technology                            |
| ------------- | ------------------------------------- |
| Monorepo      | pnpm workspaces + Turbo               |
| App           | Expo 57, React Native, NativeWind     |
| Backend       | Fastify 5, Drizzle ORM                |
| Database      | PostgreSQL 16                         |
| Validation    | Zod (shared between the app and the api) |
| Testing       | Vitest, Playwright                    |
| Mobile        | Expo 57 (expo-router, NativeWind), Firebase Cloud Messaging |
| Runtime       | Node.js 22                            |

## Docs

- [AGENTS.md](AGENTS.md) — Project conventions, dev workflow, and constraints (read this first when contributing)
- [DEPLOYMENT.md](DEPLOYMENT.md) — Railway topology and production deploy

## Journiful MCP

The API can expose Journiful as a Streamable HTTP MCP server at `/mcp`. It is
disabled by default. In local development, set `MCP_ENABLED=true` and
`MCP_PUBLIC_ORIGIN=http://127.0.0.1:8000` in `apps/api/.env`, then run
`make migrate` and `make dev`. Add the local endpoint to Codex:

```sh
codex mcp add journiful-local --url http://127.0.0.1:8000/mcp
codex mcp login journiful-local
codex mcp list
```

OAuth opens Journiful's phone sign-in or signup flow. In production, any active
account with a verified phone and complete profile can connect, except numbers
listed in `REVIEW_PHONES`; local mock SMS accounts use the test code `123456`.
The server provides trip, event, stay, travel, and saved-place tools;
organizers can propose reservation imports and invitations, and cancellation
requires approval in the Journiful browser before the MCP client applies it.
At connection time, review the named client's read or write access and callback
origin. A connected client can receive trip details that your role allows it to
view; a client with write access can also change trip records within your role.
Information the client receives is subject to that client's own privacy policy
and data controls. Disconnect Journiful from the client in your Profile to stop
future access; information already received by the client cannot be recalled.
An email or contacts connector remains in the client: send only selected,
structured reservation fields or recipients to Journiful, never messages,
attachments, or whole address books.

For a provider-backed location, call `search_places`, choose a candidate, then
call `get_place_details` with that candidate's ID, short name, types, and the
search session token. Use the returned `place` fields in the matching form.
Typed locations remain supported without a Google place ID or coordinates.

| Form | Selected-place fields |
| --- | --- |
| Trip | `destination`, `placeProvider`, `placeId`, `placeName`, `placeAddress`, `destinationLat`, `destinationLon` |
| Event | `location`, `placeProvider`, `placeId`, `placeName`, `placeAddress`, `locationLat`, `locationLon`; use `categoryHint` when no event type was chosen |
| Stay | `address`, `placeProvider`, `placeId`, `placeName`, `placeAddress`, `addressLat`, `addressLon` |
| Saved place | `name`, `address`, `placeProvider`, `placeId`, `placeType` |

### Repeatable local MCP form smoke

The loopback-only driver creates two disposable accounts through the real
Journiful OAuth and SMS sign-in flow, then exercises trip, event, stay,
travel, selected and typed saved-place, invitation, reservation-import, and cancellation tools.
It opens the Expo web approval screen in Playwright, checks the sign-in return
and saved decision after reload, and removes the generated accounts when it
finishes. It requires `GOOGLE_MAPS_API_KEY` in `apps/api/.env` and the local
fixed verification code `123456`. It refuses non-loopback API or app URLs.

Start the required devcontainer and local database with `make test-up`. In one
terminal, start the API with MCP enabled and outbound messaging credentials
cleared for the local process:

```sh
make test-exec CMD="cd apps/api && MCP_ENABLED=true MCP_PUBLIC_ORIGIN=http://127.0.0.1:18000 PORT=18000 FRONTEND_URL=http://127.0.0.1:18081 ENABLE_FIXED_VERIFICATION_CODE=true TWILIO_ACCOUNT_SID= TWILIO_AUTH_TOKEN= TWILIO_VERIFY_SERVICE_SID= TWILIO_INVITE_MESSAGING_SERVICE_SID= FIREBASE_SERVICE_ACCOUNT= pnpm dev"
```

In a second terminal, start Expo web against that API:

```sh
make test-exec CMD="EXPO_PUBLIC_API_URL=http://127.0.0.1:18000/api pnpm --filter @journiful/mobile exec expo start --web --localhost --port 18081"
```

In a third terminal, run the smoke driver:

```sh
make test-exec CMD="cd apps/api && pnpm exec tsx scripts/mcp-form-smoke.mts"
```

The driver uses real Google Places calls for one destination and one venue.
The flight lookup is also called once and reports whether the configured
provider found a flight, returned no match, or was unavailable. Local test
accounts and trip data stay in the local database; production is never used.

Production availability is controlled by `MCP_ENABLED`. Set the API's
`MCP_PUBLIC_ORIGIN` to `https://api.journiful.app`; when `MCP_ENABLED=true`, any
active account with a verified phone and complete profile can connect, except
numbers listed in `REVIEW_PHONES`. Setting
`MCP_ENABLED=false` and redeploying disables the MCP endpoint, OAuth discovery,
and browser approval routes. See [the deployment notes](DEPLOYMENT.md#journiful-mcp).
