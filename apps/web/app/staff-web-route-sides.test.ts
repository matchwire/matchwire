import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { index, layout, route } from "@react-router/dev/routes";
import { describe, expect, it } from "vitest";
import { coreRoutes } from "./routes";
import {
  reaches,
  readImportGraph,
  readRouteTable,
  readValueImports,
  resolveWebImport,
} from "./testing/route-entrances";
import { STAFF_SIDE_ANCHOR, STAFF_WEB_ROUTE_SIDES } from "./testing/staff-web-route-sides";

/**
 * The population of the web's staff-side confidentiality census (ADR-0149),
 * database-free: every entry `routes.ts` registers is placed on one side in
 * `STAFF_WEB_ROUTE_SIDES`, and the side is what the imports say — a route is
 * staff-side when its module, or a layout above it, reaches the staff
 * realm's authentication through value imports.
 *
 * What this file does not see: what a staff-side route does with the session
 * it can reach, and the routes an EE module joins to the table.
 */

const appRoot = dirname(fileURLToPath(import.meta.url));
const webRoot = dirname(appRoot);
const anchor = join(appRoot, STAFF_SIDE_ANCHOR);

const items = readRouteTable(coreRoutes);
const fileOf = new Map(items.map((item) => [item.id, join(appRoot, item.file)]));
const graph = readImportGraph([...fileOf.values()], webRoot);
const sideByImports = (id: string, ancestors: string[]) =>
  [id, ...ancestors].some((entry) => reaches(graph, fileOf.get(entry) ?? "", anchor))
    ? "staff"
    : "not_staff";

describe("the route table and its sides", () => {
  it("the walk reads the table (a sweep over nothing proves nothing)", () => {
    expect(items.length).toBeGreaterThan(100);
    const ids = items.map((item) => item.id);
    for (const id of [
      "layouts/staff-shell",
      "routes/job-room",
      "routes/org-decisions",
      "routes/decisions",
      "routes/not-found",
    ]) {
      expect(ids).toContain(id);
    }
    expect(graph.edges.size).toBeGreaterThan(300);
    expect(graph.edges.has(anchor)).toBe(true);
  });

  it("every registered entry is placed on a side, and nothing else is", () => {
    expect(Object.keys(STAFF_WEB_ROUTE_SIDES).sort()).toEqual(items.map((item) => item.id).sort());
  });

  it("every load the route modules reach leads to a file the reader can see", () => {
    expect(graph.unresolved).toEqual([]);
    expect(graph.unreadable).toEqual([]);
  });

  it("a route is staff-side exactly when its module, or a layout above it, reaches the staff realm's authentication", () => {
    const misplaced = items
      .filter((item) => STAFF_WEB_ROUTE_SIDES[item.id] !== sideByImports(item.id, item.ancestors))
      .map((item) => `${item.id}: ${sideByImports(item.id, item.ancestors)}`);
    expect(misplaced).toEqual([]);
    // Both sides are populated: a table of one side would pass the line above over nothing.
    const sides = Object.values(STAFF_WEB_ROUTE_SIDES);
    expect(sides.filter((side) => side === "staff").length).toBeGreaterThan(50);
    expect(sides.filter((side) => side === "not_staff").length).toBeGreaterThan(30);
  });

  it("a route under the staff layout is staff-side through the layout alone", () => {
    const viaLayout = items
      .filter(
        (item) =>
          item.ancestors.includes("layouts/staff-shell") &&
          !reaches(graph, fileOf.get(item.id) ?? "", anchor),
      )
      .map((item) => item.id);
    expect(viaLayout.length).toBeGreaterThan(0);
    for (const id of viaLayout) expect(STAFF_WEB_ROUTE_SIDES[id], id).toBe("staff");
  });
});

describe("the route table reader", () => {
  const table = readRouteTable([
    index("routes/home.tsx"),
    route("jobs/:jobId", "routes/job-room.tsx", [
      route("pipeline/:candidacyId", "routes/pipeline-candidacy.tsx"),
    ]),
    layout("layouts/staff-shell.tsx", [
      route("org", "routes/org-home.tsx"),
      route("org/twin", "routes/org-home.tsx", { id: "routes/org-home-twin" }),
    ]),
  ]);
  const named = (id: string) => table.find((item) => item.id === id);

  it("reads an index, a nested route, a pathless layout and a module registered under a second id", () => {
    expect(table.map((item) => item.id)).toEqual([
      "routes/home",
      "routes/job-room",
      "routes/pipeline-candidacy",
      "layouts/staff-shell",
      "routes/org-home",
      "routes/org-home-twin",
    ]);
    expect(named("routes/home")?.path).toBe("");
    expect(named("routes/pipeline-candidacy")).toMatchObject({
      path: "jobs/:jobId/pipeline/:candidacyId",
      params: ["jobId", "candidacyId"],
      ancestors: ["routes/job-room"],
    });
    expect(named("layouts/staff-shell")).not.toHaveProperty("path");
    expect(named("routes/org-home")).toMatchObject({
      path: "org",
      ancestors: ["layouts/staff-shell"],
    });
    expect(named("routes/org-home-twin")?.file).toBe("routes/org-home.tsx");
  });

  it("refuses an entry with no module and an id registered twice", () => {
    expect(() => readRouteTable([{ file: "", path: "x" }])).toThrow(/names no module/);
    expect(() =>
      readRouteTable([route("a", "routes/home.tsx"), route("b", "routes/home.tsx")]),
    ).toThrow(/share the id routes\/home/);
  });
});

describe("the import reader", () => {
  const specifiers = (content: string) => readValueImports("probe.ts", content).specifiers;
  const unreadable = (content: string) => readValueImports("probe.ts", content).unreadable;

  it("sees a module loaded under an alias, a namespace, a default, a re-export, a side effect, `import()` and `require()`", () => {
    expect(specifiers(`import { a as b } from "./x";`)).toEqual(["./x"]);
    expect(specifiers(`import * as x from "./x";`)).toEqual(["./x"]);
    expect(specifiers(`import x from "./x";`)).toEqual(["./x"]);
    expect(specifiers(`export { a } from "./x";`)).toEqual(["./x"]);
    expect(specifiers(`export * from "./x";`)).toEqual(["./x"]);
    expect(specifiers(`export * as x from "./x";`)).toEqual(["./x"]);
    expect(specifiers(`import "./x";`)).toEqual(["./x"]);
    expect(specifiers(`const x = await import("./x");`)).toEqual(["./x"]);
    expect(specifiers(`const x = require("./x");`)).toEqual(["./x"]);
    expect(specifiers(`import x = require("./x");`)).toEqual(["./x"]);
    // Counted, though every binding is a type: whether it loads is the compiler option's word.
    expect(specifiers(`import { type A } from "./x";`)).toEqual(["./x"]);
  });

  it("loads nothing for a type-only import, a type-only re-export and a comment", () => {
    expect(specifiers(`import type { A } from "./x";`)).toEqual([]);
    expect(specifiers(`export type { A } from "./x";`)).toEqual([]);
    expect(specifiers(`// import { a } from "./x";`)).toEqual([]);
    expect(specifiers(`const text = 'import { a } from "./x"';`)).toEqual([]);
  });

  it("reports a load whose target is not a string, and a glob", () => {
    expect(unreadable(`const x = await import(name);`)).toEqual(["import(name)"]);
    expect(unreadable(`const x = require(base + "/x");`)).toEqual([`require(base + "/x")`]);
    expect(unreadable(`const all = import.meta.glob("./routes/*.tsx", { eager: true });`)).toEqual([
      `import.meta.glob("./routes/*.tsx", { eager: true })`,
    ]);
    expect(unreadable(`const x = await import("./x");`)).toEqual([]);
  });

  it("resolves a relative path and the app alias to a source, and tells an asset, a package and a dead end apart", () => {
    const from = join(appRoot, "routes/job-room.tsx");
    expect(resolveWebImport(from, "../auth/staff.server", webRoot)).toEqual({
      kind: "source",
      file: anchor,
    });
    expect(resolveWebImport(from, "@/auth/staff.server", webRoot)).toEqual({
      kind: "source",
      file: anchor,
    });
    expect(resolveWebImport(from, "../routes", webRoot)).toEqual({
      kind: "source",
      file: join(appRoot, "routes.ts"),
    });
    expect(resolveWebImport(from, "../app.css?url", webRoot)).toEqual({ kind: "asset" });
    expect(resolveWebImport(from, "@matchwire/db", webRoot)).toEqual({ kind: "outside" });
    expect(resolveWebImport(from, "../../../../packages/db/src/index", webRoot)).toEqual({
      kind: "outside",
    });
    expect(resolveWebImport(from, "./no-such-module", webRoot)).toEqual({ kind: "unresolved" });
  });

  it("follows edges through more than one module, and a cycle ends", () => {
    const graphOf = (edges: Record<string, string[]>) => ({
      edges: new Map(Object.entries(edges)),
      unresolved: [],
      unreadable: [],
    });
    const chain = graphOf({ a: ["b"], b: ["c"], c: [], d: [] });
    expect(reaches(chain, "a", "c")).toBe(true);
    expect(reaches(chain, "d", "c")).toBe(false);
    expect(reaches(graphOf({ a: ["b"], b: ["a"] }), "a", "c")).toBe(false);
  });
});
