import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Plugin } from "vite";

/**
 * The two marks that tie a built script to its source map for Sentry, written
 * by the web build itself (ADR-0274).
 *
 * The Sentry build plugin writes a script into each chunk that holds code, and
 * that script states the chunk's debug identifier as `sentry-dbid-<uuid>`. The
 * upload that runs later reads neither that script nor the browser's global:
 * `sentry-cli sourcemaps upload` pairs a script with a map only when the
 * script ends with the line `//# debugId=<uuid>` and the map holds the same
 * value in `debug_id`. This module writes those two, from the identifier the
 * plugin's script states. Both are data this repository writes: a comment line
 * and a JSON field, no code of another package.
 *
 * The Sentry plugin derives the identifier from the chunk's code alone, so two
 * chunks with the same code would state one identifier, and a stack frame in
 * one could be read against the other's map. The build has such chunks: the
 * stubs of the route modules are equal byte for byte, and each has its own
 * map. Before the Sentry plugin reads a chunk, this module therefore ends it
 * with a comment that names the chunk, so that each gets its own identifier.
 */

export const SENTRY_DEBUG_ID_MARKS_PLUGIN = "matchwire:sentry-debug-id-marks";

/** What a build says when it wrote scripts and could mark none of them. */
export const NOTHING_MARKED_LINE =
  "[sentry] no script of this build could be marked with a debug identifier, so the source maps will match no script";

/**
 * A chunk's code, ended with a comment that differs for every chunk: a digest
 * of the build it belongs to (`side`, the client's or the server's), of the
 * chunk's name and of the modules it was made from, as paths below `root`. Two
 * chunks of one build with the same name and the same modules would still get
 * the same comment. A chunk without code stays as it is. The comment is the last line, so
 * no position of the code before it moves.
 */
export function withChunkLine(
  code: string,
  chunk: { name: string; moduleIds: readonly string[] },
  root: string,
  side: string,
): string | undefined {
  if (code.trim() === "") return undefined;
  const digest = createHash("sha256")
    .update(JSON.stringify([side, chunk.name, ...chunk.moduleIds.map((id) => relative(root, id))]))
    .digest("hex");
  return `${code}${code.endsWith("\n") ? "" : "\n"}// chunk ${digest}\n`;
}

/** The identifier as the Sentry build plugin's script states it. */
const STATED_IDENTIFIER =
  /sentry-dbid-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

/** A script whose last line is the mark, whatever identifier it names. */
const ENDS_WITH_MARK = /(?:^|\n)\/\/# debugId=[0-9a-fA-F-]+\s*$/;

export type DebugIdMarks =
  | { marked: true; debugId: string; script: string; map: string }
  | {
      marked: false;
      reason: "no identifier" | "already marked" | "no map" | "map is not a JSON object";
    };

/**
 * The script and its map with the two marks, or the reason why neither
 * changes. `map` is the text of the map file beside the script, `undefined`
 * when there is none.
 */
export function markDebugId(script: string, map: string | undefined): DebugIdMarks {
  const debugId = STATED_IDENTIFIER.exec(script)?.[1];
  if (debugId === undefined) return { marked: false, reason: "no identifier" };
  if (ENDS_WITH_MARK.test(script)) return { marked: false, reason: "already marked" };
  if (map === undefined) return { marked: false, reason: "no map" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(map);
  } catch {
    return { marked: false, reason: "map is not a JSON object" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { marked: false, reason: "map is not a JSON object" };
  }
  return {
    marked: true,
    debugId,
    script: `${script}${script.endsWith("\n") ? "" : "\n"}//# debugId=${debugId}\n`,
    map: JSON.stringify({ ...parsed, debug_id: debugId }),
  };
}

/**
 * Marks the script at `scriptFile` and the map at `<scriptFile>.map`, where a
 * build with hidden source maps writes it. Writes both files or neither.
 */
export function markDebugIdFiles(scriptFile: string): DebugIdMarks {
  const mapFile = `${scriptFile}.map`;
  const marks = markDebugId(
    readFileSync(scriptFile, "utf8"),
    existsSync(mapFile) ? readFileSync(mapFile, "utf8") : undefined,
  );
  if (marks.marked) {
    writeFileSync(mapFile, marks.map);
    writeFileSync(scriptFile, marks.script);
  }
  return marks;
}

/**
 * Two hooks. `renderChunk` ends each chunk with its own comment, and runs
 * ahead of the Sentry plugin's hook of the same name, which is why this plugin
 * is `pre` like that one and stands before it in the config. `writeBundle`
 * marks every script the bundler wrote, in the client build and in the server
 * build, once the files are on disk. A build that wrote scripts and holds no
 * marked one says so and goes on: the upload then sends maps that match no
 * script, and the image ships with minified stacks, as it does when the
 * upload fails.
 */
export function sentryDebugIdMarks(): Plugin {
  let root = process.cwd();
  return {
    name: SENTRY_DEBUG_ID_MARKS_PLUGIN,
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      root = config.root;
    },
    renderChunk(code, chunk) {
      const ended = withChunkLine(code, chunk, root, this.environment.name);
      // Only a last line was added, so the chunk's map stands as it is.
      return ended === undefined ? null : { code: ended, map: null };
    },
    writeBundle(options, bundle) {
      if (options.dir === undefined) return;
      let scripts = 0;
      let marked = 0;
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        scripts += 1;
        const marks = markDebugIdFiles(join(options.dir, output.fileName));
        if (marks.marked || marks.reason === "already marked") marked += 1;
      }
      if (scripts > 0 && marked === 0) this.warn(NOTHING_MARKED_LINE);
    },
  };
}
