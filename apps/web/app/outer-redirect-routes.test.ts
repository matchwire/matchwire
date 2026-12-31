import { layout, route, type RouteConfigEntry } from "@react-router/dev/routes";
import { describe, expect, it } from "vitest";
import { outerRedirectRouteOf, outerRedirectWins } from "./lib/outer-redirect";
import { coreRoutes } from "./routes";
import { readRouteTable } from "./testing/route-entrances";

/**
 * Every route with children and a loader of its own runs the outer-redirect
 * rule (`lib/outer-redirect.ts`) as its client middleware, under its own id:
 * once a page below it gets a `clientLoader`, their reads split across
 * requests and, without the rule, the slower answer decides where a move
 * lands. The walk reads the whole route table and the root, loads every
 * module that has children, and asks the module itself whether it exports a
 * loader and the rule — so a new parent, or a rule removed or bound to the
 * wrong id, is red here, and nothing is listed by hand but the expected set.
 */

interface RouteModule {
  loader?: unknown;
  clientMiddleware?: unknown;
}

const ROOT = { id: "root", file: "root.tsx" } as const;

const modules = import.meta.glob<RouteModule>([
  "./routes/*.tsx",
  "./layouts/*.tsx",
  "!./**/*.test.tsx",
]);

async function moduleAt(file: string): Promise<RouteModule> {
  if (file === ROOT.file) return await import("./root");
  const load = modules[`./${file}`];
  if (load === undefined) throw new Error(`${file} is not a route or layout module`);
  return await load();
}

interface Parent {
  id: string;
  /** Whether the module's own client middleware holds the rule made for this id. */
  ruled: boolean;
}

/** Every entry with children whose module exports a loader, the root first — and whether each runs the rule. */
async function parentsWithLoader(
  entries: readonly RouteConfigEntry[],
  load: (file: string) => Promise<RouteModule>,
): Promise<Parent[]> {
  const items = readRouteTable(entries);
  const withChildren = new Set(items.flatMap((item) => item.ancestors.slice(-1)));
  const candidates = [ROOT, ...items.filter((item) => withChildren.has(item.id))];
  const parents: Parent[] = [];
  for (const { id, file } of candidates) {
    const module = await load(file);
    if (typeof module.loader !== "function") continue;
    const middleware = Array.isArray(module.clientMiddleware) ? module.clientMiddleware : [];
    parents.push({ id, ruled: middleware.some((fn) => outerRedirectRouteOf(fn) === id) });
  }
  return parents;
}

/** The parents that do not run the rule under their own id. */
const unruled = (parents: readonly Parent[]) =>
  parents.filter((parent) => !parent.ruled).map((parent) => parent.id);

const EXPECTED = ["root", "layouts/candidate-shell", "layouts/staff-shell", "routes/messages"];

// Load the real route modules during collection so the first test does not pay for cold imports (ADR-0178).
const realParents = await parentsWithLoader(coreRoutes, moduleAt);

describe("routes with children and loaders declare outer redirect precedence using their own ids", () => {
  it("AC5: checks all four routes with children and loaders", () => {
    expect(realParents.map((parent) => parent.id)).toEqual(EXPECTED);
    expect(unruled(realParents)).toEqual([]);
  });

  it("AC5: detects a removed rule on its route", async () => {
    const without = async (file: string): Promise<RouteModule> => {
      const module = await moduleAt(file);
      return file === "layouts/staff-shell.tsx" ? { ...module, clientMiddleware: [] } : module;
    };
    expect(unruled(await parentsWithLoader(coreRoutes, without))).toEqual(["layouts/staff-shell"]);
  });

  it("AC5: rejects a rule created for another route id", async () => {
    const misbound = async (file: string): Promise<RouteModule> => {
      const module = await moduleAt(file);
      return file === "routes/messages.tsx"
        ? { ...module, clientMiddleware: [outerRedirectWins("layouts/staff-shell")] }
        : module;
    };
    expect(unruled(await parentsWithLoader(coreRoutes, misbound))).toEqual(["routes/messages"]);
  });

  it("AC5: detects a newly added parent loader route without a rule", async () => {
    const added = [
      ...coreRoutes,
      layout("layouts/planted-shell.tsx", [route("planted", "routes/planted-page.tsx")]),
    ];
    const planted = async (file: string): Promise<RouteModule> =>
      file === "layouts/planted-shell.tsx" ? { loader: async () => null } : await moduleAt(file);
    const parents = await parentsWithLoader(added, planted);
    expect(parents.map((parent) => parent.id)).not.toEqual(EXPECTED);
    expect(parents.map((parent) => parent.id)).toContain("layouts/planted-shell");
    expect(unruled(parents)).toEqual(["layouts/planted-shell"]);
  });

  it("AC5: ignores parent routes without loaders", async () => {
    const added = [
      ...coreRoutes,
      layout("layouts/planted-shell.tsx", [route("planted", "routes/planted-page.tsx")]),
    ];
    const bare = async (file: string): Promise<RouteModule> =>
      file === "layouts/planted-shell.tsx" ? {} : await moduleAt(file);
    expect((await parentsWithLoader(added, bare)).map((parent) => parent.id)).toEqual(EXPECTED);
  });
});
