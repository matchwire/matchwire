import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "vite";
import { afterAll, describe, expect, it } from "vitest";
import {
  markDebugId,
  markDebugIdFiles,
  NOTHING_MARKED_LINE,
  sentryDebugIdMarks,
  withChunkLine,
} from "./sentry-debug-id-marks";

const ID = "ca9c48ed-b482-42da-8516-83581e76d738";
/** A script as the Sentry build plugin leaves it: its own script, then the chunk's code. */
const SCRIPT = `!function(){try{var e=globalThis,n=(new e.Error).stack;n&&(e._sentryDebugIds=e._sentryDebugIds||{},e._sentryDebugIds[n]="${ID}",e._sentryDebugIdIdentifier="sentry-dbid-${ID}")}catch(e){}}();export const a=1;`;
const MAP = JSON.stringify({ version: 3, sources: ["a.ts"], mappings: "AAAA" });

describe("markDebugId", () => {
  it("appends the line to the script and sets the same value in the map, and changes nothing else of either", () => {
    const marks = markDebugId(SCRIPT, MAP);
    expect(marks).toEqual({
      marked: true,
      debugId: ID,
      script: `${SCRIPT}\n//# debugId=${ID}\n`,
      map: JSON.stringify({ version: 3, sources: ["a.ts"], mappings: "AAAA", debug_id: ID }),
    });
  });

  it("adds no empty line to a script that ends with a line break", () => {
    const marks = markDebugId(`${SCRIPT}\n`, MAP);
    expect(marks.marked && marks.script).toBe(`${SCRIPT}\n//# debugId=${ID}\n`);
  });

  it("replaces a debug_id the map already held", () => {
    const marks = markDebugId(SCRIPT, JSON.stringify({ version: 3, debug_id: "another" }));
    expect(marks.marked && JSON.parse(marks.map)).toEqual({ version: 3, debug_id: ID });
  });

  it("leaves a script that states no identifier", () => {
    expect(markDebugId("export const a=1;", MAP)).toEqual({
      marked: false,
      reason: "no identifier",
    });
  });

  it("leaves a script with no map beside it", () => {
    expect(markDebugId(SCRIPT, undefined)).toEqual({ marked: false, reason: "no map" });
  });

  it.each([
    ["text that is no JSON", "{"],
    ["a list", "[]"],
    ["null", "null"],
    ["a string", '"map"'],
  ])("leaves a script whose map is %s", (_what, map) => {
    expect(markDebugId(SCRIPT, map)).toEqual({
      marked: false,
      reason: "map is not a JSON object",
    });
  });

  it("does not mark its own output a second time", () => {
    const first = markDebugId(SCRIPT, MAP);
    if (!first.marked) throw new Error("the first pass marked nothing");
    expect(markDebugId(first.script, first.map)).toEqual({
      marked: false,
      reason: "already marked",
    });
  });
});

describe("withChunkLine", () => {
  const chunk = { name: "a", moduleIds: ["/app/apps/web/app/a.ts"] };
  const line = (code: string | undefined) => /\n\/\/ chunk ([0-9a-f]{64})\n$/.exec(code ?? "")?.[1];
  const at = (c: typeof chunk, root: string, side: string) =>
    line(withChunkLine("x", c, root, side));

  it("ends the code with one comment line and moves nothing before it", () => {
    const ended = withChunkLine("export const a=1;", chunk, "/app/apps/web", "client");
    expect(ended).toBe(`export const a=1;\n// chunk ${line(ended)}\n`);
    expect(withChunkLine("export const a=1;\n", chunk, "/app/apps/web", "client")).toBe(ended);
  });

  it("writes another line for another name, other modules or the other build, and the same line for the same chunk under another root", () => {
    const first = at(chunk, "/app/apps/web", "client");
    expect(first).toBeDefined();
    expect(at({ ...chunk, name: "b" }, "/app/apps/web", "client")).not.toBe(first);
    expect(
      at({ ...chunk, moduleIds: ["/app/apps/web/app/b.ts"] }, "/app/apps/web", "client"),
    ).not.toBe(first);
    // The same chunk in the server's build is another script with another map.
    expect(at(chunk, "/app/apps/web", "ssr")).not.toBe(first);
    expect(at({ name: "a", moduleIds: ["/other/app/a.ts"] }, "/other", "client")).toBe(first);
  });

  it("leaves a chunk without code as it is", () => {
    expect(withChunkLine("\n", chunk, "/app/apps/web", "client")).toBeUndefined();
    expect(withChunkLine("", chunk, "/app/apps/web", "client")).toBeUndefined();
  });
});

describe("markDebugIdFiles and the plugin", () => {
  const dir = mkdtempSync(join(tmpdir(), "mw-sentry-debug-id-marks-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A build's output directory with the given files, and the bundle that names its scripts. */
  function output(name: string, files: Record<string, string>) {
    const out = mkdtempSync(join(dir, `${name}-`));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(out, file), text);
    const bundle = Object.fromEntries(
      Object.keys(files)
        .filter((file) => !file.endsWith(".map"))
        .map((file) => [file, { type: file.endsWith(".js") ? "chunk" : "asset", fileName: file }]),
    );
    return { out, bundle, read: (file: string) => readFileSync(join(out, file), "utf8") };
  }

  /** Runs the plugin's hook over an output and answers the lines it warned with. */
  function write(out: string | undefined, bundle: unknown): string[] {
    const { writeBundle } = sentryDebugIdMarks() as Plugin & { writeBundle: unknown };
    if (typeof writeBundle !== "function") throw new Error("the plugin has no writeBundle hook");
    const warned: string[] = [];
    Reflect.apply(writeBundle, { warn: (line: string) => warned.push(line) }, [
      { dir: out },
      bundle,
    ]);
    return warned;
  }

  it("writes the script and the map `<script>.map` together", () => {
    const { out, read } = output("pair", { "a.js": SCRIPT, "a.js.map": MAP });
    expect(markDebugIdFiles(join(out, "a.js")).marked).toBe(true);
    expect(read("a.js")).toBe(`${SCRIPT}\n//# debugId=${ID}\n`);
    expect(JSON.parse(read("a.js.map")).debug_id).toBe(ID);
  });

  it("writes neither file when the map cannot be read as an object, and creates no map where there is none", () => {
    const { out, read } = output("neither", { "a.js": SCRIPT, "a.js.map": "{", "b.js": SCRIPT });
    expect(markDebugIdFiles(join(out, "a.js")).marked).toBe(false);
    expect(markDebugIdFiles(join(out, "b.js")).marked).toBe(false);
    expect(read("a.js")).toBe(SCRIPT);
    expect(read("a.js.map")).toBe("{");
    expect(read("b.js")).toBe(SCRIPT);
    expect(existsSync(join(out, "b.js.map"))).toBe(false);
  });

  it("marks every script of the bundle that states an identifier, leaves the others and the assets, and says nothing", () => {
    const { out, bundle, read } = output("bundle", {
      "a.js": SCRIPT,
      "a.js.map": MAP,
      "empty.js": "\n",
      "empty.js.map": MAP,
      "style.css": `/* sentry-dbid-${ID} */`,
      "style.css.map": MAP,
    });
    expect(write(out, bundle)).toEqual([]);
    expect(read("a.js")).toBe(`${SCRIPT}\n//# debugId=${ID}\n`);
    expect(read("empty.js")).toBe("\n");
    expect(read("empty.js.map")).toBe(MAP);
    expect(read("style.css")).toBe(`/* sentry-dbid-${ID} */`);
    expect(read("style.css.map")).toBe(MAP);
  });

  it("says one fixed line when the build wrote scripts and none states an identifier, and does not throw", () => {
    const { out, bundle } = output("unmarked", { "a.js": "export const a=1;", "a.js.map": MAP });
    expect(write(out, bundle)).toEqual([NOTHING_MARKED_LINE]);
  });

  it("says nothing on a second pass over the same output, and changes no file", () => {
    const { out, bundle, read } = output("twice", { "a.js": SCRIPT, "a.js.map": MAP });
    expect(write(out, bundle)).toEqual([]);
    const [script, map] = [read("a.js"), read("a.js.map")];
    expect(write(out, bundle)).toEqual([]);
    expect([read("a.js"), read("a.js.map")]).toEqual([script, map]);
  });

  it("its renderChunk ends a chunk with the line of its build and of the config's root, says that the map stands, and leaves an empty chunk", () => {
    const plugin = sentryDebugIdMarks() as Plugin & {
      renderChunk: unknown;
      configResolved: unknown;
    };
    const { renderChunk, configResolved } = plugin;
    if (typeof renderChunk !== "function" || typeof configResolved !== "function") {
      throw new Error("the plugin has no renderChunk or no configResolved hook");
    }
    const chunk = { name: "a", moduleIds: ["/app/apps/web/app/a.ts"] };
    const code = "export const a=1;\n";
    Reflect.apply(configResolved, undefined, [{ root: "/app/apps/web" }]);
    for (const side of ["client", "ssr"]) {
      const context = { environment: { name: side } };
      expect(Reflect.apply(renderChunk, context, [code, chunk])).toEqual({
        code: withChunkLine(code, chunk, "/app/apps/web", side),
        map: null,
      });
      expect(Reflect.apply(renderChunk, context, ["\n", chunk])).toBeNull();
    }
  });

  it("says nothing for a build that wrote no script, or into no directory", () => {
    const { out, bundle } = output("assets", { "style.css": "a{}" });
    expect(write(out, bundle)).toEqual([]);
    expect(write(undefined, { "a.js": { type: "chunk", fileName: "a.js" } })).toEqual([]);
  });
});
