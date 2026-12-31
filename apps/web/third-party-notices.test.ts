import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { afterAll, describe, expect, it } from "vitest";
import {
  moduleFile,
  thirdPartyNotices,
  type WrittenOutsideModules,
  writtenPackageManifest,
} from "./third-party-notices";

/**
 * The plugin over an app written under a directory of this file's own: a
 * stylesheet, the supplements and the packages a bundle names. The bundle is
 * handed to the plugin's hook as the build hands it over.
 */
const root = realpathSync(mkdtempSync(join(tmpdir(), "mw-third-party-notices-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const manifest = (name: string) => JSON.stringify({ name, version: "1.0.0", license: "MIT" });
for (const [path, content] of Object.entries({
  "app/app.css": '@import "tailwindcss";\n',
  "third-party-notices/supplements.json": "[]",
  "node_modules/tailwindcss/package.json": manifest("tailwindcss"),
  "node_modules/tailwindcss/LICENSE": "Tailwind licence\n",
  "node_modules/vite/package.json": manifest("vite"),
  "node_modules/vite/LICENSE.md": "Vite licence\n",
  "node_modules/rendered/package.json": manifest("rendered"),
  "node_modules/rendered/LICENSE": "Rendered licence\n",
  "node_modules/shaken/package.json": manifest("shaken"),
  "node_modules/shaken/LICENSE": "Shaken licence\n",
  "node_modules/sheet/package.json": manifest("sheet"),
  "node_modules/sheet/LICENSE": "Sheet licence\n",
  "node_modules/font/package.json": manifest("font"),
  "node_modules/font/LICENSE": "Font licence\n",
  // A package the app names, the plugin package it depends on and the package
  // that plugin's written code comes from. As pnpm lays them out, each one
  // sees only its own dependencies, and the app sees `named` alone.
  "node_modules/named/package.json": JSON.stringify({
    name: "named",
    version: "1.0.0",
    license: "MIT",
    dependencies: { absent: "1.0.0", between: "1.0.0" },
  }),
  "node_modules/named/node_modules/between/package.json": JSON.stringify({
    name: "between",
    version: "1.0.0",
    license: "MIT",
    dependencies: { far: "1.0.0", named: "1.0.0", written: "1.0.0" },
  }),
  // A second copy one step further away, which the search must not prefer.
  "node_modules/named/node_modules/between/node_modules/far/package.json": JSON.stringify({
    name: "far",
    version: "1.0.0",
    license: "MIT",
    dependencies: { written: "9.0.0" },
  }),
  "node_modules/named/node_modules/between/node_modules/far/node_modules/written/package.json":
    JSON.stringify({ name: "written", version: "9.0.0", license: "MIT" }),
  "node_modules/named/node_modules/between/node_modules/written/package.json": JSON.stringify({
    name: "written",
    version: "2.0.0",
    license: "MIT",
  }),
  "node_modules/named/node_modules/between/node_modules/written/LICENSE":
    "Written licence, with its own conditions\r\n",
})) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

type Emitted = { type: string; fileName?: string; source?: unknown };

/** What the plugin emits for `bundle` in the build of `environment`. */
function emittedFor(
  environment: string,
  bundle: Record<string, unknown>,
  written?: WrittenOutsideModules[],
): Emitted[] {
  const plugin: Plugin = thirdPartyNotices(written);
  const { configResolved, generateBundle } = plugin;
  if (typeof configResolved !== "function" || typeof generateBundle !== "function") {
    throw new Error("the plugin no longer has its two hooks as functions");
  }
  Reflect.apply(configResolved, undefined, [{ root } as ResolvedConfig]);
  const emitted: Emitted[] = [];
  const context = {
    environment: { name: environment },
    emitFile: (file: Emitted) => emitted.push(file),
  };
  Reflect.apply(generateBundle, context, [{}, bundle, false]);
  return emitted;
}

const chunk = (modules: Record<string, number>) => ({
  type: "chunk",
  modules: Object.fromEntries(
    Object.entries(modules).map(([id, renderedLength]) => [id, { renderedLength }]),
  ),
});

const BUNDLE = {
  "assets/entry.js": chunk({
    [join(root, "app/root.tsx")]: 10,
    [join(root, "node_modules/rendered/index.js")]: 10,
    // Tree-shaken down to nothing: the build carries none of its code.
    [join(root, "node_modules/shaken/index.js")]: 0,
    // A stylesheet a script imports renders nothing into the script's chunk.
    [join(root, "node_modules/sheet/style.css")]: 0,
    // Vite's own helper, under an id that names no file.
    "\0commonjsHelpers.js": 10,
  }),
  "assets/font.woff2": {
    type: "asset",
    originalFileNames: ["node_modules/font/a.woff2"],
  },
  "assets/app.css": { type: "asset", originalFileNames: ["app/app.css"] },
};

describe("the third-party notices plugin", () => {
  it("runs in a build alone", () => {
    expect(thirdPartyNotices().apply).toBe("build");
  });

  it("emits nothing for the server build", () => {
    expect(emittedFor("ssr", BUNDLE)).toEqual([]);
  });

  it("emits one file for the client build: the rendered modules' packages, an imported stylesheet's, the assets', the build tool's for its helper and what the app's stylesheet imports", () => {
    const emitted = emittedFor("client", BUNDLE);
    expect(emitted).toHaveLength(1);
    expect(Object.keys(emitted[0] ?? {}).sort()).toEqual(["fileName", "source", "type"]);
    expect(emitted[0]?.type).toBe("asset");
    expect(emitted[0]?.fileName).toBe("third-party-notices.txt");
    const text = String(emitted[0]?.source);
    expect(text.match(/^.+ 1\.0\.0$/gm)).toEqual([
      "font 1.0.0",
      "rendered 1.0.0",
      "sheet 1.0.0",
      "tailwindcss 1.0.0",
      "vite 1.0.0",
    ]);
    for (const licence of ["Font", "Rendered", "Sheet", "Tailwind", "Vite"]) {
      expect(text).toContain(`${licence} licence\n`);
    }
  });

  it("stops the build on rendered code from a module that is no file and not the build tool's", () => {
    expect(() => emittedFor("client", { "a.js": chunk({ "\0virtual:someone/else": 1 }) })).toThrow(
      'the client build holds code from the module "\\u0000virtual:someone/else"',
    );
    // The same module with no rendered code is not in the build.
    expect(emittedFor("client", { "a.js": chunk({ "\0virtual:someone/else": 0 }) })).toHaveLength(
      1,
    );
  });
});

describe("a package whose code a build plugin writes outside any module", () => {
  const WRITTEN = { name: "written", from: "named" };

  it("adds its section, with the package's licence file byte for byte, to what the bundle alone gives", () => {
    const alone = String(emittedFor("client", BUNDLE)[0]?.source);
    const text = String(emittedFor("client", BUNDLE, [WRITTEN])[0]?.source);
    expect(text.match(/^.+ \d\.0\.0$/gm)).toEqual([
      "font 1.0.0",
      "rendered 1.0.0",
      "sheet 1.0.0",
      "tailwindcss 1.0.0",
      "vite 1.0.0",
      "written 2.0.0",
    ]);
    const section = [
      "=".repeat(78),
      "written 2.0.0",
      "Declared licence: MIT",
      "=".repeat(78),
      "",
      "---- LICENSE ----",
      "",
      "Written licence, with its own conditions\r\n",
    ].join("\n");
    // `written` sorts last, so the text is the bundle's own with one section after it.
    expect(text).toBe(`${alone}\n${section}`);
  });

  it("adds nothing when no package is named: the text is the bundle's own", () => {
    expect(emittedFor("client", BUNDLE, [])).toEqual(emittedFor("client", BUNDLE));
  });

  it("is the nearest copy among the dependencies of the package the app names, not one from the app", () => {
    expect(writtenPackageManifest(WRITTEN, root)).toBe(
      join(root, "node_modules/named/node_modules/between/node_modules/written/package.json"),
    );
    // The app itself has no link to it.
    expect(existsSync(join(root, "node_modules/written"))).toBe(false);
  });

  it("stops the build and names the package when no dependency installs it", () => {
    expect(() => emittedFor("client", BUNDLE, [{ name: "absent", from: "named" }])).toThrow(
      "a build plugin of named writes code of the package absent into the client build, " +
        "and no dependency of named installs absent",
    );
    expect(() => emittedFor("client", BUNDLE, [{ name: "written", from: "gone" }])).toThrow(
      "takes in the package gone, which is not installed",
    );
  });
});

describe("the file a rendered module's code came from", () => {
  it("is the id without the mark and the query a plugin put around a path", () => {
    const file = join(root, "node_modules/rendered/index.js");
    expect(moduleFile(file, root)).toBe(file);
    expect(moduleFile(`\0${file}?commonjs-module`, root)).toBe(file);
  });

  it("is the build tool's manifest for the ids the build tool writes its own code under", () => {
    const vite = join(root, "node_modules/vite/package.json");
    expect(moduleFile("\0commonjsHelpers.js", root)).toBe(vite);
    expect(moduleFile("\0vite/preload-helper.js", root)).toBe(vite);
    expect(() => moduleFile("\0commonjsHelpers.jsx", root)).toThrow("which is no file");
  });
});
