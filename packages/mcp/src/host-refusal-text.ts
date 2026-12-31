import { DEFAULT_LOCALE, type SupportedLocale } from "@matchwire/schema";
import IntlMessageFormat from "intl-messageformat";
import en from "./locales/host-en.json" with { type: "json" };
import ja from "./locales/host-ja.json" with { type: "json" };
import zhHans from "./locales/host-zh-Hans.json" with { type: "json" };
import zhHant from "./locales/host-zh-Hant.json" with { type: "json" };

/**
 * What the HTTP host in front of the MCP tools says when it refuses a request
 * itself, before any tool runs (`docs/decisions/0277`). The host writes the
 * same envelope a tool's refusal carries, with reasons of its own, and on the
 * two MCP entrances one sentence beside it for a person or their AI.
 *
 * The sentences live in a catalog of the host's own. A tool's sentence is a
 * template over the tool's name and the reader's face; the host has neither.
 * Each sentence says what happened and what the caller can do next. It is
 * prose with no stability promise: a caller branches on the envelope's `code`
 * and `reason`, never on these words.
 */

/**
 * Every refusal the host writes, as a closed union: the code, the reason and
 * the details of each are fixed together here, so a reason without its
 * sentence does not compile, and the host's writer takes each as a
 * `ToolErrorPayload`, so neither does a code outside ADR-0073's vocabulary. The code is chosen by what the caller should do next: `unavailable`
 * means retry later and `refused` means fix the request. Under `forbidden`
 * the host writes three reasons, and a change to the arguments of the call
 * clears none of them: `unauthenticated` waits for a credential that
 * resolves, `insufficient_scope` for a grant or a key that holds the scopes
 * in `details.requiredScope`, and `origin_not_allowed` for an origin that the
 * operator allows. That is a rule of these three reasons and not of the
 * code: a tool writes reasons under `forbidden` that the caller clears by its
 * own input, and `./tool-error-envelope.ts` lists them.
 */
export type HostRefusal =
  /** No credential, or one that does not resolve. */
  | { code: "forbidden"; reason: "unauthenticated" }
  /** The credential could not be checked. */
  | { code: "unavailable"; reason: "auth_unavailable" }
  /** A budget is used up. */
  | { code: "unavailable"; reason: "rate_limited"; details: { retryAfterSeconds: number } }
  /** A browser page of an origin that is not allowed. */
  | { code: "forbidden"; reason: "origin_not_allowed" }
  /** A method the entrance does not take; `allow` is the `Allow` header's value. */
  | { code: "refused"; reason: "method_not_allowed"; details: { allow: string } }
  /** The credential is short of a scope; several are space-separated. */
  | { code: "forbidden"; reason: "insufficient_scope"; details: { requiredScope: string } }
  /** The body could not be read. */
  | {
      code: "refused";
      reason: "malformed_json" | "payload_too_large" | "unsupported_media_type" | "malformed_body";
    }
  /** The server failed. */
  | { code: "internal" };

/** The reasons the host writes. Additive-only, like every reason slug (ADR-0073). */
export const HOST_REFUSAL_REASONS = [
  "unauthenticated",
  "auth_unavailable",
  "rate_limited",
  "origin_not_allowed",
  "method_not_allowed",
  "insufficient_scope",
  "malformed_json",
  "payload_too_large",
  "unsupported_media_type",
  "malformed_body",
] as const satisfies readonly Extract<HostRefusal, { reason: string }>["reason"][];

export type HostRefusalReason = (typeof HOST_REFUSAL_REASONS)[number];

type HostCatalogKey = `reason.${HostRefusalReason}` | "error.internal";

/** Exported for the structural coverage test; runtime callers render through {@link renderHostRefusal}. */
export const HOST_REFUSAL_CATALOG: Record<SupportedLocale, Record<HostCatalogKey, string>> = {
  en,
  ja,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
};

/** The catalog key of a refusal: its reason, or the one key of a refusal without one. */
export function hostRefusalCatalogKey(refusal: HostRefusal): HostCatalogKey {
  return refusal.code === "internal" ? "error.internal" : `reason.${refusal.reason}`;
}

/** The one sentence for a refusal, in `locale`. Only the refusal's own details reach it. */
export function renderHostRefusal(
  refusal: HostRefusal,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  const message = HOST_REFUSAL_CATALOG[locale][hostRefusalCatalogKey(refusal)];
  const values = "details" in refusal ? refusal.details : {};
  return String(new IntlMessageFormat(message, locale).format(values));
}
