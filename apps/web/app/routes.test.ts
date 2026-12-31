import { fileURLToPath } from "node:url";
import type { RouteConfigEntry } from "@react-router/dev/routes";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What `routes.ts` hands the build. Each case re-evaluates the module against
 * a stubbed `MW_EE_WEB_MODULE`; there is deliberately no static import, which
 * would evaluate it once against the ambient environment.
 */

const FIXTURE_MODULE = fileURLToPath(
  new URL("./testing/edition-web-routes-fixture.mjs", import.meta.url),
);
const FIXTURE_ROUTE_FILE = fileURLToPath(
  new URL("./testing/edition-web-route-fixture.tsx", import.meta.url),
);

async function evaluateRoutes(moduleSpecifier: string | undefined) {
  vi.resetModules();
  vi.stubEnv("MW_EE_WEB_MODULE", moduleSpecifier);
  const module = await import("./routes");
  return { coreRoutes: module.coreRoutes, table: await module.default };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The full path of every route under `routes`, each child joined to its parents. */
function fullPaths(routes: readonly RouteConfigEntry[], base = ""): string[] {
  return routes.flatMap(({ path, children }) => {
    const full = [base, path].filter(Boolean).join("/");
    return [...(path === undefined ? [] : [full]), ...fullPaths(children ?? [], full)];
  });
}

describe("the route table the build uses", () => {
  // Goes in the pull request that supersedes D-232.
  it("opens an invitation at one path, with no part of it in the path", async () => {
    const { coreRoutes } = await evaluateRoutes(undefined);
    expect(
      fullPaths(coreRoutes).filter((path) => /^org\/invite(\/|$)/.test(path)),
      "an invitation path that carries its token is retired (D-232)",
    ).toEqual(["org/invite"]);
  });

  it("is the core table itself when MW_EE_WEB_MODULE is unset", async () => {
    const { coreRoutes, table } = await evaluateRoutes(undefined);
    expect(table).toBe(coreRoutes);
  });

  it("is the core table itself when MW_EE_WEB_MODULE is empty", async () => {
    const { coreRoutes, table } = await evaluateRoutes("");
    expect(table).toBe(coreRoutes);
  });

  it("carries the named module's one route in front of the catch-all", async () => {
    const community = await evaluateRoutes(undefined);
    const { coreRoutes, table } = await evaluateRoutes(FIXTURE_MODULE);
    expect(table).toHaveLength(coreRoutes.length + 1);
    expect(table.at(-2)).toStrictEqual({
      id: "test-ee-route",
      path: "test-ee-route",
      file: FIXTURE_ROUTE_FILE,
    });
    expect(table.at(-1)).toBe(coreRoutes.at(-1));
    // The core table is the same whichever build evaluates it.
    expect(coreRoutes).toEqual(community.coreRoutes);
    expect(coreRoutes).not.toContainEqual(expect.objectContaining({ id: "test-ee-route" }));
  });
});
