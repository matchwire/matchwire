import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { countAcceptedJobPublicationDeliveries } from "@matchwire/db";
import { publicJobPath, toGoogleJobPosting } from "@matchwire/schema";
import type { PublicationFetch } from "./publication-delivery-page";
import type {
  PublicationDestination,
  PublicationDestinationAnswer,
  PublicationDestinationOutcome,
  ReadyPublicationDestination,
} from "./publication-destination";
import { DESTINATION_TIMEOUT_MS, postToDestination } from "./publication-destination-http";

/**
 * Google's Indexing API as a destination (ADR-0251). Google takes
 * notifications for pages that carry JobPosting structured data and for
 * nothing else, so this destination hears about a public job only when the
 * page's own projector yields that markup — the same function the page's head
 * calls — and is told `URL_DELETED` for every job that stopped being public.
 *
 * Its configuration is a service account's key (`MW_GOOGLE_INDEXING_CREDENTIALS`,
 * the key file's JSON as it is). No value is dark; a value this module cannot
 * use is a misconfiguration. The token is requested from Google's token
 * endpoint — a constant here, never the address the JSON names — with a JWT
 * signed by `node:crypto`, and lives in this process's memory until it
 * expires. Neither the key nor the token is written, logged or put in an
 * error.
 */

export const GOOGLE_INDEXING_CREDENTIALS_ENV = "MW_GOOGLE_INDEXING_CREDENTIALS";
export const GOOGLE_INDEXING_QUOTA_ENV = "MW_GOOGLE_INDEXING_DAILY_QUOTA";

/** Google's default allowance of publish requests per day for a new project. */
export const GOOGLE_INDEXING_DEFAULT_DAILY_QUOTA = 200;

/** The share of the day's allowance updates may use; the rest is kept for removals. */
export const GOOGLE_INDEXING_UPDATE_SHARE = 0.8;

export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_INDEXING_PUBLISH_ENDPOINT =
  "https://indexing.googleapis.com/v3/urlNotifications:publish";
export const GOOGLE_INDEXING_SCOPE = "https://www.googleapis.com/auth/indexing";

const TOKEN_LIFETIME_SECONDS = 3600;
/** A token this close to its end is not used for a new request. */
const TOKEN_MARGIN_MS = 60_000;

interface ServiceAccount {
  clientEmail: string;
  key: KeyObject;
}

/** Read the key file's JSON, or `null` when this module cannot use it. */
function readServiceAccount(raw: string): ServiceAccount | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { type, client_email, private_key, token_uri } = parsed as Record<string, unknown>;
    if (type !== "service_account" || token_uri !== GOOGLE_TOKEN_ENDPOINT) return null;
    if (typeof client_email !== "string" || client_email === "") return null;
    if (typeof private_key !== "string") return null;
    return { clientEmail: client_email, key: createPrivateKey(private_key) };
  } catch {
    return null;
  }
}

/** The day's allowance: the default when unset, `null` when the value is not a positive integer. */
function readDailyQuota(raw: string | undefined): number | null {
  const text = raw?.trim() ?? "";
  if (text === "") return GOOGLE_INDEXING_DEFAULT_DAILY_QUOTA;
  return /^[1-9]\d{0,6}$/.test(text) ? Number(text) : null;
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** The signed assertion Google exchanges for an access token (RS256, one hour). */
function signAssertion(account: ServiceAccount, nowMs: number): string {
  const issuedAt = Math.floor(nowMs / 1000);
  const claims = {
    iss: account.clientEmail,
    scope: GOOGLE_INDEXING_SCOPE,
    aud: GOOGLE_TOKEN_ENDPOINT,
    iat: issuedAt,
    exp: issuedAt + TOKEN_LIFETIME_SECONDS,
  };
  const signed = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
  return `${signed}.${createSign("RSA-SHA256").update(signed).sign(account.key).toString("base64url")}`;
}

const PACIFIC = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
});

function pacificParts(at: number) {
  const parts = Object.fromEntries(
    PACIFIC.formatToParts(at).map((part) => [part.type, part.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
  };
}

/**
 * The instant the Pacific-time day containing `now` began — the clock
 * Google's daily allowance resets on. Midnight there is UTC+7h or UTC+8h
 * depending on daylight time, including on the two days the offset changes.
 */
export function pacificDayStart(now: Date): Date {
  const today = pacificParts(now.getTime());
  for (const offsetHours of [7, 8]) {
    const candidate = Date.UTC(today.year, today.month - 1, today.day, offsetHours);
    const there = pacificParts(candidate);
    if (there.day === today.day && there.hour === 0) return new Date(candidate);
  }
  throw new Error("no Pacific midnight found");
}

function classifyPublishStatus(status: number): PublicationDestinationOutcome {
  if (status === 200) return "accepted";
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "unauthorized";
  if (status >= 400 && status < 500) return "rejected";
  return "server_error";
}

/**
 * A Google Indexing destination with its own token memory. The exported
 * {@link googleIndexingDestination} is the worker's one instance.
 */
export function createGoogleIndexingDestination(): PublicationDestination {
  let held: { token: string; expiresAt: number; clientEmail: string } | null = null;

  async function accessToken(
    fetchImpl: PublicationFetch,
    account: ServiceAccount,
    nowMs: number,
  ): Promise<{ token: string } | { answer: PublicationDestinationAnswer }> {
    const isUsable =
      held !== null &&
      held.clientEmail === account.clientEmail &&
      held.expiresAt - TOKEN_MARGIN_MS > nowMs;
    if (held !== null && isUsable) return { token: held.token };
    held = null;
    let status: number | null = null;
    try {
      const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: signAssertion(account, nowMs),
        }).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(DESTINATION_TIMEOUT_MS),
      });
      status = response.status;
      if (status === 200) {
        const body = (await response.json()) as Record<string, unknown>;
        const { access_token: token, expires_in: lifetime } = body;
        if (typeof token === "string" && token !== "" && typeof lifetime === "number") {
          held = { token, expiresAt: nowMs + lifetime * 1000, clientEmail: account.clientEmail };
          return { token };
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
    } catch {
      // No answer, or an answer that is not the token response: below.
    }
    // A refused assertion (400 `invalid_grant`, 401, 403) is the credentials'.
    const isRefused = status === 400 || status === 401 || status === 403;
    const outcome = isRefused ? "unauthorized" : status === 429 ? "rate_limited" : "server_error";
    return { answer: { outcome } };
  }

  return {
    name: "google_indexing",
    async setup({ env, origin, fetch, db, now }) {
      const raw = env[GOOGLE_INDEXING_CREDENTIALS_ENV]?.trim() ?? "";
      if (raw === "") return { state: "dark", missing: GOOGLE_INDEXING_CREDENTIALS_ENV };
      const account = readServiceAccount(raw);
      const quota = readDailyQuota(env[GOOGLE_INDEXING_QUOTA_ENV]);
      if (account === null || quota === null) return { state: "misconfigured" };

      // Today's acceptances, on the clock the allowance resets on. Updates stop
      // short of the allowance so that a removal always has room.
      const accepted = await countAcceptedJobPublicationDeliveries(db, {
        destination: "google_indexing",
        since: pacificDayStart(now),
      });
      let updatesLeft = Math.floor(quota * GOOGLE_INDEXING_UPDATE_SHARE) - accepted.updated;
      let left = quota - accepted.updated - accepted.removed;

      const destination: ReadyPublicationDestination = {
        batchSize: 1,
        admit({ notification, face }) {
          if (face.kind === "public") {
            // The page's head shows JobPosting markup exactly when this is non-null.
            const url = `${origin}${publicJobPath(face.publication.jobId)}`;
            if (toGoogleJobPosting(face.publication, { url }) === null) return "unneeded";
          }
          if (left <= 0 || (notification === "updated" && updatesLeft <= 0)) return "later";
          left -= 1;
          if (notification === "updated") updatesLeft -= 1;
          return "send";
        },
        async send([notice]) {
          if (notice === undefined) return { outcome: "rejected" };
          const nowMs = now.getTime();
          const granted = await accessToken(fetch, account, nowMs);
          if ("answer" in granted) return granted.answer;
          const response = await postToDestination(
            fetch,
            GOOGLE_INDEXING_PUBLISH_ENDPOINT,
            {
              headers: {
                authorization: `Bearer ${granted.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                url: notice.url,
                type: notice.notification === "updated" ? "URL_UPDATED" : "URL_DELETED",
              }),
            },
            nowMs,
          );
          if (response === null) return { outcome: "server_error" };
          // A token Google no longer takes is not offered again.
          if (response.status === 401) held = null;
          return {
            outcome: classifyPublishStatus(response.status),
            retryAfterMs: response.retryAfterMs,
          };
        },
      };
      return { state: "ready", destination };
    },
  };
}

export const googleIndexingDestination = createGoogleIndexingDestination();
