import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  accountAfterCommitSlot,
  getExtensionBundle,
  hasExtension,
  runAfterCommitHooks,
} from "@matchwire/edition";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import {
  awaitSession,
  beginAccountOperation,
  releaseCandidateRegistration,
} from "./account-operation.server";
import { TWO_FACTOR_CONTINUATION_PATHS } from "./candidate-two-factor-continuation.server";
import { cookieAfterAnswer } from "./recent-verification.server";

type Realm = "candidate" | "staff";
const purpose = new AsyncLocalStorage<Request | "automatic">();

export function automaticSignIn<T>(signIn: () => Promise<T>) {
  return purpose.run("automatic", signIn);
}

// The server's second-factor APIs take headers only. Carry their request locally
// without changing the library's response mode or its origin checks.
export function completeChallenge<T>(request: Request, verify: () => Promise<T>) {
  return purpose.run(request, verify);
}

const registering = new WeakSet<Request>();
export function creatingLogin(request?: Request) {
  if (request && hasExtension(accountAfterCommitSlot)) registering.add(request);
}

const secondFactor = new Set([
  "/two-factor/verify-otp",
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
]);
const callbacks = {
  candidate: new Set<string>(TWO_FACTOR_CONTINUATION_PATHS),
  staff: new Set(["/sso/callback/:providerId", "/sso/saml2/sp/acs/:providerId"]),
};
// Entrances that create a candidate and set its session in the same answer.
const registrations = new Set<string>(["/sign-up/email", ...TWO_FACTOR_CONTINUATION_PATHS]);

// A reset can also issue a pending challenge. Require positive evidence for
// this exact challenge. On restart, expiry or another worker, lose the event.
// No account, request or credential is retained.
const pending = new Map<string, { expires: number; timer: NodeJS.Timeout }>();
const lifetime = 600_000;
const limit = 4096;
function proof(cookie: string, name: string) {
  const prefix = `${name}=`;
  const values = cookie
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(prefix));
  if (values.length !== 1 || !values[0] || values[0] === prefix) return;
  return createHash("sha256").update(values[0]).digest("hex");
}

// Schedule outside the authentication async context. A timer created in
// the endpoint would keep that endpoint's request alive for ten minutes.
const scheduleExpiry = AsyncLocalStorage.bind((key: string, expires: number) => {
  return setTimeout(() => pending.delete(key), expires - Date.now()).unref();
});

function authorize(key: string, expires: number) {
  return () => {
    if (Date.now() >= expires || pending.size >= limit || pending.has(key)) return;
    pending.set(key, { expires, timer: scheduleExpiry(key, expires) });
  };
}

async function challenge(request: Request, realm: Realm, key: string) {
  const input = Object.freeze({ realm, request, allow: authorize(key, Date.now() + lifetime) });
  for (const hook of getExtensionBundle(accountAfterCommitSlot)) {
    try {
      void hook.challenge?.(input).catch(failed);
    } catch {
      failed();
    }
  }
}
function failed() {
  console.error("Login observation failed");
}

// Install last. A first factor may already have created and then discarded a session.
export function interactiveLogin(realm: Realm): BetterAuthPlugin {
  return {
    id: "interactive-login",
    hooks: {
      before: [
        {
          matcher: ({ path }) => realm === "candidate" && !!path && registrations.has(path),
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.request) awaitSession(ctx.request);
          }),
        },
      ],
      after: [
        {
          matcher: ({ path }) =>
            !!path &&
            (path === "/sign-in/email" ||
              (realm === "candidate" && registrations.has(path)) ||
              path === "/passkey/verify-authentication" ||
              callbacks[realm].has(path) ||
              secondFactor.has(path)),
          handler: createAuthMiddleware(async (ctx) => {
            try {
              if (!hasExtension(accountAfterCommitSlot)) return;
              const answer = ctx.context.responseHeaders;
              const session = () =>
                answer &&
                proof(cookieAfterAnswer(answer), ctx.context.authCookies.sessionToken.name);
              if (realm === "candidate" && registrations.has(ctx.path)) {
                if (ctx.request) releaseCandidateRegistration(ctx.request, session);
                // A sign-up's own session is announced as the registration, never as a login.
                if (ctx.path === "/sign-up/email") return;
              }
              const invocation = purpose.getStore();
              if (invocation === "automatic") return;
              const completing = secondFactor.has(ctx.path);
              const request = completing ? invocation : ctx.request;
              if (!request || registering.has(request)) return;
              const result = ctx.context.returned;
              if (result instanceof APIError && result.statusCode >= 400) return;
              const data = ctx.context.newSession;
              const name = ctx.context.createAuthCookie("two_factor").name;
              if (!data) {
                if (!completing && answer) {
                  const key = proof(cookieAfterAnswer(answer), name);
                  if (key) void challenge(request, realm, key).catch(failed);
                }
                return;
              }
              const user = data.user;
              if (
                !("personId" in user) ||
                typeof user.personId !== "string" ||
                data.session.userId !== user.id
              )
                return;
              if (completing) {
                const key = proof(request.headers.get("cookie") ?? "", name);
                if (!key) return;
                const entry = pending.get(key);
                if (!entry || entry.expires <= Date.now()) return;
                clearTimeout(entry.timer);
                pending.delete(key);
              }
              const operation =
                realm === "candidate" && callbacks.candidate.has(ctx.path)
                  ? beginAccountOperation(request, "candidate_created")
                  : beginAccountOperation(request, "login");
              if (!operation) return;
              const evidence = session();
              void runAfterCommitHooks(
                accountAfterCommitSlot,
                Object.freeze({
                  event: "login" as const,
                  realm,
                  accountId: user.id,
                  personId: user.personId,
                  writtenAt: new Date().toISOString(),
                  operation,
                  ...(evidence && { session: evidence }),
                }),
                failed,
              );
            } catch {
              failed();
            }
          }),
        },
      ],
    },
  };
}
