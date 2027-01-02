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
 * 3. the guard checks the presented credential's budget before resolving it;
 * 4. the request is counted — against the credential's budget when the
 *    credential resolved, against the address's budget otherwise — and
 *    answered 429 when that budget is used up.
 *
 * Each request attempts at most one count. Only an answered count or
 * a read that refuses the request sets rate headers. Nothing here reads
 * the request body. Every refusal uses `./host-refusal.ts`.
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
 * Record one outcome for up to two reads and one count (ADR-0267).
 * After the first timeout or error, skip all further store calls for
 * this request. Authentication and permission checks still apply.
 */
class StoreReads {
  #failure: { error: unknown } | undefined;
  #timedOut = false;

  /** The store's answer, or undefined when it could not give one. */
  async read<T extends { reason?: "timeout" }>(ask: () => Promise<T>): Promise<T | undefined> {
    if (this.#failure !== undefined || this.#timedOut) return undefined;
    let answer: T;
    try {
      answer = await ask();
    } catch (error) {
      this.#failure = { error };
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

      const exhausted = async (key: string) => {
        const left = await store.read(() => limiter.remaining(key));
        if (left === undefined || left.remaining > 0) return false;
        store.settle(failOpen);
        refuseRateLimited(req, res, describeBudget(res, { ...left, remaining: 0 }));
        return true;
      };

      // Reads reserve nothing. The count decides who gets the last slot.
      const admitCount = async (key: string) => {
        const counted = await store.read(() => limiter.limit(key));
        store.settle(failOpen);
        if (counted === undefined) return true;
        const resetSeconds = describeBudget(res, counted);
        if (counted.success) return true;
        refuseRateLimited(req, res, resetSeconds);
        return false;
      };

      // 1. The address gate applies even to requests with valid credentials.
      if (await exhausted(address)) return undefined;

      // 2. The origin, before the credential is looked up, whatever the
      // credential. Either answer is a request like any other: counted
      // against the address before it is written.
      if (origin.kind === "refused" || (origin.kind === "allowed" && isPreflight(req))) {
        if (!(await admitCount(address))) return undefined;
        if (origin.kind === "refused") {
          refuseAsHost(req, res, 403, { code: "forbidden", reason: "origin_not_allowed" });
        } else {
          answerPreflight(req, res);
        }
        return undefined;
      }

      // 3. A spent budget can refuse even a revoked secret or a token for
      // another audience. It never establishes validity (ADR-0073).
      const secret = bearerSecret(req);
      let key = address;
      let resolved: ResolvedViewer | null = null;
      let unavailable = false;
      if (secret !== undefined) {
        const credential = credentialRateLimitKey(secret);
        if (await exhausted(credential)) return undefined;
        try {
          resolved = await resolveViewerContext(getDb(), secret, admission.oauthStores);
          if (resolved !== null) key = credential;
        } catch (error) {
          recordMcpInternalFailure(
            { stage: "auth", error, route: admission.route },
            Sentry.captureException,
          );
          unavailable = true;
        }
      }

      // 4. Missing, malformed or unresolved credentials spend the address's
      // budget, including when authentication itself was unavailable.
      if (!(await admitCount(key))) return undefined;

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
