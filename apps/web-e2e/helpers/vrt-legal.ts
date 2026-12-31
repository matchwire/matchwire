import { E2E_PORT } from "./db";

/**
 * The VRT lane's legal arm: a SECOND web server booted with the
 * `MW_LEGAL_*` contract against the same VRT database, so the legal consent
 * face — which does not exist on the unconfigured community server
 * (ADR-0201's fail-dark) — renders on a real server and pins its baselines.
 * Localhost cookies are port-independent, so the captured candidate
 * sessions walk in unchanged. Offset +25_000 puts the arm in [40000, 44998]
 * for the worktree web-port band (15000–19998, `scripts/dev-ports.mjs`):
 * clear of the nopin (+20_000), brand (+30_000), org-signup (+40_000)
 * and e2e legal (+45_000) lanes when they share a
 * machine, and below 65535 for every checkout — +46_000 would not be.
 */
export const VRT_LEGAL_PORT = E2E_PORT + 25_000;

/** The document identifiers the legal arm is configured at (the mock's values). */
export const VRT_LEGAL_TERMS_URL = "https://matchwire.ai/legal/terms";
export const VRT_LEGAL_PRIVACY_URL = "https://matchwire.ai/legal/privacy";
export const VRT_LEGAL_VERSION = "2026-09-01";
/**
 * The identifier the revision persona's ledger rows sit at — older than the
 * configured one, so the fold reads both documents stale; the terms
 * RECONSENT flag makes it the consent arm of the revision face.
 */
export const VRT_LEGAL_SUPERSEDED_VERSION = "2026-06-01";

/** The env the legal arm's server carries (the mock's revision state, verbatim). */
export const VRT_LEGAL_ENV = {
  MW_LEGAL_TERMS_URL: VRT_LEGAL_TERMS_URL,
  MW_LEGAL_TERMS_VERSION: VRT_LEGAL_VERSION,
  MW_LEGAL_PRIVACY_URL: VRT_LEGAL_PRIVACY_URL,
  MW_LEGAL_PRIVACY_VERSION: VRT_LEGAL_VERSION,
  MW_LEGAL_TERMS_RECONSENT: "true",
  MW_LEGAL_TERMS_EFFECTIVE_DATE: "October 1, 2026",
  MW_LEGAL_PRIVACY_EFFECTIVE_DATE: "October 1, 2026",
  MW_LEGAL_REVISION_SUMMARY:
    "Article 8 now explains when we share personal information with third parties.",
} as const;

/**
 * What the legal arm's server carries besides the legal contract: a mailer,
 * a push key set, the calendar integration's client and the two import
 * sources' clients, so the settings tabs draw their configured shape for the
 * two personas with belongings (the candidate “Yu Ono” and the admin
 * “Saburo Sato”) — the notification switches, the push section, the calendar
 * rows, the import source rows. Every value is a made-up string. Nothing
 * here can deliver or connect: the SMTP URL is the closed port the CI lanes
 * use as a decoy, and no face the lane opens on this server sends mail,
 * pushes, or reaches the calendar provider, Google Drive or Notion. One
 * face could: the import rail's connector picker, whose search this server
 * would carry to Notion for the admin's live row — so the spec that opens it
 * answers the search in the browser (`dialog-fit.axe.spec.ts`). The
 * community server keeps all of them empty, so the seed personas' tabs stay
 * in their unconfigured shape.
 */
export const VRT_EQUIPPED_ENV = {
  MW_SMTP_URL: "smtp://127.0.0.1:1",
  MW_SMTP_FROM: "decoy@example.invalid",
  MW_VAPID_PUBLIC_KEY: "vrt-made-up-public",
  MW_VAPID_PRIVATE_KEY: "vrt-made-up-private",
  MW_VAPID_SUBJECT: "mailto:decoy@example.invalid",
  MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID: "vrt-made-up-client",
  MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET: "vrt-made-up",
  MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID: "vrt-made-up-client",
  MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET: "vrt-made-up",
  MW_CONNECTOR_NOTION_CLIENT_ID: "vrt-made-up-client",
  MW_CONNECTOR_NOTION_CLIENT_SECRET: "vrt-made-up",
} as const;
