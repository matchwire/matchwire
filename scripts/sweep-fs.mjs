// Filesystem tolerance for live-tree sweeps. The check scripts enumerate the
// real repository and then stat/read each entry, while sibling processes (the
// test lane's on-tree fixtures, an editor save, a branch switch) may remove an
// entry in between. A vanished file has no findings — the sweep judges the
// files that still exist at read time — so ENOENT after enumeration is a
// skip. Every other error (EACCES, EISDIR, …) still throws: absorbing those
// would let "cannot read what should be readable" pass silently as
// "no violations".
import { readdirSync, readFileSync, statSync } from "node:fs";

const ENOENT_RETRY_LIMIT = 4;

/** The file's text, or null when it vanished between enumeration and read. */
export function readFileIfPresent(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The path's stats, or null when it vanished (a dangling symlink reports
 * ENOENT through statSync too, so it is absorbed by the same path).
 */
export function statIfPresent(path) {
  try {
    return statSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * `readdirSync(base, { recursive: true })` against a live tree: a subtree
 * vanishing mid-enumeration fails the whole call with ENOENT, so retry
 * against the now-smaller tree. Bounded — a persistent ENOENT (the base
 * itself is gone) still throws.
 */
export function readdirRecursive(base) {
  for (let attempt = 0; ; attempt++) {
    try {
      return readdirSync(base, { recursive: true });
    } catch (error) {
      if (error?.code !== "ENOENT" || attempt >= ENOENT_RETRY_LIMIT) throw error;
    }
  }
}
