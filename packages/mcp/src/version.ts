import { readFileSync } from "node:fs";

/**
 * The server version reported in the MCP initialize handshake is the
 * release-please-managed ROOT package.json version — the same string the
 * deploy-prod workflow tags. `@matchwire/mcp`'s own package.json is a
 * workspace stub pinned at "0.0.0" in git, so the release is the only version
 * with a single updater (ADR-0073).
 *
 * It is read at LOAD time from `release-version.json`, a file INSIDE this
 * package, one level above this module — `src/version.ts` in the workspace
 * and `dist/index.js` in a build sit at the same depth, so one relative path
 * serves both and never leaves the package. release-please writes that file
 * in the same release commit as the root manifest (`extra-files` in
 * release-please-config.json), and the package ships it (`files` in
 * package.json), so a registry install under `node_modules/@matchwire/mcp/`
 * finds it where the workspace does. Nothing outside the package is read: a
 * load-time read of the root manifest three levels up served the workspace
 * and broke every registry install, where three levels above
 * `node_modules/@matchwire/mcp/dist/` is `node_modules/package.json`.
 *
 * The build embeds nothing, so `dist/` carries no version and a build
 * replayed from a cache cannot name an older release (ADR-0062). That the
 * file's value IS the root version is pinned by this package's
 * `test:release` task, the only task that hashes either file.
 *
 * A package laid out without the file, or with one that names no version,
 * must fail loudly here, never report `undefined` or the `0.0.0` placeholder
 * as the release.
 *
 * Deliberately NOT part of the tool-surface snapshots under `contracts/` —
 * it changes on every release and carries no compatibility promise beyond
 * "never the 0.0.0 placeholder".
 */

/** The file release-please writes and the package ships, at the package root. */
export const RELEASE_VERSION_FILE = "release-version.json";

function releaseVersion(): string {
  // A plain literal, not built from the constant above: the package's own
  // sweep reads literals, and a path it can resolve is one it can hold inside
  // the package.
  const file = new URL("../release-version.json", import.meta.url);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (cause) {
    throw new Error(
      `@matchwire/mcp: cannot read ${RELEASE_VERSION_FILE} at the package root (${file.href}) — the release version is read from that file at load time; the package ships it beside dist/ (package.json \`files\`).`,
      { cause },
    );
  }
  const version =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { version?: unknown }).version
      : undefined;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(
      `@matchwire/mcp: ${RELEASE_VERSION_FILE} at the package root (${file.href}) names no version — release-please writes its \`version\` in the release commit.`,
    );
  }
  return version;
}

export const MCP_SERVER_VERSION: string = releaseVersion();
