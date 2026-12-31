import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/** A value that exists for a parameter, so the unknown name sits in one place at a time. */
const KNOWN_PARAMETER: Record<string, string> = { lang: "ja" };

/** The parameter a route segment names (`[x]`, `[...x]`, `[[...x]]`), if it names one. */
export const parameterOf = (segment: string) =>
  /^\[{1,2}(?:\.\.\.)?([^\]]+)\]{1,2}$/.exec(segment)?.[1];

/**
 * Unknown paths for one route shape as the build's route manifest spells it
 * (`/[lang]`, `/[lang]/docs/[[...slug]]`, …): one with `name` in every
 * parameter, and one per parameter with the others at a value that exists.
 */
export function unknownPaths(shape: string, name: string): string[] {
  const segments = shape.split("/").slice(1);
  const dynamic = segments.flatMap((segment, index) =>
    parameterOf(segment) === undefined ? [] : [index],
  );
  assert.notEqual(dynamic.length, 0, `${shape} names no parameter`);
  const path = (unknown: (index: number) => boolean, tag: string) =>
    `/${segments
      .map((segment, index) => {
        const parameter = parameterOf(segment);
        if (parameter === undefined) return segment;
        return unknown(index) ? `${name}-${tag}-${index}` : KNOWN_PARAMETER[parameter];
      })
      .join("/")}`;
  return [
    path(() => true, "all"),
    ...dynamic.map((only) =>
      path(
        (index) =>
          index === only ||
          KNOWN_PARAMETER[parameterOf(segments[index] as string) as string] === undefined,
        `only${only}`,
      ),
    ),
  ];
}

export type Shapes = { pages: string[]; handlers: string[] };

/**
 * The route shapes under the app directory `appDir` that pass through a parameter, as the route
 * manifest spells them, told apart by the file that answers them. A route
 * group names no segment; a directory convention this cannot map (a parallel
 * slot, an intercepting route) is refused rather than guessed.
 */
export function walkedShapes(appDir: string): Shapes {
  const shapes: Shapes = { pages: [], handlers: [] };
  for (const entry of readdirSync(appDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const kind = /^(page|route)\.[cm]?[jt]sx?$/.exec(entry.name)?.[1];
    if (kind === undefined) continue;
    const directories = entry.parentPath.slice(appDir.length).split("/").filter(Boolean);
    // A private folder is never routed.
    if (directories.some((directory) => directory.startsWith("_"))) continue;
    for (const directory of directories)
      assert.equal(
        /^@|^\(\.+\)./.test(directory),
        false,
        `${join(entry.parentPath, entry.name)}: no reading of ${directory}`,
      );
    const segments = directories.filter((directory) => !/^\(.*\)$/.test(directory));
    if (!segments.some((segment) => parameterOf(segment) !== undefined)) continue;
    (kind === "page" ? shapes.pages : shapes.handlers).push(`/${segments.join("/")}`);
  }
  return { pages: shapes.pages.sort(), handlers: shapes.handlers.sort() };
}
