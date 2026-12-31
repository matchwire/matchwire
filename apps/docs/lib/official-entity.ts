// The official entity's JSON-LD: the operator and the product, or the operator
// and the documentation, named with the same stable `@id`s the marketing site
// uses, so a reader that meets matchwire on any of the three origins can fold
// the descriptions into one entity (docs/decisions/0244).
//
// Every value here is a TRANSCRIPTION of the site's ledger
// (matchwire/matchwire-site, app/lib/official-profiles.ts and
// app/lib/structured-data.ts) — the site is the spelling canon. Change a
// spelling there and the same change is due here; nothing here is a claim the
// site does not already make. The ledger's `verifiedOn` rows are the only
// source of `sameAs`, transcribed into `OFFICIAL_SAME_AS` below.
//
// The legal name is the one value the public repository does not hold: it
// reaches the official deployments as `MW_OFFICIAL_LEGAL_NAME`, transcribed
// from the same ledger, and is read when the graph is built, never when this
// module is evaluated. A build or instance without it carries the organization
// node without `legalName`. This module imports nothing else and runs under
// plain Node and in a Next.js layout. In the app it is reached only through
// official-entity.server.ts, so the legal name never enters a self-hosted
// instance's client bundle; apps/docs carries a byte-identical copy of this
// file in lib/, pinned by test — the docs app takes no workspace dependency.

const OFFICIAL_SITE_ORIGIN = "https://matchwire.ai";
export const OFFICIAL_APP_ORIGIN = "https://app.matchwire.ai";
export const OFFICIAL_DOCS_ORIGIN = "https://matchwire.dev";

export const ORGANIZATION_ID = `${OFFICIAL_SITE_ORIGIN}/#organization`;
export const APP_ID = `${OFFICIAL_APP_ORIGIN}/#app`;
export const DOCS_WEBSITE_ID = `${OFFICIAL_DOCS_ORIGIN}/#website`;

const BRAND_NAME = "matchwire";

/** The operator, exactly as the site spells it: brand name, site url and logo, contact. The legal name arrives separately. */
export const OFFICIAL_ORGANIZATION = {
  name: BRAND_NAME,
  url: OFFICIAL_SITE_ORIGIN,
  logo: `${OFFICIAL_SITE_ORIGIN}/icon-512.png`,
  email: "contact@matchwire.ai",
} as const;

/**
 * The operator's legal name as the official deployment carries it in
 * `MW_OFFICIAL_LEGAL_NAME`, read at call time; `undefined` when the variable
 * is unset or blank, so a local, pull-request or self-hosted instance never
 * has to know it.
 */
export function officialLegalName(): string | undefined {
  const raw = process.env.MW_OFFICIAL_LEGAL_NAME?.trim();
  return raw === undefined || raw === "" ? undefined : raw;
}

/**
 * The `sameAs` set: the site ledger's profile and repository rows a human has
 * verified, in ledger order: the GitHub organization and the source
 * repository. An empty list omits the key, because `sameAs: []` would read as
 * "we have no official profiles".
 */
export const OFFICIAL_SAME_AS: readonly string[] = [
  "https://github.com/matchwire",
  "https://github.com/matchwire/matchwire",
];

export type OfficialEntitySelf = "app" | "docs";

type JsonLdNode = Record<string, unknown> & { "@id": string; "@type": string };

/**
 * One `@graph` with two nodes: the organization and the origin's own node —
 * the product (`WebApplication`, `provider` → organization) or the
 * documentation (`WebSite`, `publisher` → organization). Locale-free. The
 * organization's key order is the site's; `legalName` is present only while
 * a value is known, the way `sameAs` is present only while non-empty. An
 * explicit blank `legalName` means "none" (an omitted one reads the env).
 */
export function officialEntityGraph(
  self: OfficialEntitySelf,
  sameAs: readonly string[] = OFFICIAL_SAME_AS,
  legalName: string | undefined = officialLegalName(),
) {
  const organization: JsonLdNode = {
    "@type": "Organization",
    "@id": ORGANIZATION_ID,
    name: OFFICIAL_ORGANIZATION.name,
    ...(legalName === undefined || legalName.trim() === "" ? {} : { legalName: legalName.trim() }),
    url: OFFICIAL_ORGANIZATION.url,
    logo: OFFICIAL_ORGANIZATION.logo,
    email: OFFICIAL_ORGANIZATION.email,
    ...(sameAs.length > 0 ? { sameAs: [...sameAs] } : {}),
  };
  const own: JsonLdNode =
    self === "app"
      ? {
          "@type": "WebApplication",
          "@id": APP_ID,
          name: BRAND_NAME,
          url: OFFICIAL_APP_ORIGIN,
          applicationCategory: "BusinessApplication",
          provider: { "@id": ORGANIZATION_ID },
        }
      : {
          "@type": "WebSite",
          "@id": DOCS_WEBSITE_ID,
          name: BRAND_NAME,
          url: OFFICIAL_DOCS_ORIGIN,
          publisher: { "@id": ORGANIZATION_ID },
        };
  return { "@context": "https://schema.org", "@graph": [organization, own] };
}

/**
 * Serialize for a `<script type="application/ld+json">`: JSON text with every
 * `<` escaped so nothing can close the script element early.
 */
export function officialEntityScript(
  self: OfficialEntitySelf,
  sameAs: readonly string[] = OFFICIAL_SAME_AS,
  legalName: string | undefined = officialLegalName(),
): string {
  return JSON.stringify(officialEntityGraph(self, sameAs, legalName)).replaceAll("<", "\\u003c");
}
