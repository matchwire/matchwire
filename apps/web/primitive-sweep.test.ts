import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Primitive sweep (DB-free, runs under `pnpm test` — the PR gate).
 *
 * Invariant: outside `components/ui/`, app sources carry NO raw `<details`,
 * NO hand-written `aria-expanded=` — inline disclosure goes through the
 * Disclosure primitive, which owns the aria wiring — and NO numeric
 * `durationMs:` literal (the undo window's one origin is the toast
 * primitive's `UNDO_TOAST_MS`, docs/decisions/0138). The allowlists are
 * EMPTY and stay empty: a hit here means either migrate the surface to the
 * primitive or make the exception explicit in this file with its reason.
 */

const webRoot = dirname(fileURLToPath(import.meta.url));
const appDir = join(webRoot, "app");

const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", ".react-router"]);

/** Paths (app-relative, posix) allowed to keep a raw `<details`. */
const DETAILS_ALLOWLIST = new Set<string>([]);

/** Paths (app-relative, posix) allowed to write `aria-expanded=` by hand. */
const ARIA_EXPANDED_ALLOWLIST = new Set<string>([]);

/**
 * Paths (app-relative, posix) allowed a numeric `durationMs:` literal. The
 * undo window has ONE origin — `UNDO_TOAST_MS` in the toast primitive
 * (docs/decisions/0138 rule 1) — so a hand-written duration cannot ship.
 */
const DURATION_MS_ALLOWLIST = new Set<string>([]);

function walk(dir: string, paths: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) walk(join(dir, entry.name), paths);
    } else if (entry.isFile()) {
      paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

// Non-test ts/tsx sources outside components/ui/, app-relative posix paths.
// Read during collection so filesystem latency stays outside each test's timeout.
const SWEPT_SOURCES = walk(appDir)
  .map((file) => relative(appDir, file).split(sep).join("/"))
  .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
  .filter((path) => !path.startsWith("components/ui/"))
  .sort()
  .map((path) => ({ path, content: readFileSync(join(appDir, path), "utf8") }));

function offenders(pattern: RegExp, allowlist: Set<string>): string[] {
  return SWEPT_SOURCES.filter((source) => !allowlist.has(source.path))
    .filter((source) => pattern.test(source.content))
    .map((source) => source.path);
}

describe("primitive sweep prohibits inline disclosure controls", () => {
  it("keeps raw <details out of app sources outside components/ui/", () => {
    expect(offenders(/<details[\s>]/, DETAILS_ALLOWLIST)).toEqual([]);
  });

  it("keeps hand-written aria-expanded= out of app sources outside components/ui/", () => {
    expect(offenders(/aria-expanded=/, ARIA_EXPANDED_ALLOWLIST)).toEqual([]);
  });

  it("keeps numeric durationMs literals out of app sources outside components/ui/", () => {
    expect(offenders(/durationMs:\s*\d/, DURATION_MS_ALLOWLIST)).toEqual([]);
  });

  it("sweeps a non-trivial source set (walk regression canary)", () => {
    const sources = SWEPT_SOURCES;
    expect(sources.length).toBeGreaterThan(150);
    expect(sources.some((source) => source.path === "routes/home.tsx")).toBe(true);
  });
});
