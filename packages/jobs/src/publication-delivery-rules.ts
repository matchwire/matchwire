import { assertFetchableUrl, UrlGuardError } from "@matchwire/db";
import {
  type JobPublicationDeliveryNotification,
  type JobPublicationDeliveryOutcome,
  type JobPublicationDeliveryStatus,
  type PublicJobFace,
  publicJobPath,
  UUID_PATTERN,
} from "@matchwire/schema";
import { deploymentNoindex } from "./deployment-indexing";

/**
 * The rules a publication delivery is decided by, as pure functions
 * (ADR-0251): whether this deployment may notify anyone at all, which URL a
 * job's notice names, what a notice says, whether the served page shows it,
 * and what an attempt's result does to the receipt. No database, no network
 * and no clock here — the fire that applies them supplies all three.
 */

/** Why a deployment notifies nobody, by the one thing that is missing. */
export type PublicationDeliveryGate =
  | { open: true; origin: string }
  | { open: false; missing: "production deployment" | "MW_PUBLIC_WEB_URL" };

/**
 * The deployment's own gate, before any destination is looked at. Open only
 * when (a) the deployment is production by the SAME rule the web app answers
 * `noindex` by — a deployment that tells crawlers not to index it does not
 * invite them — and (b) `MW_PUBLIC_WEB_URL` is a public https origin. A
 * closed gate is silence, not a fault: nothing is fetched, written or logged.
 */
export function publicationDeliveryGate(
  env: Record<string, string | undefined>,
): PublicationDeliveryGate {
  if (deploymentNoindex(env)) return { open: false, missing: "production deployment" };
  const configured = env.MW_PUBLIC_WEB_URL?.trim() ?? "";
  if (configured === "") return { open: false, missing: "MW_PUBLIC_WEB_URL" };
  try {
    return { open: true, origin: assertFetchableUrl(configured).origin };
  } catch (error) {
    if (error instanceof UrlGuardError) return { open: false, missing: "MW_PUBLIC_WEB_URL" };
    throw error;
  }
}

/**
 * The one URL a notice may name: `<origin>/public/jobs/<uuid>` and nothing
 * else — no query, no fragment, no other path, no other origin. `null` for
 * anything that would build a different URL, so a caller cannot send one.
 */
export function publicJobNoticeUrl(origin: string, jobId: string): string | null {
  if (!UUID_PATTERN.test(jobId)) return null;
  let url: URL;
  try {
    url = new URL(publicJobPath(jobId), origin);
  } catch {
    return null;
  }
  const isThePage = url.origin === origin && url.href === `${origin}${publicJobPath(jobId)}`;
  return isThePage ? url.href : null;
}

/** What a notice says and whether this destination needs to hear it. */
export interface PublicationNoticeDecision {
  notification: JobPublicationDeliveryNotification;
  needed: boolean;
}

/**
 * The current read decides what to say: a `public` face is `updated`, every
 * other arm is `removed` — the event that made the job a candidate is not
 * asked. A removal is told once: when the last thing this destination
 * accepted for the job was already a removal, there is nothing to add (a
 * deadline's sweep after a close, the tombstone after a withdrawal). An
 * update is told for every version, since each may carry new content.
 */
export function decidePublicationNotice(
  face: PublicJobFace["kind"],
  lastAccepted: JobPublicationDeliveryNotification | null,
): PublicationNoticeDecision {
  const notification = face === "public" ? "updated" : "removed";
  return { notification, needed: !(notification === "removed" && lastAccepted === "removed") };
}

/** What one anonymous GET of the public page showed; `null` when it showed nothing usable. */
export interface ServedPage {
  status: number;
  /** Whether the response's `X-Robots-Tag` withholds the page from indexing. */
  noindex: boolean;
}

/**
 * Whether the page as SERVED shows the state the notice would announce. An
 * update needs 200 and no `noindex`; a removal needs 404, 410, or 200 with
 * `noindex`. Anything else — a redirect, a 401, a 5xx, no answer, or the
 * opposite state — is no confirmation, and no notice leaves on it.
 */
export function servedPageShows(
  notification: JobPublicationDeliveryNotification,
  page: ServedPage | null,
): boolean {
  if (page === null) return false;
  if (notification === "updated") return page.status === 200 && !page.noindex;
  return page.status === 404 || page.status === 410 || (page.status === 200 && page.noindex);
}

/** An attempt counts against this many; the one that reaches it gives up. */
export const PUBLICATION_DELIVERY_MAX_ATTEMPTS = 8;

const MINUTE_MS = 60_000;
const BACKOFF_BASE_MS = 5 * MINUTE_MS;
const BACKOFF_CAP_MS = 6 * 60 * MINUTE_MS;
const RATE_LIMIT_CAP_MS = 24 * 60 * MINUTE_MS;

/**
 * The wait before attempt `attempts + 1`: five minutes doubled per attempt
 * already made, capped at six hours, then spread to 50%–150% of that by
 * `random` (0 ≤ random < 1) and capped again, so retries that started
 * together do not return together.
 */
export function publicationDeliveryBackoffMs(attempts: number, random: number): number {
  const exponent = Math.max(0, Math.min(attempts, 32) - 1);
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** exponent);
  return Math.min(BACKOFF_CAP_MS, Math.round(base * (0.5 + random)));
}

/** What an attempt met: the outcome word, and what the destination said about waiting. */
export interface PublicationDeliveryAttempt {
  outcome: JobPublicationDeliveryOutcome;
  /** The destination's `Retry-After`, in milliseconds, when it sent one. */
  retryAfterMs?: number | null;
}

/** The receipt fields an attempt's result settles. */
export interface PublicationDeliverySettlement {
  status: Extract<JobPublicationDeliveryStatus, "pending" | "accepted" | "failed">;
  attempts: number;
  retryAfterMs?: number;
}

/**
 * What an attempt's result does to the receipt, given the attempts already
 * used:
 *
 * - accepted (with or without the key still being verified) → `accepted`;
 * - `server_error` and `page_unconfirmed` use an attempt and wait out the
 *   backoff, and the attempt that reaches the maximum gives up (`failed`);
 * - `rejected` gives up at once — the same request would be refused again;
 * - `rate_limited` uses no attempt and waits at least as long as the
 *   destination asked, at most a day;
 * - `unauthorized` uses no attempt and waits for nothing: the fault is the
 *   deployment's credentials, every fire retries, and every fire reports it;
 * - `url_refused` gives up without an attempt — no call was made.
 */
export function settlePublicationDelivery(
  attemptsUsed: number,
  attempt: PublicationDeliveryAttempt,
  random: number,
): PublicationDeliverySettlement {
  switch (attempt.outcome) {
    case "accepted":
    case "accepted_key_pending":
      return { status: "accepted", attempts: attemptsUsed + 1 };
    case "rejected":
      return { status: "failed", attempts: attemptsUsed + 1 };
    case "url_refused":
      return { status: "failed", attempts: attemptsUsed };
    case "unauthorized":
      return { status: "pending", attempts: attemptsUsed, retryAfterMs: 0 };
    case "rate_limited": {
      const backoff = publicationDeliveryBackoffMs(Math.max(1, attemptsUsed), random);
      const asked = Math.max(0, attempt.retryAfterMs ?? 0);
      return {
        status: "pending",
        attempts: attemptsUsed,
        retryAfterMs: Math.min(RATE_LIMIT_CAP_MS, Math.max(asked, backoff)),
      };
    }
    case "server_error":
    case "page_unconfirmed": {
      const attempts = attemptsUsed + 1;
      if (attempts >= PUBLICATION_DELIVERY_MAX_ATTEMPTS) return { status: "failed", attempts };
      return {
        status: "pending",
        attempts,
        retryAfterMs: publicationDeliveryBackoffMs(attempts, random),
      };
    }
  }
}
