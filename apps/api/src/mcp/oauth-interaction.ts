import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { and, eq, gt, isNull, lte } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type Provider from "oidc-provider";
import {
  completeProfileSchema,
  requestCodeSchema,
  verifyCodeSchema,
} from "@journiful/shared/schemas";
import { primaryOrigin } from "@/config/env.js";
import { incrementRateLimitCounter } from "@/db/rate-limit-counter.js";
import {
  mcpOAuthBrowserStates,
  users,
  type User,
} from "@/db/schema/index.js";
import { AccountLockedError, InvalidCodeError } from "@/errors.js";
import {
  normalizeVerificationPhone,
  smsRateLimitConfig,
  verifyCodeRateLimitConfig,
} from "@/middleware/rate-limit.middleware.js";
import {
  getOrCreatePhoneUser,
  LOCKOUT_DURATION_MINUTES,
} from "@/services/auth.service.js";
import {
  finishSmsSignIn,
  REVIEWER_DEMO_PHONE,
  REVIEWER_DEMO_USER_ID,
  verifyPhoneCode,
  verifyReviewerDemoPassword,
} from "@/services/phone-auth.js";
import { auditLog } from "@/utils/audit.js";
import { validatePhoneNumber } from "@/utils/phone.js";
import type { AppDatabase } from "@/types/index.js";
import { withoutQueryParameters } from "@/plugins/query-logger.js";
import { lockPhoneAccount } from "@/db/phone-account-lock.js";

const MCP_SMS_WINDOW_MS = 60 * 60 * 1000;
const MCP_SMS_SOURCE_MAX = 20;
const MCP_SMS_SERVICE_MAX = 300;
const withoutSqlParameters = <Result>(
  callback: (request: InteractionRequest, reply: FastifyReply) => Result,
) =>
  (request: InteractionRequest, reply: FastifyReply): Result =>
    withoutQueryParameters(() => callback(request, reply));

function sourceNetwork(ip: string): string {
  const address = ip.replace(/^\[|\]$/g, "");
  if (isIP(address) === 4) return `v4:${address}`;
  if (isIP(address) !== 6) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped && isIP(mapped[1]!) === 4) return `v4:${mapped[1]}`;
  const halves = address.toLowerCase().split("::");
  const left = halves[0] ? halves[0]!.split(":") : [];
  const right = halves[1] ? halves[1]!.split(":") : [];
  const groups = [
    ...left,
    ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"),
    ...right,
  ];
  // Treat IPv4-mapped addresses as their IPv4 source, and IPv6 callers as /64.
  const prefix = groups
    .slice(0, 4)
    .map((part) => Number.parseInt(part || "0", 16).toString(16))
    .join(":");
  return `v6:${prefix}`;
}

/** Shared database caps for MCP verification SMS; keys never contain raw network input. */
export async function consumeMcpSmsBudget(db: AppDatabase, ip: string) {
  const network = createHash("sha256").update(sourceNetwork(ip)).digest("hex");
  const source = await incrementRateLimitCounter(
    db,
    `mcp-sms:network:${network}`,
    MCP_SMS_WINDOW_MS,
  );
  if (source.current > MCP_SMS_SOURCE_MAX) {
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil(source.ttl / 1000)),
    };
  }
  const service = await incrementRateLimitCounter(
    db,
    "mcp-sms:service:global",
    MCP_SMS_WINDOW_MS,
  );
  if (service.current > MCP_SMS_SERVICE_MAX) {
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil(service.ttl / 1000)),
    };
  }
  return { allowed: true, retryAfter: 0 };
}

type OAuthInteraction = Awaited<ReturnType<Provider["interactionDetails"]>>;
type BrowserState = typeof mcpOAuthBrowserStates.$inferSelect;
type InteractionRoute = {
  Params: { uid: string };
  Body: Record<string, string>;
};
type InteractionRequest = FastifyRequest<InteractionRoute>;

interface OAuthInteractionOptions {
  provider: Provider;
  issuer: string;
  resource: string;
  production: boolean;
}

const route = "/mcp/oauth/interaction/:uid";
const accountUnavailable = "This Journiful account can't connect right now.";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function page(
  reply: FastifyReply,
  title: string,
  body: string,
  status = 200,
  callbackOrigin?: string,
) {
  const scriptNonce = randomBytes(16).toString("base64");
  // Chromium applies form-action to each redirect in a form submission chain.
  // ChatGPT's callback relays through platform.openai.com during app setup.
  const openAiRelay =
    callbackOrigin === "https://chatgpt.com"
      ? " https://platform.openai.com"
      : "";
  const formTargets = callbackOrigin
    ? `'self' ${callbackOrigin}${openAiRelay}`
    : "'self'";
  reply.header(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; form-action ${formTargets}; base-uri 'none'; frame-ancestors 'none'`,
  );
  return reply
    .status(status)
    .type("text/html; charset=utf-8")
    .send(
      `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Journiful</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html { min-height: 100%; color: #000; background: #f5eacc; font: 16px/1.55 system-ui, sans-serif; }
  body { min-height: 100vh; margin: 0; padding: 1rem; }
  main { width: calc(100vw - 2rem); max-width: 34rem; margin: clamp(1rem, 8vh, 5rem) auto; padding: clamp(1.25rem, 5vw, 2.5rem); background: #fff; border: 2px solid #000; border-radius: 1.25rem; box-shadow: 8px 8px 0 #000; }
  .brand { display: flex; align-items: center; gap: .55rem; margin-bottom: 2rem; font-weight: 800; letter-spacing: -.03em; }
  .brand-mark { width: .8rem; height: .8rem; border: 2px solid #000; border-radius: 50%; background: #42d177; }
  h1 { margin: 0 0 .8rem; font-size: clamp(1.75rem, 6vw, 2.35rem); line-height: 1.05; letter-spacing: -.04em; }
  p { margin: .6rem 0 1rem; }
  form { margin-block: 1.5rem 0; }
  label { display: block; margin-bottom: .45rem; font-weight: 700; }
  input:not([type="checkbox"]), select { min-height: 3.25rem; padding: .7rem .8rem; color: #000; background: #fff; border: 2px solid #000; border-radius: .55rem; font: inherit; }
  input:not([type="checkbox"]) { display: block; width: 100%; margin: .4rem 0 1rem; }
  input:focus-visible, select:focus-visible, button:focus-visible, a:focus-visible { outline: 3px solid #0051f3; outline-offset: 3px; }
  .hint { margin: -.45rem 0 1.1rem; color: #454545; font-size: .9rem; }
  .consent { display: grid; grid-template-columns: 1.25rem minmax(0, 1fr); align-items: start; gap: .7rem; margin: 1.1rem 0; font-weight: 400; }
  .consent input { width: 1.25rem; height: 1.25rem; margin: .2rem 0 0; accent-color: #42d177; }
  button { min-height: 2.9rem; display: inline-flex; align-items: center; justify-content: center; padding: .65rem 1rem; border: 2px solid #000; border-radius: .6rem; color: #000; background: #42d177; font: inherit; font-weight: 750; cursor: pointer; }
  button:hover { background: #35bd68; }
  button.secondary { color: #000; background: #fff; }
  button.secondary:hover { background: #e2ded5; }
  a { color: #0051f3; text-underline-offset: .18em; }
  [role="alert"] { margin: 1rem 0; padding: .7rem .85rem; color: #842016; background: #fff0ed; border-left: 4px solid #b8271a; }
  .actions { display: flex; flex-wrap: wrap; gap: .65rem; }
  .code { font-size: 1.35rem !important; font-weight: 750; letter-spacing: .3em; text-align: center; }
  @media (max-width: 30rem) { .actions > * { flex: 1 1 100%; } }
</style></head>
<body><main><div class="brand"><span class="brand-mark" aria-hidden="true"></span>Journiful</div><h1>${escapeHtml(title)}</h1>${body}</main>
<script nonce="${scriptNonce}">
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitter = event.submitter;
    for (const button of form.querySelectorAll('button[type="submit"], button:not([type])')) {
      button.disabled = true;
    }
    if (submitter instanceof HTMLButtonElement) {
      submitter.textContent = "Please wait…";
    }
    form.setAttribute("aria-busy", "true");
  }, true);
</script>
</body></html>`,
    );
}

function sameToken(expected: string, supplied: string | undefined): boolean {
  if (!supplied) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length && timingSafeEqual(left, right);
}

function stateMatches(state: BrowserState) {
  return and(
    eq(mcpOAuthBrowserStates.uid, state.uid),
    eq(mcpOAuthBrowserStates.csrf, state.csrf),
    gt(mcpOAuthBrowserStates.expiresAt, new Date()),
  );
}

function availableUser(user: User | null | undefined): user is User {
  return !!user && user.status === "active" && !user.deletedAt;
}

async function bindVerifiedUser(
  app: FastifyInstance,
  state: BrowserState,
  phone: string,
): Promise<User | null | undefined> {
  const pending = and(
    stateMatches(state),
    eq(mcpOAuthBrowserStates.phoneNumber, phone),
    isNull(mcpOAuthBrowserStates.userId),
  );

  return app.db.transaction(async (tx) => {
    // Deletion uses the same phone-first order before it clears browser states.
    // This keeps a recycled number from binding against the account being deleted.
    await lockPhoneAccount(tx, phone);
    // A concurrent reset, verify, or expiry may have invalidated this step.
    const [current] = await tx
      .select({ uid: mcpOAuthBrowserStates.uid })
      .from(mcpOAuthBrowserStates)
      .where(pending)
      .for("update");
    if (!current) return undefined;

    const account = await getOrCreatePhoneUser(tx, phone);
    if (!availableUser(account)) return null;
    await tx
      .update(mcpOAuthBrowserStates)
      .set({ userId: account.id })
      .where(pending);
    return account;
  });
}

export async function registerMcpOAuthInteraction(
  fastify: FastifyInstance,
  oauth: OAuthInteractionOptions,
) {
  await fastify.register(async (app) => {
    const issuer = new URL(oauth.issuer);
    const postContexts = new WeakMap<
      FastifyRequest,
      {
        interaction: OAuthInteraction;
        state: BrowserState;
      }
    >();
    const frontend = escapeHtml(
      primaryOrigin(app.config.FRONTEND_URL).replace(/\/$/, ""),
    );
    const isReviewPhone = (phone: string) =>
      oauth.production && app.config.REVIEW_PHONES.includes(phone);
    const demoPasswordEnabled = () =>
      !!app.config.MCP_DEMO_PASSWORD_HASH &&
      /^[a-fA-F0-9]{64}$/.test(app.config.MCP_DEMO_PASSWORD_HASH);

    app.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: 4096 },
      (_request, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );
    app.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      reply.header("Referrer-Policy", "same-origin");
    });

    async function loadInteraction(
      request: InteractionRequest,
      reply: FastifyReply,
    ) {
      if (
        request.host !== issuer.host ||
        `${request.protocol}:` !== issuer.protocol
      )
        return null;
      try {
        const details = await oauth.provider.interactionDetails(
          request.raw,
          reply.raw,
        );
        if (
          details.uid === request.params.uid &&
          details.prompt.name === "login" &&
          !details.result
        ) {
          return details;
        }
      } catch (error) {
        if (!(
          error instanceof Error &&
          "error" in error &&
          error.error === "invalid_request"
        )) {
          request.log.warn("Could not open MCP sign-in transaction");
        }
      }
      return null;
    }

    async function loadState(uid: string) {
      const [state] = await app.db
        .select()
        .from(mcpOAuthBrowserStates)
        .where(
          and(
            eq(mcpOAuthBrowserStates.uid, uid),
            gt(mcpOAuthBrowserStates.expiresAt, new Date()),
          ),
        );
      return state;
    }

    async function getActiveUser(state: BrowserState) {
      if (!state.userId) return null;
      const user = await app.authService.getUserById(state.userId);
      const isReviewerDemoUser =
        user?.id === REVIEWER_DEMO_USER_ID &&
        user.phoneNumber === REVIEWER_DEMO_PHONE;
      if (
        !availableUser(user) ||
        (isReviewerDemoUser && !demoPasswordEnabled()) ||
        (isReviewPhone(user.phoneNumber) &&
          !isReviewerDemoUser)
      ) return null;
      return user;
    }

    async function view(
      reply: FastifyReply,
      interaction: OAuthInteraction,
      state: BrowserState,
      error?: { message: string; status: number },
    ) {
      const clientId = interaction.params.client_id;
      const client =
        typeof clientId === "string" &&
        (await oauth.provider.Client.find(clientId));
      const clientName = escapeHtml(
        (client && client.clientName) || "This client",
      );
      const action = `/mcp/oauth/interaction/${encodeURIComponent(interaction.uid)}`;
      const csrf = `<input type="hidden" name="csrf" value="${state.csrf}">`;
      const alert = error
        ? `<p role="alert">${escapeHtml(error.message)}</p>`
        : "";
      const status = error?.status ?? 200;

      if (!state.phoneNumber) {
        return page(
          reply,
          "Connect Journiful",
          `
          <p>Sign in or create an account to connect to ${clientName}. We’ll text you a one-time code for regular accounts.</p>${alert}
          <form method="post" action="${action}/sms">
            ${csrf}
            <label for="phoneNumber">Phone number</label>
            <input id="phoneNumber" name="phoneNumber" type="tel" autocomplete="tel" inputmode="tel"
              placeholder="(555) 123-4567" required maxlength="20" autofocus>
            <p class="hint">In the US, ten digits is enough. Anywhere else, start with + and the country code.</p>
            <label class="consent">
              <input type="checkbox" name="smsConsent">
              I agree to receive text messages from Journiful: a one-time code now, and trip
              updates, event reminders and invites after that. Message frequency varies.
              Message and data rates may apply. Reply STOP to opt out. Consent is not required
              to use Journiful.
            </label>
            <p><a href="${frontend}/sms-terms">SMS Terms</a> · <a href="${frontend}/privacy">Privacy Policy</a></p>
            <button>Continue</button>
          </form>
          `,
          status,
        );
      }

      if (!state.userId && state.phoneNumber === REVIEWER_DEMO_PHONE) {
        if (!demoPasswordEnabled()) {
          return page(
            reply,
            "Connection unavailable",
            `<p>${accountUnavailable}</p>`,
            403,
          );
        }
        return page(
          reply,
          "Verify your sign-in",
          `
          <p>Enter the demo password provided to you to connect the Journiful sample account.</p>${alert}
          <form method="post" action="${action}/verify">
            ${csrf}
            <label for="demoPassword">Demo password</label>
            <input id="demoPassword" name="password" type="password" autocomplete="current-password"
              required minlength="43" maxlength="43">
            <button>Verify</button>
          </form>
          <form method="post" action="${action}/reset">
            ${csrf}
            <button class="secondary">Use a different number</button>
          </form>`,
          status,
        );
      }

      if (!state.userId) {
        return page(
          reply,
          "Check your texts",
          `
          <p>Enter the code sent to the number ending in ${escapeHtml(state.phoneNumber.slice(-4))}.</p>${alert}
          <form method="post" action="${action}/verify">
            ${csrf}
            <label for="verificationCode">Verification code
              <input name="code" autocomplete="one-time-code" inputmode="numeric"
                id="verificationCode" class="code" required pattern="[0-9]{6}" minlength="6" maxlength="6">
            </label>
            <button>Verify code</button>
          </form>
          <form method="post" action="${action}/sms" class="actions">
            ${csrf}
            <button class="secondary">Resend code</button>
            <button class="secondary" formaction="${action}/reset">Use a different number</button>
          </form>`,
          status,
        );
      }

      const user = await getActiveUser(state);
      if (!user)
        return page(
          reply,
          "Connection unavailable",
          `<p>${accountUnavailable}</p>`,
          403,
        );
      if (!user.displayName.trim()) {
        return page(
          reply,
          "Complete your profile",
          `${alert}
          <form method="post" action="${action}/profile">
            ${csrf}
            <label>Display name
              <input name="displayName" autocomplete="name" required minlength="3" maxlength="50">
            </label>
            <button>Continue</button>
          </form>`,
          status,
        );
      }

      const requestedScope = String(interaction.params.scope ?? "").split(
        /\s+/,
      );
      const canWrite = requestedScope.includes("journiful:write");
      const callback = new URL(String(interaction.params.redirect_uri));
      const destination =
        callback.origin === "null" ? callback.protocol : callback.origin;
      return page(
        reply,
        "Allow Journiful access?",
        `
        <p><strong>${clientName}</strong> is a client supplied name. It is asking to connect to Journiful as <strong>${escapeHtml(user.displayName)}</strong>.</p>
        <p>With read access, it can receive trip details your Journiful role lets you view. ${canWrite ? "With write access, it can also add, change, or remove trip records where your role allows." : "This request is read-only; it cannot change trip records."}</p>
        <p>Details the client receives may be handled under that client’s own privacy policy and data controls. You can disconnect Journiful from the client in your Profile; this stops future access, but cannot remove information the client has already received.</p>
        <p>Client callback origin: <code>${escapeHtml(destination)}</code></p>${alert}
        <p>Declining creates no connection or access grant.</p>
        <form method="post" action="${action}/approve" class="actions">
          ${csrf}
          <button>Allow access</button>
          <button class="secondary" formaction="${action}/decline">Decline</button>
        </form>`,
        status,
        /^https?:$/.test(callback.protocol) ? callback.origin : undefined,
      );
    }

    function restartMessage(reply: FastifyReply, status = 400) {
      return page(
        reply,
        "Restart Journiful sign-in",
        "<p>This sign-in request expired or changed. Reconnect from your client to try again.</p>",
        status,
      );
    }

    async function preparePost(
      request: InteractionRequest,
      reply: FastifyReply,
    ) {
      if (request.headers.origin !== oauth.issuer)
        return restartMessage(reply, 403);
      if (
        !request.headers["content-type"]?.startsWith(
          "application/x-www-form-urlencoded",
        )
      ) {
        return restartMessage(reply, 415);
      }
      const interaction = await loadInteraction(request, reply);
      const state = interaction && (await loadState(interaction.uid));
      if (
        !interaction ||
        !state ||
        !sameToken(state.csrf, request.body?.csrf)
      ) {
        return restartMessage(reply, 403);
      }
      postContexts.set(request, { interaction, state });
    }

    app.get<InteractionRoute>(
      route,
      withoutSqlParameters(async (request, reply) => {
        const interaction = await loadInteraction(request, reply);
        if (!interaction) return restartMessage(reply);
        let state = await loadState(interaction.uid);
        if (!state) {
          await app.db
            .delete(mcpOAuthBrowserStates)
            .where(lte(mcpOAuthBrowserStates.expiresAt, new Date()));
          await app.db
            .insert(mcpOAuthBrowserStates)
            .values({
              uid: interaction.uid,
              csrf: randomBytes(32).toString("base64url"),
              expiresAt: new Date(interaction.exp * 1000),
            })
            .onConflictDoNothing();
          state = await loadState(interaction.uid);
        }
        return state ? view(reply, interaction, state) : restartMessage(reply);
      }),
    );

    function interactionRedirect(reply: FastifyReply, uid: string) {
      return reply.redirect(
        `/mcp/oauth/interaction/${encodeURIComponent(uid)}`,
        303,
      );
    }

    app.post<InteractionRoute>(
      `${route}/sms`,
      {
        bodyLimit: 4096,
        config: { rateLimit: smsRateLimitConfig },
        preValidation: withoutSqlParameters(async (request, reply) => {
          await preparePost(request, reply);
          const context = postContexts.get(request);
          request.body.phoneNumber = context?.state.phoneNumber
            ? context.state.phoneNumber
            : normalizeVerificationPhone(request.body.phoneNumber?.trim() ?? "");
        }),
      },
      withoutSqlParameters(async (request, reply) => {
        const { interaction, state } = postContexts.get(request)!;
        if (state.userId) return restartMessage(reply);
        const phone = validatePhoneNumber(
          request.body.phoneNumber?.trim() ?? "",
        ).e164;
        if (!phone) {
          return view(reply, interaction, state, {
            message: "Enter a valid phone number.",
            status: 400,
          });
        }
        if (phone === REVIEWER_DEMO_PHONE) {
          if (!demoPasswordEnabled()) {
            return view(reply, interaction, state, {
              message: accountUnavailable,
              status: 403,
            });
          }
          const [updated] = await app.db
            .update(mcpOAuthBrowserStates)
            .set({ phoneNumber: REVIEWER_DEMO_PHONE })
            .where(
              and(stateMatches(state), isNull(mcpOAuthBrowserStates.userId)),
            )
            .returning({ uid: mcpOAuthBrowserStates.uid });
          if (!updated) return restartMessage(reply);
          return interactionRedirect(reply, interaction.uid);
        }
        if (isReviewPhone(phone)) {
          return view(reply, interaction, state, {
            message: accountUnavailable,
            status: 403,
          });
        }
        const parsed = requestCodeSchema.safeParse({
          phoneNumber: phone,
          smsConsent: !!state.phoneNumber || request.body.smsConsent === "on",
        });
        if (!parsed.success) {
          return view(reply, interaction, state, {
            message: "Select SMS consent before we send a verification code.",
            status: 400,
          });
        }
        if (!state.phoneNumber && !parsed.data.smsConsent) {
          return view(reply, interaction, state, {
            message: "Select SMS consent before we send a verification code.",
            status: 400,
          });
        }
        try {
          const budget = await consumeMcpSmsBudget(app.db, request.ip);
          if (!budget.allowed) {
            reply.header("Retry-After", String(budget.retryAfter));
            return view(reply, interaction, state, {
              message: "Too many verification code requests. Try again later.",
              status: 429,
            });
          }
          await app.verificationService.sendCode(phone);
        } catch {
          request.log.warn("Could not send an MCP verification code");
          return view(reply, interaction, state, {
            message: "Could not send a verification code. Try again.",
            status: 502,
          });
        }
        const [updated] = await app.db
          .update(mcpOAuthBrowserStates)
          .set({ phoneNumber: phone })
          .where(
            and(stateMatches(state), isNull(mcpOAuthBrowserStates.userId)),
          )
          .returning({ uid: mcpOAuthBrowserStates.uid });
        if (!updated) return restartMessage(reply);
        return interactionRedirect(reply, interaction.uid);
      }),
    );

    app.post<InteractionRoute>(
      `${route}/verify`,
      {
        bodyLimit: 4096,
        config: { rateLimit: verifyCodeRateLimitConfig },
        preValidation: withoutSqlParameters(async (request, reply) => {
          await preparePost(request, reply);
          const context = postContexts.get(request);
          if (context)
            request.body.phoneNumber = context.state.phoneNumber ?? "";
        }),
      },
      withoutSqlParameters(async (request, reply) => {
        const { interaction, state } = postContexts.get(request)!;
        if (state.userId || !state.phoneNumber) return restartMessage(reply);

        if (state.phoneNumber === REVIEWER_DEMO_PHONE) {
          if (!demoPasswordEnabled()) {
            return view(reply, interaction, state, {
              message: accountUnavailable,
              status: 403,
            });
          }
          let verifiedUser: User | null;
          try {
            verifiedUser = await verifyReviewerDemoPassword(
              app,
              state.phoneNumber,
              request.body.password ?? "",
            );
          } catch (error) {
            if (error instanceof AccountLockedError) {
              reply.header("Retry-After", String(LOCKOUT_DURATION_MINUTES * 60));
              return view(reply, interaction, state, {
                message: error.message,
                status: 429,
              });
            }
            request.log.warn("Could not verify the reviewer demo credential");
            return view(reply, interaction, state, {
              message: "Could not sign in with this demo credential.",
              status: 403,
            });
          }
          if (!verifiedUser) {
            return view(reply, interaction, state, {
              message: "Could not sign in with this demo credential.",
              status: 403,
            });
          }

          const bound = await app.db.transaction(async (tx) => {
            await lockPhoneAccount(tx, REVIEWER_DEMO_PHONE);
            const [currentUser] = await tx
              .select()
              .from(users)
              .where(
                and(
                  eq(users.id, REVIEWER_DEMO_USER_ID),
                  eq(users.phoneNumber, REVIEWER_DEMO_PHONE),
                  eq(users.status, "active"),
                  isNull(users.deletedAt),
                ),
              )
              .for("update");
            if (!currentUser || currentUser.role === "admin") return null;

            const [updated] = await tx
              .update(mcpOAuthBrowserStates)
              .set({ userId: currentUser.id })
              .where(
                and(
                  stateMatches(state),
                  eq(mcpOAuthBrowserStates.phoneNumber, REVIEWER_DEMO_PHONE),
                  isNull(mcpOAuthBrowserStates.userId),
                ),
              )
              .returning({ uid: mcpOAuthBrowserStates.uid });
            return updated ? currentUser : undefined;
          });
          if (bound === undefined) return restartMessage(reply);
          if (!bound) {
            return view(reply, interaction, state, {
              message: accountUnavailable,
              status: 403,
            });
          }

          auditLog(request, "mcp.oauth.demo_verified", {
            metadata: { userId: bound.id },
          });
          return interactionRedirect(reply, interaction.uid);
        }

        const parsed = verifyCodeSchema.safeParse({
          phoneNumber: state.phoneNumber,
          code: request.body.code,
          smsConsent: true,
        });
        if (!parsed.success) {
          return view(reply, interaction, state, {
            message: "Enter the six-digit verification code.",
            status: 400,
          });
        }
        if (
          state.phoneNumber === REVIEWER_DEMO_PHONE ||
          isReviewPhone(state.phoneNumber)
        ) {
          return view(reply, interaction, state, {
            message: accountUnavailable,
            status: 403,
          });
        }
        try {
          await verifyPhoneCode(request, state.phoneNumber, parsed.data.code);
        } catch (error) {
          if (error instanceof AccountLockedError) {
            reply.header("Retry-After", String(LOCKOUT_DURATION_MINUTES * 60));
            return view(reply, interaction, state, {
              message: error.message,
              status: 429,
            });
          }
          if (error instanceof InvalidCodeError) {
            return view(reply, interaction, state, {
              message: error.message,
              status: 400,
            });
          }
          request.log.warn("Could not check an MCP verification code");
          return view(reply, interaction, state, {
            message: "Could not verify the code. Try again.",
            status: 502,
          });
        }

        const user = await bindVerifiedUser(
          app,
          state,
          state.phoneNumber,
        );
        if (user === undefined) return restartMessage(reply);
        if (!user) {
          return view(reply, interaction, state, {
            message: accountUnavailable,
            status: 403,
          });
        }
        await finishSmsSignIn(request, user, true);
        auditLog(request, "mcp.oauth.sms_verified", {
          metadata: { userId: user.id },
        });
        return interactionRedirect(reply, interaction.uid);
      }),
    );

    const browserPost = {
      bodyLimit: 4096,
      preValidation: withoutSqlParameters(preparePost),
    };

    app.post<InteractionRoute>(
      `${route}/reset`,
      browserPost,
      withoutSqlParameters(async (request, reply) => {
        const { interaction, state } = postContexts.get(request)!;
        if (state.userId) return restartMessage(reply);
        await app.db
          .update(mcpOAuthBrowserStates)
          .set({ phoneNumber: null })
          .where(
            and(stateMatches(state), isNull(mcpOAuthBrowserStates.userId)),
          );
        return interactionRedirect(reply, interaction.uid);
      }),
    );

    app.post<InteractionRoute>(
      `${route}/profile`,
      browserPost,
      withoutSqlParameters(async (request, reply) => {
        const { interaction, state } = postContexts.get(request)!;
        const user = await getActiveUser(state);
        if (!user || user.displayName.trim()) return restartMessage(reply);
        const profile = completeProfileSchema.safeParse({
          displayName: request.body.displayName?.trim(),
        });
        if (!profile.success || profile.data.displayName.trim().length < 3) {
          return view(reply, interaction, state, {
            message: "Enter a display name with 3–50 characters.",
            status: 400,
          });
        }
        await app.authService.updateProfile(user.id, {
          displayName: profile.data.displayName,
        });
        return interactionRedirect(reply, interaction.uid);
      }),
    );

    for (const decision of ["approve", "decline"] as const) {
      app.post<InteractionRoute>(
        `${route}/${decision}`,
        browserPost,
        withoutSqlParameters(async (request, reply) => {
          const { interaction, state } = postContexts.get(request)!;
          const user = await getActiveUser(state);
          if (!user?.displayName.trim()) return restartMessage(reply);

          if (decision === "decline") {
            const [consumed] = await app.db
              .delete(mcpOAuthBrowserStates)
              .where(stateMatches(state))
              .returning({ uid: mcpOAuthBrowserStates.uid });
            if (!consumed) return restartMessage(reply);
            const location = await oauth.provider.interactionResult(
              request.raw,
              reply.raw,
              {
                error: "access_denied",
                error_description: "You declined Journiful access.",
              },
            );
            return reply.redirect(location, 303);
          }

          const grant = new oauth.provider.Grant({
            accountId: user.id,
            clientId: String(interaction.params.client_id),
          });
          grant.addOIDCScope(String(interaction.params.scope));
          grant.addResourceScope(
            oauth.resource,
            String(interaction.params.scope),
          );
          const grantId = await grant.save();
          // Persist the grant before consuming the browser state. Disconnect
          // deletes the state and all grants in one transaction. If it wins
          // this race, this conditional consume fails and we remove the grant
          // we just wrote; if approval wins, disconnect sees and removes it.
          const [consumed] = await app.db
            .delete(mcpOAuthBrowserStates)
            .where(stateMatches(state))
            .returning({ uid: mcpOAuthBrowserStates.uid });
          if (!consumed) {
            await oauth.provider.Grant.find(grantId).then((saved) => saved?.destroy());
            return restartMessage(reply);
          }
          const location = await oauth.provider.interactionResult(
            request.raw,
            reply.raw,
            {
              login: {
                accountId: user.id,
                amr: [
                  state.phoneNumber === REVIEWER_DEMO_PHONE ? "pwd" : "sms",
                ],
                remember: false,
              },
              consent: { grantId },
            },
          );
          auditLog(request, "mcp.oauth.approved", {
            metadata: { userId: user.id },
          });
          return reply.redirect(location, 303);
        }),
      );
    }
  });
}
