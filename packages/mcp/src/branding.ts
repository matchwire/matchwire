/**
 * SEP-973 server branding, surfaced in the answer to `initialize` and, on
 * revision 2026-07-28, in the `_meta` of the answer to `server/discover`
 * (`serverInfo.icons` / `serverInfo.websiteUrl`).
 *
 * The icon is a `data:` URI, not an asset URL: the server must brand itself
 * on any self-hosted deployment, where no public web origin is known (and
 * the stdio transport has no origin at all). The bytes are apps/web's
 * `icon-192.png` verbatim — `branding.test.ts` pins that equality so the two
 * cannot drift. PNG because clients supporting icons MUST render `image/png`;
 * SVG support is only a SHOULD.
 *
 * Like the version (see `version.ts`), this is initialize metadata with no
 * compatibility promise — deliberately outside the `contracts/` snapshots.
 */

/** The matchwire wire-mark, 192x192 PNG (apps/web/public/icon-192.png). */
const ICON_192_PNG_BASE64 =
  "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";

export const MCP_SERVER_ICONS = [
  {
    src: `data:image/png;base64,${ICON_192_PNG_BASE64}`,
    mimeType: "image/png",
    sizes: ["192x192"],
  },
];

/** The name and the one line a client may show where a person chooses a connection. */
export const MCP_SERVER_TITLE = "matchwire";
export const MCP_SERVER_DESCRIPTION = "Job search and hiring through a person's own AI.";

/** The implementation's (the OSS product's) website — not the deployment's. */
export const MCP_SERVER_WEBSITE_URL = "https://matchwire.dev";
