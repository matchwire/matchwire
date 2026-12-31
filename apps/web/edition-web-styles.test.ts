import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, sep } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build, type Plugin, type Rollup } from "vite";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  EDITION_WEB_APP_CSS_FILE,
  EDITION_WEB_APP_DIRECTORY,
  EDITION_WEB_STYLES_PLUGIN,
  editionWebStyleSourcesCss,
  editionWebStylesPlugin,
  readEditionWebStyleSources,
} from "./edition-web-styles";

const MODULE = "test-ee-web-module";

/**
 * A parent this file owns, outside the app: the directories the reads below
 * name are made under it, because a directory of the app is refused and the
 * app commits none outside itself.
 */
const parent = mkdtempSync(join(tmpdir(), "mw-edition-web-styles-"));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

/** A directory under the parent, made now. */
function directory(name: string): string {
  const made = join(parent, name);
  mkdirSync(made, { recursive: true });
  return made;
}

const FIRST = directory("first");
const SECOND = directory("second");
const FILE = join(parent, "a-file.txt");
writeFileSync(FILE, "not a directory\n");

/** An import seam that answers with `styleSources` and remembers what it was asked for. */
function moduleWith(styleSources: unknown) {
  return vi.fn(async (_specifier: string) => ({ styleSources }));
}

/** A sparse array: an entry, a hole, an entry. */
function holed(): unknown[] {
  const sparse: unknown[] = [];
  sparse[0] = FIRST;
  sparse[2] = SECOND;
  return sparse;
}

function read(styleSources: unknown) {
  return readEditionWebStyleSources(
    { MW_EE_WEB_MODULE: MODULE },
    { importModule: moduleWith(styleSources) },
  );
}

describe("readEditionWebStyleSources", () => {
  it.each([
    ["unset", {}],
    ["empty", { MW_EE_WEB_MODULE: "" }],
  ])("%s: answers no directories and imports nothing", async (_name, env) => {
    const importModule = moduleWith([FIRST]);
    expect(await readEditionWebStyleSources(env, { importModule })).toEqual([]);
    expect(importModule).not.toHaveBeenCalled();
  });

  it("imports the variable's value verbatim and answers the module's directories in its order", async () => {
    const importModule = moduleWith([SECOND, FIRST]);
    const specifier = "file:///somewhere/else/../test-ee-web.mjs?x=1";
    const directories = await readEditionWebStyleSources(
      { MW_EE_WEB_MODULE: specifier },
      { importModule },
    );
    expect(importModule.mock.calls).toEqual([[specifier]]);
    expect(directories).toStrictEqual([SECOND, FIRST]);
  });

  it("imports with a real dynamic import when no seam is given", async () => {
    await expect(
      readEditionWebStyleSources({ MW_EE_WEB_MODULE: "test-ee-not-there" }),
    ).rejects.toThrow('could not be imported (specifier: "test-ee-not-there")');
  });

  it("answers each directory once, in its normalized spelling, however the entries spell it", async () => {
    const spelt = [`${FIRST}${sep}`, join(FIRST, "..", "first"), FIRST, SECOND, SECOND];
    expect(await read(spelt)).toStrictEqual([FIRST, SECOND]);
  });

  it("a module that cannot be imported: names the variable and the specifier, keeps the cause", async () => {
    const cause = new Error("Cannot find module");
    const attempt = readEditionWebStyleSources(
      { MW_EE_WEB_MODULE: "test-ee-not-there" },
      { importModule: () => Promise.reject(cause) },
    );
    await expect(attempt).rejects.toThrow(
      'MW_EE_WEB_MODULE is set but its module could not be imported (specifier: "test-ee-not-there")',
    );
    await expect(attempt).rejects.toHaveProperty("cause", cause);
  });

  it.each([
    ["no export", undefined],
    ["an object", { 0: FIRST, length: 1 }],
    ["a string", FIRST],
  ])("refuses `styleSources` that is not an array: %s", async (_name, styleSources) => {
    await expect(read(styleSources)).rejects.toThrow(
      /MW_EE_WEB_MODULE .*`styleSources` is not an array/,
    );
  });

  it.each([
    ["a number", [1], "is not a path (item 0: a value of type number)"],
    ["null", [null], "is not a path (item 0: null)"],
    ["an empty string", [""], 'is not a path (item 0: "")'],
    ["a hole", holed(), "is not a path (item 1: a value of type undefined)"],
    ["a relative path", ["app/testing"], 'is not absolute (item 0: "app/testing")'],
    [
      "a directory that does not exist",
      [join(parent, "not-there")],
      `is not a directory that exists (item 0: ${JSON.stringify(join(parent, "not-there"))})`,
    ],
    ["a file", [FILE], `is not a directory that exists (item 0: ${JSON.stringify(FILE)})`],
    [
      "a directory of the app",
      [join(EDITION_WEB_APP_DIRECTORY, "app", "testing")],
      `carries a directory of this app (item 0: ${JSON.stringify(join(EDITION_WEB_APP_DIRECTORY, "app", "testing"))})`,
    ],
    [
      "the app itself",
      [EDITION_WEB_APP_DIRECTORY],
      `carries a directory of this app (item 0: ${JSON.stringify(EDITION_WEB_APP_DIRECTORY)})`,
    ],
    [
      "the app's parent",
      [dirname(EDITION_WEB_APP_DIRECTORY)],
      `carries a directory that contains this app (item 0: ${JSON.stringify(dirname(EDITION_WEB_APP_DIRECTORY))})`,
    ],
    [
      "the repository root",
      [dirname(dirname(EDITION_WEB_APP_DIRECTORY))],
      "carries a directory that contains this app (item 0",
    ],
    [
      "the file system's root",
      [parse(EDITION_WEB_APP_DIRECTORY).root],
      "carries a directory that contains this app (item 0",
    ],
  ])("refuses an entry that is %s, and names it", async (_name, styleSources, detail) => {
    await expect(read(styleSources)).rejects.toThrow(detail);
    await expect(read(styleSources)).rejects.toThrow("The bundle is refused whole");
  });

  it("refuses the app's directory however an entry reaches it", async () => {
    // The spelling the disk holds is what the rule reads, not the entry's.
    const indirect = join(EDITION_WEB_APP_DIRECTORY, "app", "..", "app", "testing");
    await expect(read([indirect])).rejects.toThrow("carries a directory of this app");
  });

  it("the app's directory and its stylesheet are this file's, as the disk spells them", () => {
    expect(EDITION_WEB_APP_DIRECTORY).toBe(
      realpathSync.native(fileURLToPath(new URL(".", import.meta.url))),
    );
    expect(EDITION_WEB_APP_CSS_FILE).toBe(
      realpathSync.native(fileURLToPath(new URL("./app/app.css", import.meta.url))),
    );
  });
});

describe("editionWebStyleSourcesCss", () => {
  it("is one `@source` line per directory, quoted as CSS quotes a string", () => {
    expect(editionWebStyleSourcesCss([FIRST, SECOND])).toBe(
      `@source ${JSON.stringify(FIRST)};\n@source ${JSON.stringify(SECOND)};\n`,
    );
  });

  it("is nothing for no directory", () => {
    expect(editionWebStyleSourcesCss([])).toBe("");
  });
});

describe("editionWebStylesPlugin", () => {
  const plugin = editionWebStylesPlugin([FIRST]);
  const CSS = '@import "tailwindcss";\n';

  /** What the plugin's `transform` answers for `code` under `id`. */
  function transformed(id: string): unknown {
    const { transform } = plugin;
    if (typeof transform !== "function") throw new Error("the plugin no longer transforms");
    return Reflect.apply(transform, undefined, [CSS, id]);
  }

  it("is named, and runs before the plugins that read the stylesheet", () => {
    expect(plugin.name).toBe(EDITION_WEB_STYLES_PLUGIN);
    expect(plugin.enforce).toBe("pre");
  });

  it("appends the `@source` lines to app/app.css, however the file's id is suffixed", () => {
    const expected = { code: `${CSS}\n${editionWebStyleSourcesCss([FIRST])}`, map: null };
    expect(transformed(EDITION_WEB_APP_CSS_FILE)).toStrictEqual(expected);
    expect(transformed(`${EDITION_WEB_APP_CSS_FILE}?v=1`)).toStrictEqual(expected);
  });

  it.each([
    ["a file that only begins like the stylesheet", `${EDITION_WEB_APP_CSS_FILE}x`],
    ["the stylesheet's name in another directory", "/elsewhere/app/app.css"],
    ["a route module", fileURLToPath(new URL("./app/root.tsx", import.meta.url))],
    ["a virtual module", "\0virtual:app.css"],
  ])("touches no other file: %s", (_name, id) => {
    expect(transformed(id)).toBeNull();
  });
});

describe("a Tailwind build through the plugin reads the directory", () => {
  // A file under the parent spelling a class no file of this app spells. The
  // walk of the app does not read this test file (app/app.css), and the class
  // is joined here all the same, so that one file spells it whole.
  const MARK = ["pt", "[13.37rem]"].join("-");
  const marked = directory("marked");
  writeFileSync(
    join(marked, "marked.tsx"),
    `export default function Marked() {\n  return <p className="${MARK}">marked</p>;\n}\n`,
  );

  /** The stylesheet Vite builds from app/app.css, with or without the plugin. */
  async function builtCss(plugins: Plugin[]): Promise<string> {
    const output = (await build({
      configFile: false,
      root: fileURLToPath(new URL(".", import.meta.url)),
      logLevel: "silent",
      plugins: [...plugins, tailwindcss()],
      build: { write: false, minify: false, rollupOptions: { input: EDITION_WEB_APP_CSS_FILE } },
    })) as Rollup.RollupOutput;
    return output.output
      .flatMap((chunk) =>
        chunk.type === "asset" && chunk.fileName.endsWith(".css") ? [chunk] : [],
      )
      .map((asset) => (typeof asset.source === "string" ? asset.source : ""))
      .join("\n");
  }

  it("with the plugin, the stylesheet has the class the directory's file spells", async () => {
    const css = await builtCss([editionWebStylesPlugin([marked])]);
    expect(css).toContain("13.37rem");
    // Not vacuous: the app's own classes are there too.
    expect(css).toContain(".flex");
  }, 60_000);

  it("without it, the stylesheet is the app's own", async () => {
    const css = await builtCss([]);
    expect(css).not.toContain("13.37rem");
    expect(css).toContain(".flex");
  }, 60_000);
});
