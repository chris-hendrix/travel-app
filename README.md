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

For a local connection, use `http://127.0.0.1:8000/mcp`; OAuth opens Journiful's
phone sign-in or signup flow. Local mock SMS accounts use the test code
`123456`. The production endpoint is `https://api.journiful.app/mcp`. Any active
account with a verified phone and complete profile can connect, including a new
account created during OAuth sign-in. Production `REVIEW_PHONES` are excluded
from MCP access even though the app's review sign-in bypass may let them use
code `123456`.

Review the named client, callback origin, and read or write access on the
Journiful consent screen. A connected client can receive trip details your role
allows it to view; write access lets it change trip records within your role.
Information already received is subject to the client's privacy policy and
cannot be recalled. To stop future access, disconnect MCP access from **Profile**
in Journiful; this revokes all MCP connections for your account and clears
outstanding approvals. Changes already made to trips remain. Reconnect from the
client if you want to authorize it again. Email and contacts stay in their
source connector: send Journiful only selected, structured reservation fields
or recipients, never messages, attachments, or whole address books.

Abuse limits include 5 verification-code sends per normalized phone per hour
and 10 verification attempts per phone per 15 minutes, shared across app and
MCP sign-in. MCP verification SMS is also capped at 20 per source network per
hour and 300 per service per hour. Invitation SMS is capped at 25 per organizer
per day and 3 per recipient per day. MCP writes are capped at 30 tool calls per
account per minute; Places lookups at 100 and flight lookups at 30 per account
per minute. OAuth client registration is capped at 12 per source per 5 minutes
and 500 service-wide per day. The HTTP transport also has a 300-request per-IP
per-minute safety limit.

The server provides trip, event, stay, travel, and saved-place tools;
organizers can propose reservation imports and invitations, and cancellation
requires approval in the Journiful browser before the MCP client applies it.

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
finishes. The smoke also verifies Profile disconnect and a fresh OAuth
reconnect; set `MCP_SMOKE_EVIDENCE_DIR=/tmp/journiful-mcp-smoke` to save
synthetic consent and disconnect screenshots plus a WebM outside the Git
workspace. It requires `GOOGLE_MAPS_API_KEY` in `apps/api/.env` and the local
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

To exercise the fixed demo-password path as well, configure a valid 64-character
SHA-256 hex `MCP_DEMO_PASSWORD_HASH` in the local API environment, then seed the
local database once with
`make test-exec CMD="cd apps/api && pnpm exec tsx scripts/seed-reviewer-demo.mts"`.
Keep the plaintext 32-byte base64url password in a local secret store and pass
it as `MCP_SMOKE_DEMO_PASSWORD` only to the smoke-driver process. The demo
sign-in screen and MCP OAuth form stay unavailable when the hash is absent or
malformed; this local setup does not affect production. For manual app sign-in,
open `/login`, enter the reserved reviewer number, and choose **Continue**. The
existing `/verify` screen then asks for the demo password instead of an SMS
code. The OAuth browser flow uses the same phone-first sequence. Neither demo
path sends a text; ordinary numbers keep SMS consent, six-digit code entry, and
resend.

The driver uses real Google Places calls for one destination and one venue.
The flight lookup is also called once and reports whether the configured
provider found a flight, returned no match, or was unavailable. Local test
accounts and trip data stay in the local database; production is never used.

### Preparing the public ChatGPT package

The portable package source lives in `plugins/journiful/`. Build a ZIP from
inside that directory so the manifest is at the archive root, then inspect the
inventory before using it:

```sh
cd plugins/journiful
zip -r /tmp/journiful-plugin.zip plugin.json mcp.json assets/icon.png
unzip -l /tmp/journiful-plugin.zip
```

The ZIP contains only `plugin.json`, `mcp.json`, and `assets/icon.png`; it must
not contain demo credentials, private app bindings, generated recordings, or
the portal's domain-verification token. Review the manifest and verify the
public URLs and icon before upload. A ZIP built before deployment may contain
the planned `/support` URL; do not treat that page as verified until the web
deployment is live and the public page has been checked signed out.

For demo fixture upkeep, run `seed-reviewer-demo.mts` in the target database as
described in [Reviewer demo account](DEPLOYMENT.md#reviewer-demo-account). It is
idempotent and updates only its fixed sample trip records. Keep passwords in a
secret store and provide reviewer credentials only in the portal's private
reviewer-access fields.

If package metadata or assets change, rebuild and reupload the ZIP; reupload
replaces the whole saved bundle and may reset portal attestations. If deployed
MCP tool behavior or annotations change without package changes, deploy the API
and rescan the saved package in the portal. Make both changes when both the ZIP
and server behavior changed. A local ZIP or smoke run does not verify the
production listing, support page, challenge response, or hosted demo recording.

Production availability is controlled by `MCP_ENABLED`. Set the API's
`MCP_PUBLIC_ORIGIN` to `https://api.journiful.app`; when `MCP_ENABLED=true`, any
active account with a verified phone and complete profile can connect, except
numbers listed in `REVIEW_PHONES`, with the fixed reviewer demo account as the
exception when `MCP_DEMO_PASSWORD_HASH` is configured. See [the reviewer demo
deployment notes](DEPLOYMENT.md#reviewer-demo-account) for hash setup, seeding,
and disable behavior. To roll back MCP access entirely, set `MCP_ENABLED=false`
and redeploy the API; this disables the MCP endpoint, OAuth discovery, and
browser approval routes while retaining the production API. See [the deployment
notes](DEPLOYMENT.md#journiful-mcp) for rollout and incident steps.
