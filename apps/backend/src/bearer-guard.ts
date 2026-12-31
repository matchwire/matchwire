import type {
  RateLimitFailOpenRecorder,
  RateLimitGate,
  RateLimitRemaining,
  RateLimitResponse,
} from "@matchwire/cache";
import { clientAddress, type ClientAddressRule } from "@matchwire/cache/client-address";
import { getDb } from "@matchwire/db";
import {
  type OAuthStoreSelection,
  type ResolvedViewer,
  recordMcpInternalFailure,
  resolveViewerContext,
} from "@matchwire/mcp";
import * as Sentry from "@sentry/node";
import type { Request, Response } from "express";
import { refuseAsHost } from "./host-refusal";
import {
  allowOrigin,
  answerPreflight,
  isPreflight,
  judgeOrigin,
  type OriginVerdict,
} from "./mcp-origin";
import { credentialRateLimitKey } from "./ratelimit";

/**
 * The guard in front of every bearer route: the two MCP entrances and the
 * bearer routes an EE module adds (`docs/decisions/0277`). One composition, so
 * the order cannot differ between them:
 *
 * 1. the address's budget is read, without counting, and an address with
 *    nothing left is answered 429 before anything else is done for it;
 * 2. on the entrances, a request from a browser page is judged by its
 *    `Origin` (`./mcp-origin.ts`): a page of an origin that is not allowed is
 *    answered 403, and a preflight from an allowed one 204;
 * 3. the credential is resolved;
 * 4. the request is counted — against the credential's budget when the
 *    credential resolved, against the address's budget otherwise — and
 *    answered 429 when that budget is used up.
 *
 * A request is counted at most once (one the gate refuses is not counted,
 * and neither is one let on because the store could not answer), and before
 * its answer is written, so the
 * answer of a request this guard stops carries the `RateLimit-*` headers of
 * the budget it used. Nothing here reads the request body. Every refusal is
 * written by `./host-refusal.ts`, in the one envelope.
 */

/** The presented bearer secret, or undefined when missing/malformed. */
function bearerSecret(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer (.+)$/.exec(header);
  return match?.[1];
}

export interface BearerGuardOptions {
  limiter: RateLimitGate;
  failOpen: RateLimitFailOpenRecorder;
  /** Where a request's address is read (`MW_TRUST_PROXY`). */
  addressRule: ClientAddressRule;
}

/** What one route asks of the guard. */
export interface BearerAdmission {
  /** Which realm's OAuth store may answer here (the route's audience declaration). */
  oauthStores: OAuthStoreSelection;
  /** The route as mounted — a shape, never a request's path — for the failure record. */
  route: string;
  /** The 401 `WWW-Authenticate` value, read per request. */
  challenge: () => string;
  /**
   * True on the two MCP entrances: the route judges a request's `Origin`.
   * An EE module's bearer route does not, and answers no preflight.
   */
  judgesOrigin?: boolean;
}

export interface BearerGuard {
  /**
   * Take one request through the guard: the caller it resolved to, or
   * undefined when the guard has answered for it.
   */
  admit(
    req: Request,
    res: Response,
    admission: BearerAdmission,
  ): Promise<ResolvedViewer | undefined>;
}

/**
 * What the limiter's store did during one request. A request makes two reads
 * and is still one request, so the fail-open record (ADR-0267) hears of it
 * once: as a failure when either read failed, else as a timeout when either
 * stopped waiting, else as an answer.
 */
class StoreReads {
  #failure: { error: unknown } | undefined;
  #timedOut = false;

  /** The store's answer, or undefined when it could not give one. */
  async read<T extends { reason?: "timeout" }>(ask: () => Promise<T>): Promise<T | undefined> {
    let answer: T;
    try {
      answer = await ask();
    } catch (error) {
      this.#failure ??= { error };
      return undefined;
    }
    if (answer.reason === "timeout") {
      this.#timedOut = true;
      return undefined;
    }
    return answer;
  }

  settle(failOpen: RateLimitFailOpenRecorder): void {
    if (this.#failure !== undefined) failOpen.storeFailed(this.#failure.error);
    else if (this.#timedOut) failOpen.storeTimedOut();
    else failOpen.storeAnswered();
  }
}

/** `RateLimit-*` for the budget a request was judged against; seconds until it frees a slot. */
function describeBudget(res: Response, budget: RateLimitRemaining | RateLimitResponse): number {
  const resetSeconds = Math.max(0, Math.ceil((budget.reset - Date.now()) / 1000));
  res.set("RateLimit-Limit", String(budget.limit));
  res.set("RateLimit-Remaining", String(Math.max(0, budget.remaining)));
  res.set("RateLimit-Reset", String(resetSeconds));
  return resetSeconds;
}

function refuseRateLimited(req: Request, res: Response, resetSeconds: number): void {
  const retryAfterSeconds = Math.max(1, resetSeconds);
  res.set("Retry-After", String(retryAfterSeconds));
  refuseAsHost(req, res, 429, {
    code: "unavailable",
    reason: "rate_limited",
    details: { retryAfterSeconds },
  });
}

const ABSENT: OriginVerdict = { kind: "absent" };

export function createBearerGuard({
  limiter,
  failOpen,
  addressRule,
}: BearerGuardOptions): BearerGuard {
  return {
    async admit(req, res, admission) {
      // Requests without a known address share one budget.
      const address = clientAddress(req, addressRule) ?? "unknown";
      const store = new StoreReads();
      const origin = admission.judgesOrigin === true ? judgeOrigin(req) : ABSENT;
      // Every answer to a page of an allowed origin is readable by it, the
      // refusals below included: without that the page could not tell why.
      if (origin.kind === "allowed") allowOrigin(res, origin.origin);

      // 1. The address gate. A store that cannot answer lets the request on
      // (ADR-0267): a Redis outage must never take the API down.
      const left = await store.read(() => limiter.remaining(address));
      if (left !== undefined && left.remaining <= 0) {
        store.settle(failOpen);
        refuseRateLimited(req, res, describeBudget(res, { ...left, remaining: 0 }));
        return undefined;
      }

      // A store that could not answer the read is not asked again for the
      // count: the request is already let on and recorded, and a second wait
      // on a store that is not answering would only delay it.
      const count = async (key: string) =>
        left === undefined ? undefined : await store.read(() => limiter.limit(key));

      // 2. The origin, before the credential is looked up, whatever the
      // credential. Either answer is a request like any other: counted
      // against the address before it is written.
      if (origin.kind === "refused" || (origin.kind === "allowed" && isPreflight(req))) {
        const counted = await count(address);
        store.settle(failOpen);
        if (counted !== undefined) {
          const resetSeconds = describeBudget(res, counted);
          if (!counted.success) {
            refuseRateLimited(req, res, resetSeconds);
            return undefined;
          }
        }
        if (origin.kind === "refused") {
          refuseAsHost(req, res, 403, { code: "forbidden", reason: "origin_not_allowed" });
        } else {
          answerPreflight(req, res);
        }
        return undefined;
      }

      // 3. The credential (ADR-0073). Missing header, malformed header,
      // unknown secret, expired and revoked secret are all the SAME 401 — the
      // boundary leaks nothing about why — and only a well-formed header costs
      // a lookup. A resolution that could not be made (database unreachable,
      // or a key slot answer that is neither null nor a resolution) is 503,
      // which says nothing about the credential, so the failure is recorded
      // here (`docs/decisions/0266`).
      const secret = bearerSecret(req);
      let resolved: ResolvedViewer | null = null;
      let unavailable = false;
      if (secret !== undefined) {
        try {
          resolved = await resolveViewerContext(getDb(), secret, admission.oauthStores);
        } catch (error) {
          recordMcpInternalFailure(
            { stage: "auth", error, route: admission.route },
            Sentry.captureException,
          );
          unavailable = true;
        }
      }

      // 4. The count, before any answer below is written. Only a credential
      // that resolved has a budget of its own; everything else spends the
      // address's, so guessing secrets is what uses an address up.
      const key =
        resolved !== null && secret !== undefined ? credentialRateLimitKey(secret) : address;
      const counted = await count(key);
      store.settle(failOpen);
      if (counted !== undefined) {
        const resetSeconds = describeBudget(res, counted);
        if (!counted.success) {
          refuseRateLimited(req, res, resetSeconds);
          return undefined;
        }
      }

      if (unavailable) {
        refuseAsHost(req, res, 503, { code: "unavailable", reason: "auth_unavailable" });
        return undefined;
      }
      if (resolved === null) {
        res.set("WWW-Authenticate", admission.challenge());
        refuseAsHost(req, res, 401, { code: "forbidden", reason: "unauthenticated" });
        return undefined;
      }
      return resolved;
    },
  };
}
