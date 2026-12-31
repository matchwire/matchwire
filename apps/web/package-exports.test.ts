import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The entrances this app declares for the EE web module: every
 * entry of `package.json#exports` names a source of the app and the
 * declaration `build:types` writes for it, `tsconfig.types.json` emits exactly
 * those entries, the graph under them reaches no route module — whose
 * declarations would carry React Router's typegen output — and `files` packs
 * the sources and the declarations without the tests.
 */

const webRoot = dirname(fileURLToPath(import.meta.url));

type Entry = string | { types: string; default: string };
const manifest = JSON.parse(readFileSync(join(webRoot, "package.json"), "utf8")) as {
  exports: Record<string, Entry>;
  files: string[];
};
const typesConfig = JSON.parse(readFileSync(join(webRoot, "tsconfig.types.json"), "utf8")) as {
  extends: string;
  include: string[];
  files: string[];
  compilerOptions: Record<string, unknown>;
};

/** The entries that name one module: every key but the pattern and the manifest itself. */
const moduleEntries = Object.entries(manifest.exports).filter(
  ([key]) => !key.includes("*") && key !== "./package.json",
) as [string, { types: string; default: string }][];

/** A source the app hands out: under app/, or an edition-web-*.ts ledger beside it. */
const ENTRANCE_SOURCE = /^\.\/(?:app\/.+\.tsx?|edition-web-[^/]+\.ts)$/;

describe("package.json#exports names the entrances and their declarations", () => {
  it("has the module entries, the catalog pattern and the manifest", () => {
    // Not vacuous: the entrances the module imports today, and nothing but the
    // two non-module keys beside them.
    expect(moduleEntries.length).toBeGreaterThanOrEqual(50);
    expect(Object.keys(manifest.exports)).toHaveLength(moduleEntries.length + 2);
    expect(manifest.exports["./locales/*"]).toBe("./app/locales/*");
    expect(manifest.exports["./package.json"]).toBe("./package.json");
    expect(existsSync(join(webRoot, "app/locales"))).toBe(true);
  });

  it("each module entry's default is a source of the app, and its types the dist-types mirror of that source", () => {
    for (const [key, target] of moduleEntries) {
      expect(target, key).toStrictEqual({ types: expect.any(String), default: expect.any(String) });
      expect(target.default, key).toMatch(ENTRANCE_SOURCE);
      expect(target.default, key).not.toMatch(/\.test\./);
      expect(target.default, key).not.toMatch(/^\.\/app\/(?:routes\/|layouts\/|root\.)/);
      expect(existsSync(join(webRoot, target.default)), key).toBe(true);
      const stem = target.default.slice(2).replace(/\.tsx?$/, "");
      expect(target.types, key).toBe(`./dist-types/${stem}.d.ts`);
      // The key is the source's path with `app/` and the extension dropped.
      expect(key).toBe(`./${stem.replace(/^app\//, "")}`);
    }
  });
});

describe("tsconfig.types.json emits the declarations of exactly the entrances", () => {
  it("files are the module entries' defaults, and the emit options are pinned", () => {
    expect([...typesConfig.files].sort()).toEqual(
      moduleEntries.map(([, target]) => target.default).sort(),
    );
    expect(typesConfig.extends).toBe("./tsconfig.json");
    // The ambient declarations alone: React Router's typegen output under
    // .react-router/types imports every route module, and an include of it
    // would emit the whole route table.
    expect(typesConfig.include).toStrictEqual(["app/**/*.d.ts"]);
    expect(typesConfig.compilerOptions).toStrictEqual({
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      declarationMap: false,
      sourceMap: false,
      allowImportingTsExtensions: false,
      outDir: "dist-types",
      rootDir: ".",
    });
  });
});

describe("the graph under the entrances reaches no route module", () => {
  /**
   * What a file reaches statically: the specifiers of its import and export
   * declarations, `import()` and `import("x").T`, and the files its
   * `/// <reference path>` directives name, already resolved.
   */
  function reachesOf(file: string): { specifiers: string[]; referenced: string[] } {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.ESNext,
      true,
      file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        found.push(node.moduleSpecifier.text);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        found.push(node.arguments[0].text);
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        found.push(node.argument.literal.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    const referenced = source.referencedFiles.map(({ fileName }) =>
      resolve(dirname(file), fileName),
    );
    return { specifiers: found, referenced };
  }

  it("resolves every static import from the emit's root files and meets no routes/, layouts/, root or typegen file", () => {
    // The root set tsc starts the emit from — the entries in `files` and the
    // ambient declarations `include` matches — read from the same tsconfig, so
    // a declaration file that imports a route module is walked too.
    const configFile = join(webRoot, "tsconfig.types.json");
    const { config } = ts.readConfigFile(configFile, ts.sys.readFile);
    const { options, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, webRoot);
    const roots = fileNames.map((file) => relative(webRoot, file)).sort();
    expect(roots.filter((file) => file.endsWith(".d.ts"))).toContain(
      "app/react-css-custom-properties.d.ts",
    );
    expect(roots.filter((file) => !file.endsWith(".d.ts"))).toEqual(
      typesConfig.files.map((file) => file.slice(2)).sort(),
    );
    const reached = new Set<string>();
    const queue = [...fileNames];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (reached.has(file)) continue;
      reached.add(file);
      if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
      const { specifiers, referenced } = reachesOf(file);
      queue.push(...referenced.filter((path) => path.startsWith(`${webRoot}/`)));
      for (const specifier of specifiers) {
        const { resolvedModule } = ts.resolveModuleName(specifier, file, options, ts.sys);
        if (resolvedModule === undefined || resolvedModule.isExternalLibraryImport) continue;
        const resolved = resolvedModule.resolvedFileName;
        if (resolved.includes("/node_modules/") || !resolved.startsWith(`${webRoot}/`)) continue;
        queue.push(resolved);
      }
    }
    const files = [...reached].map((file) => relative(webRoot, file)).sort();
    // Not vacuous: the walk crosses the app — the shell data the organization
    // frame now types its loader data with, and the rail it renders.
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain("app/shell.server.ts");
    expect(files).toContain("app/components/org-labels.tsx");
    expect(files).toContain("app/components/ui/button.tsx");
    expect(files.filter((file) => file.startsWith("app/routes/"))).toEqual([]);
    expect(files.filter((file) => file.startsWith("app/layouts/"))).toEqual([]);
    expect(files.filter((file) => file.startsWith(".react-router/"))).toEqual([]);
    expect(files.filter((file) => /^app\/root\.tsx?$/.test(file))).toEqual([]);
  });
});

describe("package.json#files packs the sources and the declarations, never the tests", () => {
  const packDir = mkdtempSync(join(tmpdir(), "mw-web-pack-"));
  afterAll(() => rmSync(packDir, { recursive: true, force: true }));

  it("files is pinned by identity", () => {
    expect(manifest.files).toStrictEqual([
      "app",
      "dist-types",
      "edition-web-*.ts",
      "!**/*.test.*",
      "!**/*.integration.test.*",
      "!app/testing",
    ]);
  });

  it("the tarball pnpm pack writes carries the entrances and no test, build or typegen file", () => {
    // dist-types/ exists only after a build, so its presence in the tarball is
    // the publish workflow's to see; the pin above holds the word.
    execFileSync("pnpm", ["pack", "--pack-destination", packDir], { cwd: webRoot, stdio: "pipe" });
    const tarballs = readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
    expect(tarballs).toHaveLength(1);
    const listing = execFileSync("tar", ["-tzf", join(packDir, tarballs[0] as string)], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line !== "");
    expect(listing).toContain("package/package.json");
    expect(listing).toContain("package/app/components/ui/button.tsx");
    expect(listing).toContain("package/app/components/ui/cn.ts");
    expect(listing).toContain("package/edition-web-routes.ts");
    expect(listing).toContain("package/app/locales/ja/intent.json");
    // Not vacuous: the app has tests beside its sources, and the walk saw the components directory.
    expect(existsSync(join(webRoot, "app/components/ui/button.test.tsx"))).toBe(true);
    expect(listing.filter((line) => line.includes(".test."))).toEqual([]);
    expect(listing.filter((line) => line.startsWith("package/app/testing/"))).toEqual([]);
    expect(listing.filter((line) => line.startsWith("package/build/"))).toEqual([]);
    expect(listing.filter((line) => line.startsWith("package/.react-router/"))).toEqual([]);
    expect(listing.filter((line) => line.startsWith("package/app/routes/"))).not.toEqual([]);
  });
});
