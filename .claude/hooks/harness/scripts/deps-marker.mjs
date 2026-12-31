// The install command and its marker, one definition (docs/decisions/0250):
// `ensure-deps.mjs` (the SessionStart hook in harness/) reads the marker before
// any install and `worktree-create.mjs` writes it after its own, so a
// `just worktree` checkout is never installed twice. The marker holds the
// `pnpm-lock.yaml` digest, so a lockfile change invalidates it, and the path of
// the checkout that was installed, so a copy does not count: the Claude desktop
// app copies the root `node_modules` into a worktree it makes, marker included,
// and leaves out the ones of the workspace packages. A bare `node_modules` is
// NOT proof either (a failed install leaves a partial tree).
// `node:` builtins only: the hook imports this by relative path before install.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// What fills `node_modules` in every tree, behind the config's `launcher`. Not
// a config value: the marker below holds the lockfile's digest, which describes
// `node_modules` only when the install may not rewrite the lockfile.
export const INSTALL_COMMAND = "pnpm install --frozen-lockfile";

const MARKER = ["node_modules", ".mw-deps-ok"];

/** Where the marker lives under `root`. */
export const depsMarkerPath = (root) => join(root, ...MARKER);

// The marker's first line: the digest of what --frozen-lockfile installs from.
// A checkout without a lockfile gets a sentinel (still "was installed once").
export function lockfileDigest(root) {
  try {
    return createHash("sha256")
      .update(readFileSync(join(root, "pnpm-lock.yaml")))
      .digest("hex");
  } catch {
    return "no-lockfile";
  }
}

// The whole marker. The real path, so that a symlink to the checkout or another
// spelling of its path names the same checkout.
const markerText = (root, digest) => `${digest}\n${realpathSync.native(root)}\n`;

/**
 * Record a completed install of `root`. Where the lockfile can move during the
 * install (a fast-forward of the same checkout), pass the digest read before
 * it, so that the marker never names a lockfile that was not installed.
 */
export function writeDepsMarker(root, digest = lockfileDigest(root)) {
  const marker = depsMarkerPath(root);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, markerText(root, digest));
}

/** Whether `root`'s marker records an install of its current lockfile. */
export function depsCurrent(root) {
  try {
    return readFileSync(depsMarkerPath(root), "utf8") === markerText(root, lockfileDigest(root));
  } catch {
    return false;
  }
}
