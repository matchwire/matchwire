import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The names of the build's outputs: what Next's router compares a request's
 * path with, as it is spelled and then decoded (docs/decisions/0259). They
 * are the values of the app route manifest and the keys of the pages
 * manifest — the two collections that comparison is made over. Names only:
 * nothing here says which output answers, or what it answers with. Some of
 * the names are Next's own, made for no file of the app; those are told from
 * the rest by the name, and a path that asks for one is not handed to Next.
 */

/** Under the build directory: the file whose values are names, and the file whose keys are. */
export const BUILD_NAME_FILES = Object.freeze({
  values: "app-path-routes-manifest.json",
  keys: join("server", "pages-manifest.json"),
});

/** The one line the production server writes when the names do not read; it then does not start. */
export const NO_BUILD_NAMES_LINE =
  "[docs] cannot read the names of the build's outputs under .next; the server does not start";

/** The names of the build's outputs, and which of them Next added itself. */
export interface BuildNames {
  /** Every name: what the router compares a path with. */
  all: ReadonlySet<string>;
  /**
   * The names no file of the app made: Next's own "not found" and failure
   * pages. They are every key of the pages manifest — the app has no pages
   * directory, so Next wrote each of them — and the values of the app route
   * manifest that hold a segment beginning with `_`: an app folder named
   * that way is private and routes nothing, so no file of the app gives a
   * name of that shape. Read from the names alone, never from a list kept
   * here.
   */
  nextOwn: ReadonlySet<string>;
}

/**
 * The names in the build under `buildDirectory`. Throws when either file is
 * missing or is not a JSON object of strings.
 */
export function readBuildNames(buildDirectory: string): BuildNames {
  const values = Object.values(strings(join(buildDirectory, BUILD_NAME_FILES.values)));
  const keys = Object.keys(strings(join(buildDirectory, BUILD_NAME_FILES.keys)));
  return {
    all: new Set([...values, ...keys]),
    nextOwn: new Set([...values.filter(holdsAnUnderscoreSegment), ...keys]),
  };
}

const holdsAnUnderscoreSegment = (name: string) =>
  name.split("/").some((segment) => segment.startsWith("_"));

function strings(file: string): Record<string, string> {
  const read: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof read !== "object" || read === null || Array.isArray(read))
    throw new TypeError("not an object of names");
  for (const value of Object.values(read))
    if (typeof value !== "string") throw new TypeError("not an object of names");
  return read as Record<string, string>;
}
