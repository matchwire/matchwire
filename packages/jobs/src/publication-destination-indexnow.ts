import {
  classifyIndexNowStatus,
  INDEXNOW_ENDPOINT,
  indexNowSubmission,
  isIndexNowHostKey,
} from "@matchwire/schema";
import type { PublicationDestination } from "./publication-destination";
import { postToDestination } from "./publication-destination-http";

/**
 * IndexNow as a destination (ADR-0251). Its whole configuration is the
 * host's key, `MW_INDEXNOW_KEY` — a value treated as a secret, which the
 * production web app serves only in the root file named after it
 * (`/<key>.txt`), where the engines verify it; every submission names that
 * file as its `keyLocation`. No key is dark; a value no host may serve — not
 * the protocol's shape, or the fixed file's stem `indexnow-key` — is a
 * misconfiguration. The key leaves this module in the submission's body and
 * nowhere else.
 *
 * A fire's confirmed notices leave in ONE request: the protocol's body is a
 * list of URLs that changed, and an update and a removal are the same
 * request — the engine fetches each URL and sees which it was. The answer
 * therefore stands for every notice of the batch.
 */

/** The variable both the worker and the web app read the key from. */
export const INDEXNOW_KEY_ENV = "MW_INDEXNOW_KEY";

/** Notices per request: a fire's whole page of candidates fits one submission. */
export const INDEXNOW_BATCH_SIZE = 100;

export const indexNowDestination: PublicationDestination = {
  name: "indexnow",
  setup({ env, origin, fetch }) {
    const key = env[INDEXNOW_KEY_ENV]?.trim() ?? "";
    if (key === "") return { state: "dark", missing: INDEXNOW_KEY_ENV };
    if (!isIndexNowHostKey(key)) return { state: "misconfigured" };
    return {
      state: "ready",
      destination: {
        batchSize: INDEXNOW_BATCH_SIZE,
        async send(notices) {
          const body = indexNowSubmission({
            origin,
            key,
            urls: notices.map(({ url }) => url),
          });
          // Not this host's URLs: refused here, and no request is made.
          if (body === null) return { outcome: "rejected" };
          const response = await postToDestination(fetch, INDEXNOW_ENDPOINT, {
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify(body),
          });
          if (response === null) return { outcome: "server_error" };
          return {
            outcome: classifyIndexNowStatus(response.status),
            retryAfterMs: response.retryAfterMs,
          };
        },
      },
    };
  },
};
