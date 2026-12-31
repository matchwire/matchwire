import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  collectRouteGraph,
  extractRuntimeSpecifiers,
  findMisdeclaredIncludeEntries,
  findStaleExcludeEntries,
  findUnclassifiedSpecifiers,
  packageNameOf,
  type SourceFile,
} from "./optimize-deps-guard";
import { OPTIMIZE_DEPS_EXCLUDE, OPTIMIZE_DEPS_INCLUDE } from "./optimize-deps";

/**
 * Dev-optimizer classification sweep (DB-free, runs under `pnpm test` — the
 * PR gate).
 *
 * @react-router/dev's dev CSS collection walks the SSR-touched route graph
 * through the CLIENT environment's resolver, so a bare import only server
 * code reaches still hits the client optimizer's registerMissingImport. On a
 * cold dep cache (fresh checkout, CI) that mid-session re-optimization
 * broadcasts "optimized dependencies changed. reloading", which races e2e
 * form submits and SPA navigations — invisible on a developer's warm
 * node_modules/.vite cache.
 *
 * Invariant: every bare specifier reachable from the route graph whose
 * package is a non-workspace runtime dependency is classified in
 * optimize-deps.ts. On a failure here: server-only package → add its name to
 * OPTIMIZE_DEPS_EXCLUDE; client-real dep → add the specifier to
 * OPTIMIZE_DEPS_INCLUDE (and keep cold dev-server starts deterministic).
 */

const webRoot = dirname(fileURLToPath(import.meta.url));
const appDir = join(webRoot, "app");

const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", ".react-router"]);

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

function readAppSources(): SourceFile[] {
  return walk(appDir)
    .map((file) => relative(appDir, file).split(sep).join("/"))
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
    .sort()
    .map((path) => ({ path, content: readFileSync(join(appDir, path), "utf8") }));
}

const dependencies: Record<string, string> = JSON.parse(
  readFileSync(join(webRoot, "package.json"), "utf8"),
).dependencies;
const graph = collectRouteGraph(readAppSources());

describe("optimizeDeps sweep over the real route graph (the PR gate)", () => {
  it("classifies every route-graph runtime dependency in include or exclude", () => {
    expect(
      findUnclassifiedSpecifiers(graph, dependencies, OPTIMIZE_DEPS_INCLUDE, OPTIMIZE_DEPS_EXCLUDE),
    ).toEqual([]);
  });

  it("resolves every internal runtime import (resolver canary)", () => {
    expect(graph.unresolved).toEqual([]);
  });

  it("keeps every exclude entry a live, route-graph-imported dependency", () => {
    expect(findStaleExcludeEntries(graph, dependencies, OPTIMIZE_DEPS_EXCLUDE)).toEqual([]);
  });

  it("keeps every include entry on a non-workspace runtime dependency", () => {
    expect(findMisdeclaredIncludeEntries(dependencies, OPTIMIZE_DEPS_INCLUDE)).toEqual([]);
  });

  it("walks a non-trivial graph anchored on the known route-reachable modules", () => {
    // Guards against a silent walk regression that would green-wash the gate.
    expect(graph.entries.length).toBeGreaterThan(50);
    expect(graph.visited.length).toBeGreaterThan(150);
    expect(graph.visited).toContain("root.tsx");
    expect(graph.visited).toContain("auth/staff-saml.server.ts");
    expect([...graph.bareImports.keys()]).toContain("react");
    expect([...graph.bareImports.keys()]).toContain("drizzle-orm");
  });
});

// A miniature app mirroring the real shapes: a routes.ts-referenced module
// outside routes/, a loader-only bare import inside a route module, a
// transitive .server chain, and non-route entrypoints that must stay unseen.
const FIXTURE: SourceFile[] = [
  {
    path: "routes.ts",
    content:
      'import { index, route } from "@react-router/dev/routes";\n' +
      'export default [index("routes/home.tsx"), route("signin", "pages/signin.tsx")];\n',
  },
  {
    path: "root.tsx",
    content:
      'import "./app.css";\nimport { Outlet } from "react-router";\n' +
      'import { authClient } from "@/auth-client";\nexport default Outlet;\n',
  },
  {
    path: "auth-client.ts",
    content:
      'import { createAuthClient } from "better-auth/client";\nexport const authClient = 1;\n',
  },
  {
    path: "routes/home.tsx",
    content:
      'import { eq } from "drizzle-orm";\nimport clsx from "clsx";\n' +
      'import { getSession } from "../session.server";\nexport default function Home() {}\n',
  },
  {
    path: "routes/home.test.tsx",
    content: 'import { render } from "vitest-fixture-lib";\n',
  },
  {
    path: "pages/signin.tsx",
    content: 'import { startSaml } from "./saml.server";\nexport default function SignIn() {}\n',
  },
  {
    path: "pages/saml.server.ts",
    content:
      'import * as samlify from "samlify";\nimport { XMLParser } from "fast-xml-parser";\n' +
      "export const startSaml = 1;\n",
  },
  {
    path: "session.server.ts",
    content:
      'import { getAuth } from "better-auth/api";\nimport { createHash } from "node:crypto";\n' +
      'import type { Transporter } from "nodemailer";\n' +
      'import { getDb } from "@matchwire/db";\n' +
      'export { z } from "zod";\n' +
      'export const getSession = () => import("ai");\n',
  },
  {
    path: "entry.server.tsx",
    content: 'import { createReadableStreamFromReadable } from "@react-router/node";\n',
  },
  {
    path: "unreached-helper.ts",
    content: 'import leftPad from "left-pad";\nexport const pad = leftPad;\n',
  },
];

const FIXTURE_DEPENDENCIES: Record<string, string> = {
  "react-router": "^8.0.0",
  "@react-router/node": "^8.0.0",
  "better-auth": "catalog:",
  clsx: "^2.0.0",
  "drizzle-orm": "catalog:",
  "fast-xml-parser": "catalog:",
  "left-pad": "^1.3.0",
  nodemailer: "catalog:",
  samlify: "catalog:",
  zod: "catalog:",
  ai: "catalog:",
  "@matchwire/db": "workspace:*",
};

const FIXTURE_INCLUDE = ["react-router", "clsx", "zod", "better-auth/client"];
const FIXTURE_EXCLUDE = ["better-auth", "drizzle-orm", "samlify", "fast-xml-parser", "ai"];

describe("collectRouteGraph (fixture-injected)", () => {
  const fixtureGraph = collectRouteGraph(FIXTURE);

  it("derives entries from root.tsx, routes.ts literals, and routes/ — tests excluded", () => {
    expect(fixtureGraph.entries).toEqual(["pages/signin.tsx", "root.tsx", "routes/home.tsx"]);
  });

  it("reaches modules only routes.ts references, transitively into .server files", () => {
    expect(fixtureGraph.visited).toContain("pages/saml.server.ts");
    expect(fixtureGraph.bareImports.get("samlify")).toEqual(["pages/saml.server.ts"]);
  });

  it("collects dynamic imports and runtime re-exports, but not type-only imports", () => {
    expect(fixtureGraph.bareImports.get("ai")).toEqual(["session.server.ts"]);
    expect(fixtureGraph.bareImports.get("zod")).toEqual(["session.server.ts"]);
    expect(fixtureGraph.bareImports.has("nodemailer")).toBe(false);
  });

  it("never sees non-route entrypoints, unreached files, schemes, or assets", () => {
    expect(fixtureGraph.visited).not.toContain("entry.server.tsx");
    expect(fixtureGraph.bareImports.has("@react-router/node")).toBe(false);
    expect(fixtureGraph.bareImports.has("left-pad")).toBe(false);
    expect(fixtureGraph.bareImports.has("node:crypto")).toBe(false);
    expect(fixtureGraph.bareImports.has("vitest-fixture-lib")).toBe(false);
    expect(fixtureGraph.unresolved).toEqual([]);
  });

  it("reports an internal runtime import that resolves to no file", () => {
    const broken = collectRouteGraph([
      ...FIXTURE,
      { path: "routes/broken.tsx", content: 'import { gone } from "./does-not-exist";\n' },
    ]);
    expect(broken.unresolved).toEqual([
      { specifier: "./does-not-exist", importer: "routes/broken.tsx" },
    ]);
  });
});

describe("findUnclassifiedSpecifiers (fixture-injected)", () => {
  const fixtureGraph = collectRouteGraph(FIXTURE);

  it("passes when every runtime dependency is classified", () => {
    expect(
      findUnclassifiedSpecifiers(
        fixtureGraph,
        FIXTURE_DEPENDENCIES,
        FIXTURE_INCLUDE,
        FIXTURE_EXCLUDE,
      ),
    ).toEqual([]);
  });

  it("flags a server-only dependency missing from exclude, naming its importer", () => {
    const exclude = FIXTURE_EXCLUDE.filter((entry) => entry !== "samlify");
    expect(
      findUnclassifiedSpecifiers(fixtureGraph, FIXTURE_DEPENDENCIES, FIXTURE_INCLUDE, exclude),
    ).toEqual([
      { specifier: "samlify", packageName: "samlify", importers: ["pages/saml.server.ts"] },
    ]);
  });

  it("flags a loader-only bare import inside a route module", () => {
    const exclude = FIXTURE_EXCLUDE.filter((entry) => entry !== "drizzle-orm");
    expect(
      findUnclassifiedSpecifiers(fixtureGraph, FIXTURE_DEPENDENCIES, FIXTURE_INCLUDE, exclude),
    ).toEqual([
      { specifier: "drizzle-orm", packageName: "drizzle-orm", importers: ["routes/home.tsx"] },
    ]);
  });

  it("covers subpaths by package-level exclude, and exact specifiers by include", () => {
    // better-auth/api rides the root exclude entry; better-auth/client rides
    // its verbatim include entry. Dropping the root entry exposes only the
    // subpath include never listed.
    const exclude = FIXTURE_EXCLUDE.filter((entry) => entry !== "better-auth");
    expect(
      findUnclassifiedSpecifiers(fixtureGraph, FIXTURE_DEPENDENCIES, FIXTURE_INCLUDE, exclude),
    ).toEqual([
      {
        specifier: "better-auth/api",
        packageName: "better-auth",
        importers: ["session.server.ts"],
      },
    ]);
  });

  it("ignores workspace packages and packages absent from dependencies", () => {
    const dependenciesWithoutClsx = { ...FIXTURE_DEPENDENCIES };
    delete dependenciesWithoutClsx.clsx;
    const include = FIXTURE_INCLUDE.filter((entry) => entry !== "clsx");
    expect(
      findUnclassifiedSpecifiers(fixtureGraph, dependenciesWithoutClsx, include, FIXTURE_EXCLUDE),
    ).toEqual([]);
  });
});

describe("staleness and misdeclaration (fixture-injected)", () => {
  const fixtureGraph = collectRouteGraph(FIXTURE);

  it("reports exclude entries that are no longer dependencies or no longer imported", () => {
    expect(
      findStaleExcludeEntries(fixtureGraph, FIXTURE_DEPENDENCIES, [
        ...FIXTURE_EXCLUDE,
        "gone-lib",
        "nodemailer",
      ]),
    ).toEqual([
      { entry: "gone-lib", reason: "not-a-runtime-dependency" },
      { entry: "nodemailer", reason: "not-imported-in-route-graph" },
    ]);
  });

  it("reports include entries whose package is not a non-workspace dependency", () => {
    expect(
      findMisdeclaredIncludeEntries(FIXTURE_DEPENDENCIES, [
        ...FIXTURE_INCLUDE,
        "typo-lib",
        "@matchwire/db",
      ]),
    ).toEqual(["typo-lib", "@matchwire/db"]);
  });
});

describe("extractRuntimeSpecifiers", () => {
  it("reads static, default, namespace, side-effect, re-export, and dynamic forms", () => {
    const content =
      'import a from "pkg-default";\n' +
      'import * as b from "pkg-namespace";\n' +
      'import { c,\n  d } from "pkg-multiline";\n' +
      'import "pkg-side-effect";\n' +
      'export { e } from "pkg-reexport";\n' +
      'export * from "pkg-star";\n' +
      'const f = await import("pkg-dynamic");\n';
    expect(extractRuntimeSpecifiers(content).sort()).toEqual([
      "pkg-default",
      "pkg-dynamic",
      "pkg-multiline",
      "pkg-namespace",
      "pkg-reexport",
      "pkg-side-effect",
      "pkg-star",
    ]);
  });

  it("skips type-only statements but keeps inline-type mixed imports", () => {
    const content =
      'import type { A } from "pkg-type-named";\n' +
      'import type B from "pkg-type-default";\n' +
      'export type { C } from "pkg-type-reexport";\n' +
      'import { type D, e } from "pkg-inline-mixed";\n';
    expect(extractRuntimeSpecifiers(content)).toEqual(["pkg-inline-mixed"]);
  });

  it("does not read imports out of comments or mid-line strings", () => {
    const content =
      '// import legacy from "pkg-commented"\n' +
      "const snippet = 'import x from \"pkg-in-string\"';\n" +
      'import real from "pkg-real";\n';
    expect(extractRuntimeSpecifiers(content)).toEqual(["pkg-real"]);
  });
});

describe("packageNameOf", () => {
  it("maps specifiers to package names at optimizer granularity", () => {
    expect(packageNameOf("drizzle-orm/pg-core")).toBe("drizzle-orm");
    expect(packageNameOf("@better-auth/passkey/client")).toBe("@better-auth/passkey");
    expect(packageNameOf("zod?raw")).toBe("zod");
    expect(packageNameOf("./relative")).toBeNull();
    expect(packageNameOf("@/aliased")).toBeNull();
    expect(packageNameOf("node:fs")).toBeNull();
    expect(packageNameOf("virtual:react-router/server-build")).toBeNull();
  });
});
