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

## Journiful MCP private pilot

The API can expose Journiful as a Streamable HTTP MCP server at `/mcp`. It is
disabled by default. In local development, set `MCP_ENABLED=true` and
`MCP_PUBLIC_ORIGIN=http://127.0.0.1:8000` in `apps/api/.env`, then run
`make migrate` and `make dev`. Add the local endpoint to Codex:

```sh
codex mcp add journiful-local --url http://127.0.0.1:8000/mcp
codex mcp login journiful-local
codex mcp list
```

OAuth opens Journiful's phone sign-in or signup flow. Use the test code
`123456` only with local mock SMS accounts. The account must have a complete
profile. The server provides trip, event, stay, travel, and saved-place tools;
organizers can propose reservation imports and invitations, and cancellation
requires approval in the Journiful browser before the MCP client applies it.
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

Production is a separate, opt-in pilot. Keep `MCP_ENABLED=false` until the
private pilot is explicitly approved. Configure the API's `MCP_PUBLIC_ORIGIN`
as `https://api.journiful.app`, enroll each phone using the operator command,
then enable MCP. See [the rollout and rollback notes](DEPLOYMENT.md#journiful-mcp-private-pilot).
