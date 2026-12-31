import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { MCP_SERVER_VERSION, RELEASE_VERSION_FILE } from "./version";

/**
 * `@matchwire/mcp` is published as a tarball and imported from
 * `node_modules/@matchwire/mcp/dist/`. Nothing in its load-time module graph
 * may read a file outside the package: `version.ts` once resolved the ROOT
 * package.json three levels up, which is the repository in the workspace and
 * `node_modules/package.json` (ENOENT) in a registry install. The
 * version is read from `release-version.json` at the package root instead —
 * a file release-please writes in the release commit and the package ships —
 * and this file pins three things: the file's value is the release-please
 * root version, no source module spells a relative path that leaves the
 * package, and the built bundle — placed exactly where a registry install
 * puts it, with exactly the files the manifest ships — imports and names
 * that version. The last one is the spelling-independent net; the sweep over
 * literals is the early, cheap one and its reach is stated where it is
 * defined.
 *
 * This is a release test (`pnpm test:release`): its result depends on the
 * two files a release commit writes, so it runs in the one task that hashes
 * them (ADR-0062), on every PR beside the unit lane.
 */

const SRC = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(SRC, "..");
const ROOT_MANIFEST = resolve(PACKAGE_ROOT, "../../package.json");
const RELEASE_PLEASE_CONFIG = resolve(PACKAGE_ROOT, "../../release-please-config.json");
const RELEASE_VERSION_PATH = join(PACKAGE_ROOT, RELEASE_VERSION_FILE);

const rootVersion = (JSON.parse(readFileSync(ROOT_MANIFEST, "utf8")) as { version: string })
  .version;

/** Every `.ts` under `src/` that is not a test — the modules a bundle can close over. */
function walkSourceModules(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSourceModules(path));
    else if (entry.name.endsWith(".ts") && !/\.test(-d)?\.ts$/.test(entry.name)) out.push(path);
  }
  return out.sort();
}

/**
 * The string literals in `source` (a module at `file`) that reach OUTSIDE the
 * package root. Reach: every `"…"`, `'…'` and `` `…` `` literal that contains
 * a parent segment — `../`, its escaped spelling `..\/`, or a bare `..` — is a
 * candidate. A candidate is resolved against the module's directory (so a
 * sibling import such as `"../tool"` from `testing/` stays inside, and a
 * leading `./` is normalised away); a bare `..` or a template that
 * interpolates (`${…}`) cannot be resolved and counts as an escape outright —
 * no module of this package has a legitimate one. Outside the reach: a path
 * assembled from variables or from segments that never spell `..` in one
 * literal, and a percent-encoded `%2e%2e`. Those reach the layout import
 * below, not this sweep.
 */
export function literalsEscapingPackage(file: string, source: string): string[] {
  const escapes: string[] = [];
  for (const match of source.matchAll(
    /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g,
  )) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    // `\/` and `\\` in source both spell a separator to a file: URL.
    const literal = raw.replaceAll("\\/", "/").replaceAll("\\\\", "/");
    const bare = literal === "..";
    const hasParent = literal.includes("../") || literal.endsWith("/..");
    if (!bare && !hasParent) continue;
    if (bare || literal.includes("${")) {
      escapes.push(raw);
      continue;
    }
    const target = resolve(dirname(file), literal);
    if (target !== PACKAGE_ROOT && !target.startsWith(PACKAGE_ROOT + sep)) escapes.push(raw);
  }
  return escapes;
}

describe("no source module spells a relative path out of the package", () => {
  const modules = walkSourceModules(SRC);
  const names = modules.map((m) => relative(SRC, m));

  it("the walk covers the modules the bundle closes over, and no test file", () => {
    // Identity of the scope: the walk is the sweep's reach. The two modules
    // that name the version, the barrel, and a `testing/` helper (one level
    // down, where a `../` import is legitimate) must all be in it.
    expect(names).toContain("version.ts");
    expect(names).toContain("server.ts");
    expect(names).toContain("index.ts");
    expect(names.some((n) => n.startsWith(`testing${sep}`))).toBe(true);
    expect(names.filter((n) => /\.test(-d)?\.ts$/.test(n))).toEqual([]);
    expect(names.length).toBeGreaterThan(50);
  });

  it("no string literal resolves above packages/mcp", () => {
    const offenders = modules
      .map((m) => [relative(SRC, m), literalsEscapingPackage(m, readFileSync(m, "utf8"))] as const)
      .filter(([, escapes]) => escapes.length > 0);
    expect(offenders).toEqual([]);
  });
});

describe("the release version", () => {
  it("release-version.json names the release-please root version and nothing else", () => {
    // The whole file, by shape: release-please rewrites `$.version` and keeps
    // the rest, so a second key would be a second thing nobody updates.
    expect(JSON.parse(readFileSync(RELEASE_VERSION_PATH, "utf8"))).toEqual({
      version: rootVersion,
    });
  });

  it("is the release-please root version", () => {
    expect(MCP_SERVER_VERSION).toBe(rootVersion);
  });

  it("is written by release-please in the release commit: the file is one of its extra-files, by its JSON path", () => {
    const config = JSON.parse(readFileSync(RELEASE_PLEASE_CONFIG, "utf8")) as {
      "extra-files": unknown[];
      packages: { [path: string]: unknown };
    };
    // The one release is the root's and carries no list of its own, so the
    // top-level list is the one release-please reads, from the repository root.
    expect(config.packages).toEqual({ ".": {} });
    expect(config["extra-files"]).toContainEqual({
      type: "json",
      path: `packages/mcp/${RELEASE_VERSION_FILE}`,
      jsonpath: "$.version",
    });
  });

  it("is substituted by no build or lane config", () => {
    // The build and the lanes embed nothing — a `define` here would put a
    // version back into dist, where a replayed build could name an old one.
    for (const config of [
      "tsup.config.ts",
      "vitest.config.ts",
      "vitest.integration.config.ts",
      "vitest.release.config.ts",
    ]) {
      expect(readFileSync(join(PACKAGE_ROOT, config), "utf8"), config).not.toMatch(/\bdefine\s*:/);
    }
  });

  it("ships with the package: the manifest's files name it beside dist", () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
      files: string[];
    };
    expect(manifest.files).toContain(RELEASE_VERSION_FILE);
    expect(manifest.files).toContain("dist");
  });
});

describe("the built bundle", () => {
  // The `test:release` task names this package's own build in `dependsOn`
  // (turbo.json), so under `turbo run test:release` dist/ is present and
  // these run — on every PR and in a tree that had no dist. Only a lane
  // started without turbo (`pnpm --filter @matchwire/mcp test:release`) in a
  // tree that never built finds it absent; there the ones that read it skip
  // and say why.
  const dist = join(PACKAGE_ROOT, "dist");
  const present = existsSync(join(dist, "index.js"));
  const layouts: string[] = [];
  afterAll(() => {
    for (const layout of layouts) rmSync(layout, { recursive: true, force: true });
  });

  /**
   * Install outside the checkout so three levels above `dist/` is
   * `node_modules/`. Copy only what the manifest ships so an omission
   * has the same effect as in the tarball. Link workspace dependencies
   * and let `shipped` change the file list for fault cases.
   */
  function registryLayout(
    files: { [path: string]: string } | "dist",
    shipped: (manifestFiles: string[]) => string[] = (all) => all,
  ): string {
    const layout = mkdtempSync(join(tmpdir(), "mcp-release-layout-"));
    layouts.push(layout);
    const pkg = join(layout, "node_modules", "@matchwire", "mcp");
    mkdirSync(pkg, { recursive: true });
    if (files === "dist") {
      const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
        files: string[];
      };
      for (const entry of shipped(manifest.files)) {
        cpSync(join(PACKAGE_ROOT, entry), join(pkg, entry), { recursive: true });
      }
      cpSync(join(PACKAGE_ROOT, "package.json"), join(pkg, "package.json"));
    } else {
      for (const [path, body] of Object.entries(files)) {
        mkdirSync(dirname(join(pkg, path)), { recursive: true });
        writeFileSync(join(pkg, path), body);
      }
    }
    symlinkSync(join(PACKAGE_ROOT, "node_modules"), join(pkg, "node_modules"), "dir");
    writeFileSync(
      join(layout, "import-check.mjs"),
      [
        `const expected = process.argv[2];`,
        `const mcp = await import("@matchwire/mcp");`,
        `if (typeof mcp.createMcpServer !== "function") throw new Error(\`createMcpServer is \${typeof mcp.createMcpServer}\`);`,
        `if (mcp.MCP_SERVER_VERSION !== expected) throw new Error(\`MCP_SERVER_VERSION is \${mcp.MCP_SERVER_VERSION}, expected \${expected}\`);`,
        `console.log(\`import ok: @matchwire/mcp@\${mcp.MCP_SERVER_VERSION}\`);`,
        "",
      ].join("\n"),
    );
    return layout;
  }

  function importFrom(layout: string) {
    return spawnSync(process.execPath, ["import-check.mjs", rootVersion], {
      cwd: layout,
      encoding: "utf8",
      timeout: 60_000,
    });
  }

  it.skipIf(!present)(
    "carries no version and no relative read that leaves the package: only the one-level read of release-version.json (skipped when packages/mcp/dist is absent: a lane started without turbo does not build it)",
    () => {
      const scripts = readdirSync(dist).filter((name) => name.endsWith(".js"));
      expect(scripts).toContain("index.js");
      const bundle = scripts.map((name) => readFileSync(join(dist, name), "utf8")).join("\n");
      // Nothing of the release is in the build, so a build replayed from a
      // cache names whatever release the file beside it names.
      expect(bundle).not.toContain(rootVersion);
      expect(bundle).toContain(`"../${RELEASE_VERSION_FILE}"`);
      expect(bundle).not.toContain("../../");
    },
  );

  it.skipIf(!present)(
    "imports from the registry layout, createMcpServer is a function and the handshake version is the root version (skipped when packages/mcp/dist is absent)",
    { timeout: 60_000 },
    () => {
      const result = importFrom(registryLayout("dist"));
      expect(result.stderr, result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`import ok: @matchwire/mcp@${rootVersion}`);
    },
  );

  it.skipIf(!present)(
    "a layout that ships no release-version.json fails at import, naming the file — never undefined, never 0.0.0 (skipped when packages/mcp/dist is absent)",
    { timeout: 60_000 },
    () => {
      // What a `files` list without the file would publish.
      const result = importFrom(
        registryLayout("dist", (all) => all.filter((entry) => entry !== RELEASE_VERSION_FILE)),
      );
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain("import ok");
      expect(result.stderr).toContain(`@matchwire/mcp: cannot read ${RELEASE_VERSION_FILE}`);
    },
  );

  it.skipIf(!present).each([
    ["an empty version", JSON.stringify({ version: "" })],
    ["no version key", JSON.stringify({})],
    ["a version that is not a string", JSON.stringify({ version: 30 })],
    ["a JSON null", "null"],
  ])(
    "a layout whose release-version.json carries %s fails at import, naming the file (skipped when packages/mcp/dist is absent)",
    { timeout: 60_000 },
    (_label, body) => {
      const layout = registryLayout("dist");
      writeFileSync(join(layout, "node_modules", "@matchwire", "mcp", RELEASE_VERSION_FILE), body);
      const result = importFrom(layout);
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain("import ok");
      expect(result.stderr).toContain(
        `@matchwire/mcp: ${RELEASE_VERSION_FILE} at the package root`,
      );
      expect(result.stderr).toContain("names no version");
    },
  );

  it.skipIf(!present)(
    "names the version the file beside it names: the same build under another release's file reports that release (skipped when packages/mcp/dist is absent)",
    { timeout: 60_000 },
    () => {
      // The build is not the source of the version — the reason a replayed
      // build cannot ship an old one.
      const layout = registryLayout("dist");
      writeFileSync(
        join(layout, "node_modules", "@matchwire", "mcp", RELEASE_VERSION_FILE),
        JSON.stringify({ version: "0.0.1-probe" }),
      );
      const result = spawnSync(process.execPath, ["import-check.mjs", "0.0.1-probe"], {
        cwd: layout,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(result.stderr, result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("import ok: @matchwire/mcp@0.0.1-probe");
    },
  );
});
