import {
  type EditionRegistry,
  editionMetadataSlot,
  type HttpRouteContribution,
  httpRouteBundleSlot,
  loadEdition,
} from "@matchwire/edition";
import { loadInlineEdition, oneHttpRoute, resetEditionState } from "@matchwire/edition/testing";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { CORE_ROUTE_PATHS, createApp } from "./app";
import { EDITION_RAW_BODY_MAX_BYTES } from "./body-limits";
import { type EditionRouteHandler, editionRoutes, formatEditionRoutesLog } from "./edition-routes";

/**
 * The reader of an EE module's HTTP route bundle: what it hands the app, and
 * what it refuses. A refusal is asked of `editionRoutes()` and of
 * `createApp()` both — the second is what stops the process before `listen`.
 *
 * A bearer route's scope is held against `apiScopes()`, whose first read fixes
 * the module's additions: this file boots no module that adds a scope, so the
 * core vocabulary is the one every route here is held against, and a bearer
 * route that passes spells a core scope (`search:read`; which one is
 * immaterial to the route). A test that needs an added scope boots it before
 * the first `createApp()`, as `edition-boot-api-scopes.test.ts` does.
 */

const METADATA = { name: "@matchwire/edition-routes-test", version: "0.0.1" };

async function bootWithRoutes(bundle: readonly unknown[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(httpRouteBundleSlot, bundle as readonly HttpRouteContribution[]);
  });
}

/** What `run` threw, or `undefined` when it returned. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** The one refusal both the reader and the app give for the booted bundle. */
function refusal(): string {
  const fromReader = thrownBy(() => editionRoutes(CORE_ROUTE_PATHS));
  const fromApp = thrownBy(() => createApp());
  expect(fromReader).toBeInstanceOf(Error);
  expect(fromApp).toBeInstanceOf(Error);
  expect((fromApp as Error).message).toBe((fromReader as Error).message);
  return (fromReader as Error).message;
}

let info: MockInstance<typeof console.info>;

beforeEach(() => {
  // A mounted bundle logs one line; the last describe reads it off this spy.
  info = vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Restore the lane's community pin for any later test in this file.
  resetEditionState();
  await loadEdition({ env: {} });
});

describe("editionRoutes(CORE_ROUTE_PATHS) reads the bundle the EE module registered", () => {
  it("hands back each route's declarations and its handler, in registration order", async () => {
    const first = oneHttpRoute();
    const second = { ...oneHttpRoute(), method: "get" as const, path: "/test-ee-other" };
    await bootWithRoutes([first, second]);
    const routes = editionRoutes(CORE_ROUTE_PATHS);
    expect(routes).toEqual([
      {
        method: "post",
        path: "/test-ee-route",
        access: { kind: "public" },
        handler: first.handler,
      },
      {
        method: "get",
        path: "/test-ee-other",
        access: { kind: "public" },
        handler: second.handler,
      },
    ]);
  });

  it("the fake's handler is one of the app's route handlers", () => {
    // Type-level only: the backend's typecheck fails here when the fake and the
    // handler type drift apart.
    expectTypeOf(oneHttpRoute().handler).toExtend<EditionRouteHandler>();
  });

  it.each([
    ["community", async () => {}],
    ["a fake EE that registers no routes", async () => await bootWithRoutes([])],
  ])("%s reads as no routes", async (_label, boot) => {
    await boot();
    expect(editionRoutes(CORE_ROUTE_PATHS)).toEqual([]);
  });

  it("before the edition is decided it is the seam's own hard error", () => {
    resetEditionState();
    expect((thrownBy(() => editionRoutes(CORE_ROUTE_PATHS)) as Error).message).toMatch(
      /loadEdition\(\)/,
    );
    expect((thrownBy(() => createApp()) as Error).message).toMatch(/loadEdition\(\)/);
  });
});

describe("what is mounted is what was checked", () => {
  /** `target` behind a Proxy that counts, in `reads`, how often each of its keys is read. */
  function countingReads<T extends object>(
    target: T,
    reads: Record<string, number>,
    prefix = "",
  ): T {
    return new Proxy(target, {
      get(inner, key, receiver) {
        if (typeof key === "string") reads[prefix + key] = (reads[prefix + key] ?? 0) + 1;
        return Reflect.get(inner, key, receiver);
      },
    });
  }

  it("each declaration is read exactly once per assembly", async () => {
    // A declaration read twice could answer differently the second time, and
    // the app would mount something other than what the check saw.
    const once = {
      method: 1,
      path: 1,
      handler: 1,
      access: 1,
      "access.kind": 1,
      "access.scope": 1,
      "access.oauthStores": 1,
      rawBody: 1,
    };
    const fake = oneHttpRoute();

    const guarded: Record<string, number> = {};
    const bearer = { kind: "bearer", scope: "search:read", oauthStores: "both" } as const;
    await bootWithRoutes([
      countingReads(
        {
          ...fake,
          access: countingReads(bearer, guarded, "access."),
          rawBody: countingReads({ limit: 64 }, guarded, "rawBody."),
        },
        guarded,
      ),
    ]);
    createApp();
    expect(guarded).toEqual({ ...once, "rawBody.limit": 1 });

    const open: Record<string, number> = {};
    await bootWithRoutes([
      countingReads({ ...fake, access: countingReads(fake.access, open, "access.") }, open),
    ]);
    createApp();
    expect(open).toEqual(once);
  });
});

describe("a bundle with an entry that is not a route is refused whole", () => {
  /**
   * Boot `[a well-formed route, item]` and return the refusal: the position it
   * names is 1, and the well-formed route in front goes with the bundle.
   */
  async function refusalOf(item: unknown): Promise<string> {
    await bootWithRoutes([oneHttpRoute(), item]);
    const message = refusal();
    expect(message).toMatch(/^HTTP route slot "http-routes" /);
    expect(message).toMatch(/The bundle is refused whole/);
    return message;
  }

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "/test-ee-route"],
    ["a number", 7],
    ["a function", () => {}],
    ["an array", [oneHttpRoute()]],
  ])("an entry that is %s", async (_label, item) => {
    expect(await refusalOf(item)).toMatch(/malformed entry \(item 1\)/);
  });

  it("a hole in a sparse bundle", async () => {
    const sparse: unknown[] = [oneHttpRoute()];
    sparse[2] = { ...oneHttpRoute(), path: "/test-ee-other" };
    await bootWithRoutes(sparse);
    expect(refusal()).toMatch(/malformed entry \(item 1\)/);
  });

  it.each([
    ["missing", undefined],
    ["upper case", "POST"],
    ["all", "all"],
    ["head", "head"],
    ["options", "options"],
    ["a number", 7],
  ])("method: %s", async (_label, method) => {
    expect(await refusalOf({ ...oneHttpRoute(), path: "/test-ee-other", method })).toMatch(
      /method the app does not mount \(item 1\)/,
    );
  });

  it.each(["get", "post", "put", "patch", "delete"] as const)(
    "method: %s passes",
    async (method) => {
      await bootWithRoutes([{ ...oneHttpRoute(), method }]);
      expect(editionRoutes(CORE_ROUTE_PATHS).map((route) => route.method)).toEqual([method]);
      expect(thrownBy(() => createApp())).toBeUndefined();
    },
  );

  it.each([
    ["missing", undefined],
    ["a number", 7],
    ["empty", ""],
    ["the root", "/"],
    ["no leading slash", "test"],
    ["a trailing slash", "/test/"],
    ["upper case", "/Test"],
    ["an empty segment", "/a//b"],
    ["a parameter", "/a/:id"],
    ["a wildcard", "/a/*"],
    ["a query", "/a?b"],
    ["a space", "/a b"],
    ["a group", "/a/(b)"],
    ["a plus", "/a+"],
    ["a trailing newline", "/a\n"],
    ["a percent escape", "/a%2fb"],
  ])("path: %s", async (_label, path) => {
    expect(await refusalOf({ ...oneHttpRoute(), path })).toMatch(/malformed path \(item 1, post\)/);
  });

  it.each(["/a", "/a/b.json", "/.well-known/a_b-c", "/0"])("path: %s passes", async (path) => {
    await bootWithRoutes([{ ...oneHttpRoute(), path }]);
    expect(editionRoutes(CORE_ROUTE_PATHS).map((route) => route.path)).toEqual([path]);
    expect(thrownBy(() => createApp())).toBeUndefined();
  });

  it.each([
    ["missing", undefined],
    ["a string", "handler"],
    ["an object", { handle: () => {} }],
  ])("handler: %s", async (_label, handler) => {
    expect(await refusalOf({ ...oneHttpRoute(), path: "/test-ee-other", handler })).toMatch(
      /without a handler \(item 1, post \/test-ee-other\)/,
    );
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ['the string "public"', "public"],
    ["an empty object", {}],
    ['{ kind: "other" }', { kind: "other" }],
    ['["public"]', ["public"]],
  ])("access: %s", async (_label, access) => {
    expect(await refusalOf({ ...oneHttpRoute(), path: "/test-ee-other", access })).toMatch(
      /does not declare its access \(item 1, post \/test-ee-other\)/,
    );
  });

  it.each([
    ["scope missing", { kind: "bearer", oauthStores: "both" }, /malformed `access.scope`/],
    ["scope empty", { kind: "bearer", scope: "", oauthStores: "both" }, /malformed `access.scope`/],
    [
      "scope a number",
      { kind: "bearer", scope: 7, oauthStores: "both" },
      /malformed `access.scope`/,
    ],
    [
      "scope the wildcard",
      { kind: "bearer", scope: "*", oauthStores: "both" },
      /malformed `access.scope`/,
    ],
    [
      "scope a list",
      { kind: "bearer", scope: ["search:read"], oauthStores: "both" },
      /malformed `access.scope`/,
    ],
    [
      "oauthStores missing",
      { kind: "bearer", scope: "search:read" },
      /malformed `access.oauthStores`/,
    ],
    [
      "oauthStores outside the three",
      { kind: "bearer", scope: "search:read", oauthStores: "staff" },
      /malformed `access.oauthStores`/,
    ],
    [
      "oauthStores a list",
      { kind: "bearer", scope: "search:read", oauthStores: ["both"] },
      /malformed `access.oauthStores`/,
    ],
    [
      "scope the process does not have",
      { kind: "bearer", scope: "test_missing:read", oauthStores: "both" },
      /requires a scope this process does not have \(item 1, post \/test-ee-other\): "test_missing:read"/,
    ],
    [
      "scope a core category with a verb the core lacks",
      { kind: "bearer", scope: "analytics:write", oauthStores: "both" },
      /requires a scope this process does not have \(item 1, post \/test-ee-other\): "analytics:write"/,
    ],
  ])("bearer access: %s", async (_label, access, sentence) => {
    const message = await refusalOf({ ...oneHttpRoute(), path: "/test-ee-other", access });
    expect(message).toMatch(sentence);
    expect(message).toContain("(item 1, post /test-ee-other)");
  });

  it.each(["candidate", "employer", "both"] as const)(
    "bearer access with oauthStores %s passes, read back as declared",
    async (oauthStores) => {
      const access = { kind: "bearer", scope: "search:read", oauthStores } as const;
      await bootWithRoutes([{ ...oneHttpRoute(), access, ignored: "not read" }]);
      expect(editionRoutes(CORE_ROUTE_PATHS).map((route) => route.access)).toEqual([access]);
      expect(thrownBy(() => createApp())).toBeUndefined();
    },
  );

  it("a route with no access key at all", async () => {
    const { access, ...undeclared } = oneHttpRoute();
    expect(await refusalOf({ ...undeclared, path: "/test-ee-other" })).toMatch(
      /does not declare its access \(item 1, post \/test-ee-other\)/,
    );
  });
});

describe("a raw-body declaration is checked like the rest of the route", () => {
  async function refusalOf(rawBody: unknown): Promise<string> {
    await bootWithRoutes([oneHttpRoute(), { ...oneHttpRoute(), path: "/test-ee-other", rawBody }]);
    const message = refusal();
    expect(message).toMatch(/^HTTP route slot "http-routes" /);
    return message;
  }

  it.each([
    ["null", null],
    ["a string", "64"],
    ["a number", 64],
    ["an array", [64]],
  ])("rawBody: %s", async (_label, rawBody) => {
    expect(await refusalOf(rawBody)).toMatch(
      /malformed `rawBody` \(item 1, post \/test-ee-other\)/,
    );
  });

  it.each([
    ["missing", {}],
    ["zero", { limit: 0 }],
    ["negative", { limit: -1 }],
    ["a fraction", { limit: 1.5 }],
    ["a string", { limit: "64" }],
    ["NaN", { limit: Number.NaN }],
    ["Infinity", { limit: Number.POSITIVE_INFINITY }],
    ["one byte over the ceiling", { limit: EDITION_RAW_BODY_MAX_BYTES + 1 }],
  ])("rawBody.limit: %s", async (_label, rawBody) => {
    const message = await refusalOf(rawBody);
    expect(message).toMatch(/malformed `rawBody.limit` \(item 1, post \/test-ee-other\)/);
    expect(message).toContain(`from 1 to ${EDITION_RAW_BODY_MAX_BYTES}.`);
  });

  it.each([1, 64, EDITION_RAW_BODY_MAX_BYTES])("rawBody.limit: %d passes", async (limit) => {
    await bootWithRoutes([{ ...oneHttpRoute(), rawBody: { limit } }]);
    expect(editionRoutes(CORE_ROUTE_PATHS).map((route) => route.rawBody)).toEqual([{ limit }]);
    expect(thrownBy(() => createApp())).toBeUndefined();
  });

  it("rawBody: undefined reads as not declared", async () => {
    await bootWithRoutes([{ ...oneHttpRoute(), rawBody: undefined }]);
    expect(editionRoutes(CORE_ROUTE_PATHS).map((route) => "rawBody" in route)).toEqual([false]);
  });

  it("a raw route on a core path is refused like any other", async () => {
    for (const path of CORE_ROUTE_PATHS) {
      await bootWithRoutes([{ ...oneHttpRoute(), path, rawBody: { limit: 64 } }]);
      expect(refusal()).toContain(`a path the core app owns (item 0, post ${path})`);
    }
  });
});

describe("a path has one owner", () => {
  it.each(["get", "post"] as const)("a %s route on any core path is refused", async (method) => {
    // The list is walked, never spelled: a path added to the core is covered
    // the day it is listed. The collision is the refusal, not the path's
    // form, so every core path is also a path the bundle's form admits.
    for (const path of CORE_ROUTE_PATHS) {
      await bootWithRoutes([oneHttpRoute(), { ...oneHttpRoute(), method, path }]);
      const message = refusal();
      expect(message).toMatch(/^HTTP route slot "http-routes" /);
      expect(message).toContain(`a path the core app owns (item 1, ${method} ${path})`);
      expect(message).toContain(`"${path}" and every path under it`);
    }
  });

  it("a route under any core path is refused, naming the core path above it", async () => {
    for (const path of CORE_ROUTE_PATHS) {
      await bootWithRoutes([{ ...oneHttpRoute(), path: `${path}/test-ee-route` }]);
      const message = refusal();
      expect(message).toContain(`a path the core app owns (item 0, post ${path}/test-ee-route)`);
    }
  });

  it("a path that only starts with a core path's spelling is the bundle's own", async () => {
    // Two core paths sit under another core path; a sibling of those is under it too.
    const paths = CORE_ROUTE_PATHS.filter(
      (path) => !CORE_ROUTE_PATHS.some((above) => path.startsWith(`${above}/`)),
    ).map((path) => `${path}-test-ee`);
    expect(paths).toHaveLength(5);
    await bootWithRoutes(paths.map((path) => ({ ...oneHttpRoute(), path })));
    expect(editionRoutes(CORE_ROUTE_PATHS).map((route) => route.path)).toEqual(paths);
    expect(thrownBy(() => createApp())).toBeUndefined();
  });

  it("the same method and path twice is refused", async () => {
    await bootWithRoutes([oneHttpRoute(), { ...oneHttpRoute(), method: "get" }, oneHttpRoute()]);
    expect(refusal()).toMatch(/the same route twice \(item 2, post \/test-ee-route\)/);
  });

  it("the same path under two methods is two routes", async () => {
    await bootWithRoutes([oneHttpRoute(), { ...oneHttpRoute(), method: "get" }]);
    expect(editionRoutes(CORE_ROUTE_PATHS).map((route) => route.method)).toEqual(["post", "get"]);
    expect(thrownBy(() => createApp())).toBeUndefined();
  });

  it("the reader holds no path of its own: an empty core list refuses no path", async () => {
    await bootWithRoutes(CORE_ROUTE_PATHS.map((path) => ({ ...oneHttpRoute(), path })));
    expect(editionRoutes([]).map((route) => route.path)).toEqual(CORE_ROUTE_PATHS);
  });
});

describe("the line the app logs for a mounted bundle", () => {
  it("lists each route as METHOD path [access], in registration order", async () => {
    await bootWithRoutes([
      oneHttpRoute(),
      { ...oneHttpRoute(), method: "get", path: "/test-ee-other" },
    ]);
    expect(formatEditionRoutesLog(editionRoutes(CORE_ROUTE_PATHS))).toBe(
      "edition routes: POST /test-ee-route [public], GET /test-ee-other [public]",
    );
  });

  it("createApp() logs it exactly once, after the bundle is mounted", async () => {
    await bootWithRoutes([
      oneHttpRoute(),
      {
        ...oneHttpRoute(),
        method: "get",
        path: "/test-ee-other",
        access: { kind: "bearer", scope: "search:read", oauthStores: "both" },
      },
      { ...oneHttpRoute(), path: "/test-ee-raw", rawBody: { limit: 64 } },
    ]);
    createApp();
    expect(info.mock.calls).toEqual([
      [
        "edition routes: POST /test-ee-route [public], GET /test-ee-other [bearer], " +
          "POST /test-ee-raw [public]",
      ],
    ]);
  });

  it.each([
    ["community", async () => {}],
    [
      "a fake EE that registers metadata only",
      async () =>
        await loadInlineEdition((registry: EditionRegistry) => {
          registry.register(editionMetadataSlot, METADATA);
        }),
    ],
    ["a fake EE that registers the empty bundle", async () => await bootWithRoutes([])],
  ])("%s: createApp() logs no such line", async (_label, boot) => {
    await boot();
    createApp();
    expect(info.mock.calls.filter(([line]) => String(line).includes("edition routes"))).toEqual([]);
  });

  it("a refused bundle logs no such line", async () => {
    await bootWithRoutes([oneHttpRoute(), { ...oneHttpRoute(), method: "POST" }]);
    expect(thrownBy(() => createApp())).toBeInstanceOf(Error);
    expect(info).not.toHaveBeenCalled();
  });
});
