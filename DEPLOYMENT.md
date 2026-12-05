# Railway Deployment

Journiful runs on [Railway](https://railway.app) as two services from this monorepo.

## Project Topology

| Service            | Builder       | Start Command                                                            | Health check                     |
| ------------------ | ------------- | ------------------------------------------------------------------------ | -------------------------------- |
| **api**            | RAILPACK      | `node apps/api/dist/server.js`                                           | endpoint exists, none configured |
| **web**            | RAILPACK      | `node apps/mobile/scripts/serve-static.mjs`                              | `/`, configured, 300s timeout    |
| **Postgres**       | Railway addon | —                                                                        | Built-in                         |
| **Storage Bucket** | Railway addon | —                                                                        | —                                |

## What's Codified vs Dashboard

### In the repo

| File            | Purpose                                                              |
| --------------- | -------------------------------------------------------------------- |
| `nixpacks.toml` | Config for the **Nixpacks** builder. The live services build with Railpack (the deploy driver is `railpack-v0.39.0`), so treat this as legacy; the per-service commands under [Build Commands](#build-commands) are what run. |

Railway's config-as-code (`railway.json`) only supports a single file at the repo root, which applies to all services sharing that root. Since our two services need different start commands, build commands and watch paths, per-service deploy settings live in the Railway dashboard.

### In the Railway dashboard (per service)

Each service must be configured with:

- **Root directory**: `/` (repo root — required for monorepo workspace resolution)
- **Build command override**: see [Build Commands](#build-commands) below
- **Start command**: see table above
- **Health check path and timeout**
- **Environment variables**
- **Public networking** (custom domains)

## Build Commands

All three services build with Railpack, which detects Node and pnpm from the repo root (`nodePackageManager: pnpm` in the deploy metadata). The differing build commands are set per service in the Railway dashboard:

| Service  | Build Command                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------ |
| **api**    | `pnpm install --frozen-lockfile && pnpm build:api`                                                     |
| **web**    | `pnpm install --frozen-lockfile && pnpm --filter @journiful/mobile export:web`                        |

The web service calls `export:web` rather than spelling out `expo export` so that `--clear` cannot be dropped: `EXPO_PUBLIC_API_URL` is inlined by Babel outside Metro's cache key, so a cached transform ships a previous build's API origin, and a Railway builder caches aggressively.

## Deploy Trigger

Both services deploy on merge to `main`. Each filters on watch paths, so a merge only rebuilds the
services whose files it touched — read from the live project config (production service instances,
2026-09-24):

| Service  | Watch paths                                                          |
| -------- | -------------------------------------------------------------------- |
| **api**    | `/apps/api/**`, `/shared/**`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json` |
| **web**    | `/apps/mobile/**`, `/shared/**`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json` |

A service whose paths do not match is recorded as a **SKIPPED** deployment. That is the expected
outcome, not a failure: a mobile-only merge skips `api`, and an API-only merge skips
`web`.

To check what actually built, without the dashboard:

```bash
railway deployment list -s web -e production   # newest first, with status
```

The raw GraphQL path is not worth it here: `railway api` reads project and service config, but
deployments come back `Bad Access` for this token.

One thing this pattern still does not cover, and it needs a manual redeploy:

- `railway.json` is not used (see [What's Codified vs Dashboard](#whats-codified-vs-dashboard)), so
  these settings live in the dashboard and in this table, not in the repo.

Two holes this table closed on 2026-10-06. Both had been named below as gaps for
months, and both meant a merge that should have redeployed did not, or a broken deploy
that should have been rolled back was not:

- **`pnpm-workspace.yaml` and `tsconfig.base.json` joined both watch lists.** A change to either can
  affect every build and neither was watched, so a merge touching only them rebuilt nothing.
- **`api` gained a `healthcheckPath`.** It had none, so a deploy there that started but served
  errors was never rolled back by the platform. The path is `/api/health/ready` and deliberately
  not `/api/health` — see [Health Checks](#health-checks) for why that distinction is the whole
  point of the setting.

CI does not deploy anything. The `mobile-web-export` job is a check that runs on pull requests; the
merge to `main` is what ships, through Railway.

## Environment Variables

### API Service

#### Required

| Variable       | Example                      | Notes                                |
| -------------- | ---------------------------- | ------------------------------------ |
| `NODE_ENV`     | `production`                 |                                      |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` | Railway reference variable           |
| `JWT_SECRET`   | (generated)                  | Min 32 characters                    |
| `FRONTEND_URL` | `https://journiful.app`         | Comma-separated for multiple origins |
| `PUBLIC_API_ORIGIN` | `https://api.journiful.app` | Server-owned origin for absolute URLs handed to external clients (calendar webcal links). Leave unset in development to fall back to the request host |

#### Twilio Verify (production SMS auth)

| Variable                         | Example        | Notes                                                    |
| -------------------------------- | -------------- | -------------------------------------------------------- |
| `TWILIO_ACCOUNT_SID`             | `ACxxxxxxxxxx` |                                                          |
| `TWILIO_AUTH_TOKEN`              | (secret)       |                                                          |
| `TWILIO_VERIFY_SERVICE_SID`      | `VAxxxxxxxxxx` |                                                          |
| `ENABLE_FIXED_VERIFICATION_CODE` | `false`        | **Must be false in production** (server crashes if true) |

#### Google Maps Platform

| Variable              | Example | Notes                                                                     |
| --------------------- | ------- | ------------------------------------------------------------------------- |
| `GOOGLE_MAPS_API_KEY` | (secret) | Required for location autocomplete, geocoding + timezone. Server-side only. |

#### S3 Storage (Railway Storage Bucket)

| Variable                | Notes                                     |
| ----------------------- | ----------------------------------------- |
| `STORAGE_PROVIDER`      | `s3`                                      |
| `AWS_ENDPOINT_URL`      | Auto-set by Railway Storage Bucket preset |
| `AWS_S3_BUCKET_NAME`    | Auto-set by Railway Storage Bucket preset |
| `AWS_ACCESS_KEY_ID`     | Auto-set by Railway Storage Bucket preset |
| `AWS_SECRET_ACCESS_KEY` | Auto-set by Railway Storage Bucket preset |
| `AWS_DEFAULT_REGION`    | Auto-set by Railway Storage Bucket preset |

#### APNs (iOS push)

| Variable            | Example                            | Notes                                                     |
| ------------------- | ---------------------------------- | --------------------------------------------------------- |
| `APNS_KEY_P8`       | (secret — the `.p8` key contents)  | One-line APNs auth key, issued by Apple                    |
| `APNS_KEY_ID`       | `ABC1234567`                       | The key's id                                              |
| `APNS_TEAM_ID`      | `XYZ123456`                        | The Apple Developer team                                   |
| `APNS_BUNDLE_ID`    | `com.journiful.app`                | Must match the App ID / provisioning profile              |
| `APNS_USE_SANDBOX`  | `false` (prod)                     | Sandbox tokens for development builds and the simulator   |
| `REVIEW_PHONES`     | `+1XXXXXXXXXX`                     | Signs in with code `123456`, no SMS; unset after review   |

`aps-environment` is **not** a setting here: it is derived from the provisioning
profile the build is signed with. Development builds and the simulator get
sandbox tokens; **ad-hoc, TestFlight and App Store builds get production ones.**

`REVIEW_PHONES` is a deliberate sign-in bypass: a number on the list completes
sign-in with the fixed code `123456` and is never texted, so anyone who reads
the list can sign in as that number. Set it to an E.164 number nobody owns
(formatting is normalised at boot; an entry that is not E.164 stops the API),
keep that number out of this repository, and unset the variable once review is
done.

#### Reviewer demo account

The optional `MCP_DEMO_PASSWORD_HASH` enables password sign-in to one fixed,
seeded demo account through the ordinary phone-first sign-in flow in the MCP
OAuth form and Journiful app. Entering the reserved number selects the password
field on the existing verification screen; ordinary numbers continue to use
SMS consent, code entry, and resend. The demo path sends no SMS and records no
SMS consent. The same ordinary account, JWTs, and MCP grants are used. Demo
sign-in is completely disabled when the variable is unset or is not a
64-character hexadecimal SHA-256 hash. The reserved demo phone cannot use the
normal SMS flow, so it cannot be claimed through OTP signup.

Generate a private 32-byte password and store only its SHA-256 hash in Railway.
Keep the plaintext password in a password manager and share it only with the
intended reviewer. For example, from a trusted local shell:

```sh
DEMO_PASSWORD="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
DEMO_PASSWORD_HASH="$(printf %s "$DEMO_PASSWORD" | sha256sum | cut -d' ' -f1)"
printf %s "$DEMO_PASSWORD_HASH" | railway variable set MCP_DEMO_PASSWORD_HASH --stdin --service api --environment production
```

Do not put either value in source control, a command argument, or a PR. After
the API deploys with the hash, seed the fixed sample account and fictional trip
in the production database:

```sh
railway run --no-local --service api --environment production pnpm --filter @journiful/api exec tsx scripts/seed-reviewer-demo.mts
```

The seed command is idempotent and only manages its deterministic sample trip.
To disable new demo sign-ins, delete `MCP_DEMO_PASSWORD_HASH` from the API
service's production environment; Railway redeploys the service. Existing app
JWTs remain valid for their normal lifetime (up to seven days), and existing
MCP grants follow their normal expiry unless revoked through the existing
account controls. If immediate account access removal is required, use the
normal account suspension and MCP grant revocation controls.

#### Security / Networking

| Variable               | Default        | Notes                                       |
| ---------------------- | -------------- | ------------------------------------------- |
| `TRUST_PROXY`          | `false`        | Set `true` behind Railway's proxy           |
| `COOKIE_SECURE`        | `true` (prod)  |                                             |
| `COOKIE_DOMAIN`        | —              | e.g. `.journiful.app` for cross-subdomain auth |
| `EXPOSE_ERROR_DETAILS` | `false` (prod) |                                             |
| `LOG_LEVEL`            | `info`         |                                             |

#### Journiful MCP

The `/mcp` Streamable HTTP endpoint and its OAuth routes are not mounted unless
`MCP_ENABLED=true`. When enabled, any active account with a verified phone and
complete profile can connect, including a new account created during OAuth
sign-in. Production numbers listed in `REVIEW_PHONES` are denied MCP access.
The fixed reviewer demo account is the sole exception, and only when
`MCP_DEMO_PASSWORD_HASH` is configured; it is authenticated with the private
demo password instead of the review SMS bypass.

Configure the canonical origin and enable the feature:

| Variable | Production value | Notes |
| --- | --- | --- |
| `MCP_ENABLED` | `true` | Enables MCP, OAuth, and browser approval routes. Default is off. |
| `MCP_PUBLIC_ORIGIN` | `https://api.journiful.app` | Canonical OAuth issuer and resource origin; HTTPS required in production. |

The production MCP URL is `https://api.journiful.app/mcp`. For rollout, deploy
the API with these values after the public-access checks pass. Verify API
readiness, OAuth discovery and issuer, trusted proxy forwarding, and controlled
account flows for sign-in/signup, consent, a scoped tool call, and Profile
disconnect; confirm an existing connection still works. Monitor signup,
429 responses, invitation jobs, Twilio sends, and API errors during the smoke.

#### OpenAI Apps domain verification

`OPENAI_APPS_CHALLENGE_TOKEN` is optional and should remain unset until an
OpenAI Apps draft provides the domain-verification token. Set that exact value
on the Railway API service in the production environment, then deploy the API.
To avoid placing the token in a command argument or shell history, read it into
a temporary shell variable and pipe it to the CLI:

```sh
read -r -s -p 'OpenAI Apps challenge token: ' OPENAI_APPS_CHALLENGE_TOKEN
printf '\n'
printf '%s' "$OPENAI_APPS_CHALLENGE_TOKEN" | railway variable set OPENAI_APPS_CHALLENGE_TOKEN --stdin --service api --environment production
unset OPENAI_APPS_CHALLENGE_TOKEN
```

The API serves it byte-for-byte as `text/plain` from:

```text
https://api.journiful.app/.well-known/openai-apps-challenge
```

Use the API hostname for verification when the portal accepts it. Do not put
the token in source control, the plugin ZIP, PR text, or application logs. After
the deploy succeeds, verify the endpoint returns status 200, a `text/plain`
content type, and the exact portal token; when the variable is unset, the route
returns 404. Only then request domain verification in the portal. If the portal
requires the apex hostname instead, add and review a text/plain fallback in
`apps/mobile/scripts/serve-static.mjs`, then redeploy the web service. Do not
place a bare extensionless token file under the static export, because the
static server would return the wrong media type.

After verification is complete, remove the token from Railway and redeploy if
the portal no longer needs the endpoint. If the saved draft must be verified
again later, set the newly issued token and repeat this sequence.

#### Package updates after a saved draft

Changes to `plugins/journiful/plugin.json`, `mcp.json`, or package assets require
building and uploading a replacement ZIP. A reupload replaces the full bundle
and resets portal attestations, so inspect the saved metadata and complete the
attestations again before submission. Changes to deployed MCP tool behavior or
annotations require deploying the API and rescanning the saved package; they do
not require a ZIP reupload unless package files also changed. If a change affects
both the package and server, do both and verify the portal's saved version and
tool scan afterward. Keep the local smoke and PR screenshots as development
evidence; they do not substitute for the production walkthrough required by
the portal.

Current abuse limits, enforced by shared database counters where noted:

| Operation | Limit |
| --- | --- |
| Verification-code sends | 5 per normalized phone per hour, shared by app and MCP |
| Verification attempts | 10 per phone per 15 minutes, shared by app and MCP |
| MCP verification SMS | 20 per source network per hour; 300 service-wide per hour |
| Invitation SMS dispatch | 25 per organizer per day; 3 per recipient per day |
| MCP write tools | 30 calls per account per minute, shared across clients |
| Places / flight lookup | 100 / 30 calls per account per minute, shared across REST and MCP |
| OAuth dynamic client registration | 12 per source per 5 minutes and 500 service-wide per day; registration route also allows 12 per source IP per 5 minutes |
| OAuth token and revocation routes | 40 requests per source IP per minute |
| MCP HTTP transport | 300 requests per source IP per minute |
| Existing REST write routes | 30 requests per source IP per minute |

Operator access revocation remains available with
`pnpm mcp:admin revoke <journiful-user-uuid>` from the API service environment.

To roll back, set `MCP_ENABLED=false` and redeploy the API. The MCP endpoint,
OAuth discovery, and browser approval routes then return 404; the rest of the
API remains available. If an incident may have exposed an account, revoke its
grants with the operator command before reopening access. The legacy enrollment
table is removed by migration 0065 after public access has been verified. Once
that migration is applied, roll back only to this public-access release or a
later build; earlier builds expect the table to exist.

### Web Service (Expo web export)

| Variable              | Example                          | Notes                                        |
| --------------------- | -------------------------------- | -------------------------------------------- |
| `EXPO_PUBLIC_API_URL` | `https://api.journiful.app/api`  | Build-time, inlined into the export bundles  |
| `PORT`                | `8081`                           | Railway sets this automatically              |

The service builds and serves via the `apps/mobile` scripts `export:web`
(`expo export --platform web --clear`) and `serve:web`
(`node scripts/serve-static.mjs`, a dependency-free static server that
returns one file per route with real 404s). Live at
`https://journiful.app` (and
`https://static-production-df7e.up.railway.app` — a hostname Railway minted
when this service was still called `static`; renaming it to `web` on
2026-09-29 left the generated domain alone).

Everything the export publishes beyond the app routes comes from
`apps/mobile/public/`, copied into `dist/` by the Expo build:
`manifest.json` and `icons/` (the install story) and
`.well-known/assetlinks.json` (App Links verification, whose
`sha256_cert_fingerprints` must match the certificate of the installed
APK — the upload key today, plus the Play app-signing key once a `.aab`
is uploaded). Read the key's fingerprint back with:

```bash
keytool -list -v -keystore ~/keys/journiful-upload.keystore \
  -alias journiful-upload -storepass "$(grep ^storePassword \
  ~/keys/journiful-upload.passwords | cut -d= -f2)" | grep SHA256
```

and compare it against the **deployed** file, not the repo copy:
`curl -s https://journiful.app/.well-known/assetlinks.json`. Checked
2026-09-26: deployed value and upload key agree
(`12:B8:5F:EE:…:E3:C2:41`), which is all that App Links needs while the
APK ships through Firebase. There is no EAS project — `eas.json` does not
exist, so `eas credentials` has nothing to show — and the Play app-signing
key becomes the second entry only once a `.aab` is uploaded. The manifest
link in each page's `<head>` comes from
`apps/mobile/app/+html.tsx`. `apps/mobile/scripts/check-export.mjs` is
the gate on all of it and runs in the `Mobile Web Export` CI job.

The API's `FRONTEND_URL` covers the web origins:
`https://journiful.app,https://static-production-df7e.up.railway.app`.
That list is CORS: the API must name an origin before a browser on it can
sign in, so a new hostname goes into `FRONTEND_URL` and is redeployed
**before** it is pointed anywhere.

## Domains and Recovery of the Retired Web App

The apex `journiful.app` belongs to the **web** service (the Expo web
export). `/admin` lives in the app — there is
no separate admin hostname. The 2026-09-26 apex re-point drill (cut over
from the retired Next app, back, and forward again) is historical; there is
no live rollback target any more, so a bad deploy is fixed by rolling the
**web** service back to its previous deployment, not by re-pointing a
domain.

`beta.journiful.app` was a second custom domain on the same service until
2026-09-29, when it was removed (`railway domain delete beta.journiful.app -s web
-e production --yes`) and dropped from the API's `FRONTEND_URL` in the same
change. One loose end is owed at the registrar: the beta CNAME still points at a
Railway edge hostname, and the edge no longer holds a certificate for the
hostname, so a browser there fails the **TLS handshake** rather than getting a
clean 404 — measured minutes after the delete, `curl` reports the certificate
failure on `69.46.46.102` (a first probe in that same window still answered
404, so the edge takes a moment to withdraw the route). Deleting that CNAME —
and the `_railway-verify.beta.journiful.app` TXT, which only exists to make a
re-add verify instantly — is a DNS change, not a Railway one. The apex's own
`_railway-verify` TXT must stay.

The service was called `static` until 2026-09-29, when it was renamed to
`web` through the CLI (`serviceUpdate`); nothing else about it changed —
same service ID, same custom domains, same deployment, same watch paths.
The retired app's record is still present as a service named
`retired-next-app`, which survives only in the PR-fork environments
(`tripful-pr-59`, `travel-app-pr-216`); it was renamed out of the way to
free the name `web`, and disappears when those environments do.

What follows is the recovery recipe for the retired web app (`apps/web`,
the frozen Next.js app, deleted 2026-09). It is the only surviving record
of how to bring the old app back, so it keeps naming the deleted paths on
purpose. The name `web` now belongs to the Expo export, so a recreated
legacy service has to take another name — `web-legacy` — and the retired
references to a `RAILWAY_SERVICE_WEB_URL` below are that old app's, not
the live service's.

### Recovery of the retired web app

Find the last commit that still contained the app, then step one earlier:

```bash
git log --diff-filter=D --format=%H -1 -- apps/web/package.json
# the recovery ref is that commit's parent (^). Confirm the shape today
# returns nothing while the file exists; after the deletion it anchors
# the tree to recreate the service from.
```

Recreate a Railway service from that ref with:

- **Root directory**: `/` (repo root — required for monorepo workspace resolution)
- **Build command**: `pnpm install --frozen-lockfile && pnpm build:web`
- **Start command**: `node apps/web/.next/standalone/server.js`
- **Watch paths**: `/apps/web/**`, `/shared/**`, `package.json`, `pnpm-lock.yaml`
- **Health check**: endpoint exists, none configured (as before)
- **Port**: `3000` (Railway sets `PORT` automatically)

Environment keys the old `web` service carried (key names captured
2026-09-28 via `railway variable list -s web -e production --json`;
values are secrets and live nowhere in the repo):

```text
API_URL
HOSTNAME
NEXT_PUBLIC_API_URL
NEXT_PUBLIC_ENABLE_POLLING
NEXT_PUBLIC_SITE_URL
NEXT_PUBLIC_VAPID_PUBLIC_KEY
RAILWAY_ENVIRONMENT
RAILWAY_ENVIRONMENT_ID
RAILWAY_ENVIRONMENT_NAME
RAILWAY_PRIVATE_DOMAIN
RAILWAY_PROJECT_ID
RAILWAY_PROJECT_NAME
RAILWAY_PUBLIC_DOMAIN
RAILWAY_SERVICE_API_URL
RAILWAY_SERVICE_ID
RAILWAY_SERVICE_NAME
RAILWAY_SERVICE_S3_EXPLORER_URL
RAILWAY_SERVICE_STATIC_URL
RAILWAY_SERVICE_WEB_URL
RAILWAY_STATIC_URL
```

The `RAILWAY_*` entries are auto-injected references that reappear on
their own; the six app-level keys to set by hand are `API_URL`
(`http://api.railway.internal:8000/api`, server-side via Railway private
networking), `NEXT_PUBLIC_API_URL` (`https://api.journiful.app/api`),
`NEXT_PUBLIC_SITE_URL` (`https://journiful.app`, for SEO),
`NEXT_PUBLIC_ENABLE_POLLING` (`false`, to prevent rate limiting),
`NEXT_PUBLIC_VAPID_PUBLIC_KEY`, and `HOSTNAME`. The retired hostname was
`https://web-production-e21e7.up.railway.app`.

## Health Checks

The API exposes three health endpoints:

| Endpoint                | Purpose         | Failure        |
| ----------------------- | --------------- | -------------- |
| `GET /api/health/`      | Full status     | Always 200 — the database is reported in the body, not the status |
| `GET /api/health/live`  | Liveness probe  | Always 200     |
| `GET /api/health/ready` | Readiness probe | 503 if DB down or the schema is behind this build |

**The `api` service's `healthcheckPath` is `/api/health/ready`** (300s timeout, the same as
`web`'s). It is not `/api/health`, and the difference is the reason the setting exists:
`/api/health` answers `200` whenever the process is up — it reports the database in its body
rather than in its status — so a deploy whose database is unreachable would pass its health
check and serve errors to users. `/ready` answers `503` for exactly that case, which is what
makes Railway roll the deploy back.

`/ready` also asks whether the database carries the migrations this build shipped. The
expectation is `apps/api/src/db/migrations/meta/_journal.json`, **imported into the bundle**
rather than read from disk, so it cannot drift from the code or depend on where an image keeps
its source tree. The database's own ledger supplies the other half: the newest `created_at` in
`drizzle.__drizzle_migrations`. A database that answers but has not had the deploy's migrations
applied reads `behind`, and the probe fails — that deploy serves `500` on every route reading a
column the migration adds, while a connectivity check alone still reads `connected`.

The comparison is `max(created_at)`, never a count: this database is permanently short of the
journal — `0034`, `0035` and `0037` predate the switch from `db:push` to `migrate` — so a count
would report a healthy database behind forever. Only positive evidence fails the probe: an
unreadable journal, a missing ledger table or a query that throws reads `unknown`, which does
not fail the deploy. Migrations still belong in the pre-deploy command below; this is the check
that catches the deploy where that setting is missing, or where the command did not run.

## Database Migrations

Migrations run via `drizzle-kit migrate`, in the API service's **pre-deploy command**:

```bash
pnpm --filter @journiful/api db:migrate
```

Railway runs a pre-deploy command between build and deploy, with the service's variables and
the private network, and **a failing command stops the deployment** — which is why migrations
belong there rather than in a start command or a manual step. Manual alternative:
`railway run -s api -- sh -c "cd apps/api && pnpm db:migrate"`.

`drizzle-kit` is a **runtime** dependency of `apps/api` for this reason. The command runs in the
deployed image, and a `devDependencies` entry is not in it; it moved into `dependencies` on
2026-10-06. Without that move the pre-deploy command fails in production and takes the deploy
with it — so the dependency change has to be live on `main` **before** the pre-deploy command is
switched on.

### The expand/contract rule

A migration ships in the deploy that reads it, and the code that *stops* using a column ships in
the next one:

- **Expand** (additive) — add the column or table, backfill, and let the code that reads it ship in
  the same deploy. Safe to roll back, because the previous build ignores a column it does not know
  about.
- **Contract** (destructive) — dropping a column or a table, or tightening a `NOT NULL` that the
  previous build still writes to. It ships *after* the release that stopped using it.

A destructive migration in the same deploy as the code that dropped the read is the one change
that cannot be rolled back: the previous build is still the image, and it is now wrong about the
schema. So a release that removes a column's last reader is followed, one release later, by the
migration that removes the column.

## Production Safety Guards

- `ENABLE_FIXED_VERIFICATION_CODE=true` + `NODE_ENV=production` → server exits with code 1
- Twilio env vars are validated when mock verification is disabled
- `COOKIE_SECURE` defaults to `true` in production
- Helmet security headers (CSP, HSTS, CORP) are enabled

## Credential Rotation

`scripts/rotate-credentials.sh` — `plan`, `deploy`, `stage`, `invalidate`, `verify`, `revert`.

| Owner    | Credentials | Rotation |
| -------- | ----------- | -------- |
| Railway  | `AWS_*`, `DATABASE_URL` | reference variables — **a redeploy is the whole rotation** |
| Provider | `TWILIO_AUTH_TOKEN`, `GOOGLE_MAPS_API_KEY` | mint, write, revoke the old |
| Self     | `JWT_SECRET`, `VAPID_*` | generated by the script |
| Manual   | `AERODATABOX_API_KEY` | no rotation API; paste it |

Containers read variables only at startup, which is why the Railway row rotates on the
next deploy and nowhere else: after the 2026-10-21 bucket reset, `/uploads/*` 404'd for
23 hours while the config had been right for minutes.

Steps the script will not take for you:

- **Regenerate** the Postgres password (Database → Config → Connection). Never
  `ALTER USER` or hand-edit `POSTGRES_PASSWORD`/`PGPASSWORD` — each changes one side
  only. Regenerate does both and restarts Postgres, dropping every session;
  `invalidate` waits for the click, then deploys seconds later.
- **AeroDataBox key** — prompted.
- **The deploy** — `invalidate` refuses without `--migrations-proven`: Regenerate plus
  a failing pre-deploy leaves the old container with a password that no longer exists.

`deploy` needs `--expect-commit <sha>` — a failed deployment cannot be redeployed, and
plain `railway redeploy` takes the latest, which in an incident is the failure.

Public repo: no value is ever printed (`--stdin`, `curl -K -`, no `set -x`); old values
sit in `~/.journiful-rotation/current/` (0700/0600) until `verify --purge`.
