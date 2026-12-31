import type { AcceptedLegalDocument, LegalDocumentKind } from "@matchwire/schema";

/**
 * The legal-document env contract: an operator configures each
 * document with a URL + an opaque version-identifier pair —
 * `MW_LEGAL_TERMS_URL` / `MW_LEGAL_TERMS_VERSION` and
 * `MW_LEGAL_PRIVACY_URL` / `MW_LEGAL_PRIVACY_VERSION`. A document exists
 * only while BOTH halves are valid (parseable http/https URL, non-empty
 * identifier) — a half-set pair is that document absent, fail-dark, the
 * OAuth env-pair posture. With ZERO documents configured (the self-host
 * default) the consent step neither renders nor enforces nor records
 * anything — the ADR-0148 stance: the same image must not impose the
 * operator's legal documents on a deployment that has none.
 *
 * Server-only (resolved in the loader / auth hook; only the derived
 * `{kind, url, version}` values, never the raw env, cross to the client —
 * the `docsConnectUrl` discipline).
 */

export interface LegalDocumentEnv {
  MW_LEGAL_TERMS_URL?: string;
  MW_LEGAL_TERMS_VERSION?: string;
  MW_LEGAL_PRIVACY_URL?: string;
  MW_LEGAL_PRIVACY_VERSION?: string;
}

/**
 * The revision-notice extension of the contract — all optional,
 * meaningful only while the base pair for that kind is configured:
 * - `MW_LEGAL_<KIND>_RECONSENT`: `"true"` (strict) marks that document's
 *   version change as requiring explicit re-consent (a revision the law
 *   requires consent for); anything else means acknowledgement suffices.
 * - `MW_LEGAL_<KIND>_EFFECTIVE_DATE`: a DISPLAY-ONLY string shown verbatim
 *   on the notice page (e.g. `2026-10-01`) — never parsed or compared, the
 *   opaque-identifier posture (ADR-0140 aligned: the app reads no time out
 *   of it), so the notice copy also does not change once the date passes.
 * - `MW_LEGAL_REVISION_SUMMARY`: one operator-authored free-text summary of
 *   the revision, shown verbatim (not i18n material — the operator writes
 *   it in their deployment's language).
 */
export interface LegalRevisionEnv extends LegalDocumentEnv {
  MW_LEGAL_TERMS_RECONSENT?: string;
  MW_LEGAL_TERMS_EFFECTIVE_DATE?: string;
  MW_LEGAL_PRIVACY_RECONSENT?: string;
  MW_LEGAL_PRIVACY_EFFECTIVE_DATE?: string;
  MW_LEGAL_REVISION_SUMMARY?: string;
}

/** A configured document: what the consent UI links and the record keeps. */
export type LegalDocument = AcceptedLegalDocument;

const ENV_KEYS: Record<
  LegalDocumentKind,
  { url: keyof LegalDocumentEnv; version: keyof LegalDocumentEnv }
> = {
  terms: { url: "MW_LEGAL_TERMS_URL", version: "MW_LEGAL_TERMS_VERSION" },
  privacy: { url: "MW_LEGAL_PRIVACY_URL", version: "MW_LEGAL_PRIVACY_VERSION" },
};

/**
 * The one document `kind` describes, or null when its pair is not fully,
 * validly configured. The URL takes the `marketingSiteUrl` posture — an
 * explicit http/https allowlist, so a `javascript:` value can never become
 * an anchor the consent label renders.
 */
function configuredLegalDocument(
  kind: LegalDocumentKind,
  env: LegalDocumentEnv,
): LegalDocument | null {
  const rawUrl = env[ENV_KEYS[kind].url];
  const version = env[ENV_KEYS[kind].version];
  const isPairNotFullyConfigured =
    rawUrl === undefined || rawUrl.trim() === "" || version === undefined || version.trim() === "";
  if (isPairNotFullyConfigured) return null;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return { kind, url: url.toString(), version };
  } catch {
    return null;
  }
}

/**
 * Every configured document, in the fixed `terms`-then-`privacy` order the
 * consent label renders. Empty = the consent step does not exist.
 */
export function configuredLegalDocuments(env: LegalDocumentEnv = process.env): LegalDocument[] {
  const documents: LegalDocument[] = (["terms", "privacy"] as const)
    .map((kind) => configuredLegalDocument(kind, env))
    .filter((document) => document !== null);
  return documents;
}

const REVISION_ENV_KEYS: Record<
  LegalDocumentKind,
  { reconsent: keyof LegalRevisionEnv; effectiveDate: keyof LegalRevisionEnv }
> = {
  terms: { reconsent: "MW_LEGAL_TERMS_RECONSENT", effectiveDate: "MW_LEGAL_TERMS_EFFECTIVE_DATE" },
  privacy: {
    reconsent: "MW_LEGAL_PRIVACY_RECONSENT",
    effectiveDate: "MW_LEGAL_PRIVACY_EFFECTIVE_DATE",
  },
};

/** The revision notice page's whole derived configuration. */
export interface LegalRevisionNotice {
  /** {@link configuredLegalDocuments} verbatim — empty = the page does not exist. */
  documents: LegalDocument[];
  /** Kinds whose revision requires explicit re-consent (`"true"` strict). */
  reconsentKinds: ReadonlySet<LegalDocumentKind>;
  /** Display-only effective-date strings, verbatim; absent = no date line. */
  effectiveDates: Partial<Record<LegalDocumentKind, string>>;
  /** Operator free-text summary, verbatim; null = catalog copy only. */
  summary: string | null;
}

/**
 * Everything the revision notice page derives from env, in one derived value —
 * the only shape that crosses a loader (raw env never does). A revision
 * env var whose document pair is not configured is dead weight, fail-dark
 * like the pair itself.
 */
export function configuredLegalRevisionNotice(
  env: LegalRevisionEnv = process.env,
): LegalRevisionNotice {
  const documents = configuredLegalDocuments(env);
  const effectiveDates: Partial<Record<LegalDocumentKind, string>> = {};
  const reconsentKinds = new Set<LegalDocumentKind>(
    documents
      .filter(({ kind }) => {
        const keys = REVISION_ENV_KEYS[kind];
        // Strict "true" comparison — the existing boolean-gate practice.
        return env[keys.reconsent] === "true";
      })
      .map(({ kind }) => kind),
  );
  for (const { kind } of documents) {
    const keys = REVISION_ENV_KEYS[kind];
    const effectiveDate = env[keys.effectiveDate];
    if (effectiveDate !== undefined && effectiveDate.trim() !== "") {
      effectiveDates[kind] = effectiveDate;
    }
  }
  const summary = env.MW_LEGAL_REVISION_SUMMARY;
  return {
    documents,
    reconsentKinds,
    effectiveDates,
    summary: summary !== undefined && summary.trim() !== "" ? summary : null,
  };
}

/** Which ceremony the interstitial holds over one person's stale set. */
export type LegalRevisionMode = "consent" | "notice";

/**
 * Require consent for the entire stale set when any document lacks an initial agreement
 * or requires renewed consent. A notice alone is appropriate only when all documents have
 * previous acceptance and none requires consent.
 */
export function legalRevisionMode(
  stale: readonly { kind: LegalDocumentKind }[],
  acceptedKinds: ReadonlySet<LegalDocumentKind>,
  reconsentKinds: ReadonlySet<LegalDocumentKind>,
): LegalRevisionMode {
  const needsConsent = stale.some(
    ({ kind }) => !acceptedKinds.has(kind) || reconsentKinds.has(kind),
  );
  return needsConsent ? "consent" : "notice";
}
