import { fileURLToPath } from "node:url";
import { oneWebRoute } from "@matchwire/edition/testing";
import type { RouteConfigEntry } from "@react-router/dev/routes";
import fc from "fast-check";
import { matchPath } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RETURN_TO_SEGMENTS } from "./app/auth/return-to.server";
import { isPublicIndexingPath } from "./app/indexing";
import {
  composeEditionRoutes,
  coreRoutePaths,
  EDITION_WEB_BUILD_KEY,
  CORE_WEB_PATH_FORM,
  EDITION_WEB_PATH_FORM,
  editionWebBuildDefine,
  readEditionWebRoutes,
  sharedPathname,
  shellSegments,
} from "./edition-web-routes";

const ROUTE_FILE = fileURLToPath(
  new URL("./app/testing/edition-web-route-fixture.tsx", import.meta.url),
);
const MODULE = "test-ee-web-module";
const STAFF_LAYOUT = "layouts/staff-shell.tsx";
const CANDIDATE_LAYOUT = "layouts/candidate-shell.tsx";

/** An import seam that answers with `routes` and remembers what it was asked for. */
function moduleWith(routes: unknown) {
  return vi.fn(async (_specifier: string) => ({ routes }));
}

function read(routes: unknown) {
  return readEditionWebRoutes({ MW_EE_WEB_MODULE: MODULE }, { importModule: moduleWith(routes) });
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function childrenOf(table: RouteConfigEntry[], layoutFile: string): RouteConfigEntry[] {
  const children = table.find((entry) => entry.file === layoutFile)?.children;
  if (children === undefined) throw new Error(`layout not found: ${layoutFile}`);
  return children;
}

// The real core table, evaluated with the variable pinned off: the default
// export of routes.ts reads the environment when the module is imported.
let coreRoutes: RouteConfigEntry[];
beforeAll(async () => {
  vi.stubEnv("MW_EE_WEB_MODULE", undefined);
  coreRoutes = (await import("./app/routes")).coreRoutes;
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe("readEditionWebRoutes", () => {
  it.each([
    ["unset", {}],
    ["empty", { MW_EE_WEB_MODULE: "" }],
  ])("%s: answers no routes and imports nothing", async (_name, env) => {
    const importModule = moduleWith([oneWebRoute(ROUTE_FILE)]);
    expect(await readEditionWebRoutes(env, { importModule })).toEqual([]);
    expect(importModule).not.toHaveBeenCalled();
  });

  it("imports the variable's value verbatim and answers the module's one route", async () => {
    const fake = oneWebRoute(ROUTE_FILE);
    const importModule = moduleWith([fake]);
    const specifier = "file:///somewhere/else/../test-ee-web.mjs?x=1";
    const routes = await readEditionWebRoutes({ MW_EE_WEB_MODULE: specifier }, { importModule });
    expect(importModule.mock.calls).toEqual([[specifier]]);
    expect(routes).toStrictEqual([fake]);
    // A copy, so nothing the module does to its own object later reaches the table.
    expect(routes[0]).not.toBe(fake);
  });

  it("keeps a declared shell and the order the module lists", async () => {
    const page = {
      ...oneWebRoute(ROUTE_FILE),
      id: "test-ee-page",
      path: "org/test-ee-page",
      shell: "staff",
    };
    expect(await read([page, oneWebRoute(ROUTE_FILE)])).toStrictEqual([
      page,
      oneWebRoute(ROUTE_FILE),
    ]);
  });

  it("answers no routes for a module that lists none", async () => {
    expect(await read([])).toEqual([]);
  });

  it.each([
    ["no export", undefined],
    ["an object", { 0: oneWebRoute(ROUTE_FILE), length: 1 }],
    ["a string", "test-ee-route"],
  ])("refuses `routes` that is not an array: %s", async (_name, routes) => {
    await expect(read(routes)).rejects.toThrow(/MW_EE_WEB_MODULE .*`routes` is not an array/);
  });

  const fake = oneWebRoute(ROUTE_FILE);
  it.each([
    ["id missing", { path: fake.path, file: fake.file }, "id"],
    ["id empty", { ...fake, id: "" }, "id"],
    ["id a number", { ...fake, id: 7 }, "id"],
    ["path missing", { id: fake.id, file: fake.file }, "path"],
    ["path empty", { ...fake, path: "" }, "path"],
    ["path an array", { ...fake, path: ["test-ee-route"] }, "path"],
    ["file missing", { id: fake.id, path: fake.path }, "file"],
    ["file empty", { ...fake, file: "" }, "file"],
    ["file a URL object", { ...fake, file: new URL("file:///test-ee-route.tsx") }, "file"],
    ["shell of another name", { ...fake, shell: "other" }, "shell"],
    ["shell null", { ...fake, shell: null }, "shell"],
  ])(
    "refuses an entry with %s, naming the variable and the position",
    async (_name, entry, field) => {
      const refusal = read([oneWebRoute(ROUTE_FILE), entry]);
      await expect(refusal).rejects.toThrow("MW_EE_WEB_MODULE");
      await expect(refusal).rejects.toThrow("item 1");
      await expect(refusal).rejects.toThrow(`\`${field}\``);
    },
  );
});

describe("composeEditionRoutes", () => {
  it("hands back the core table itself when the bundle is empty", () => {
    expect(composeEditionRoutes(coreRoutes, [])).toBe(coreRoutes);
  });

  it("puts a route without a shell second to last, in front of the catch-all", () => {
    const table = composeEditionRoutes(coreRoutes, [oneWebRoute(ROUTE_FILE)]);
    expect(table).toHaveLength(coreRoutes.length + 1);
    expect(table.at(-2)).toStrictEqual({
      id: "test-ee-route",
      path: "test-ee-route",
      file: ROUTE_FILE,
    });
    expect(table.at(-1)).toBe(coreRoutes.at(-1));
    expect(table.at(-1)?.path).toBe("*");
    expect(table.slice(0, -2)).toEqual(coreRoutes.slice(0, -1));
  });

  it.each([
    ["staff", STAFF_LAYOUT, "org/test-ee-page"],
    ["candidate", CANDIDATE_LAYOUT, "profile/test-ee-page"],
  ] as const)(
    "puts a %s-shell route last among that shell's children",
    (shell, layoutFile, path) => {
      const page = { ...oneWebRoute(ROUTE_FILE), id: "test-ee-page", path, shell };
      const table = composeEditionRoutes(coreRoutes, [page]);
      expect(table).toHaveLength(coreRoutes.length);
      const before = childrenOf(coreRoutes, layoutFile);
      const after = childrenOf(table, layoutFile);
      expect(after).toHaveLength(before.length + 1);
      expect(after.slice(0, -1)).toEqual(before);
      // The table entry carries the three keys and nothing else: `shell` is spent on the placement.
      expect(after.at(-1)).toStrictEqual({ id: "test-ee-page", path, file: ROUTE_FILE });
      // The other shell and everything outside both are untouched.
      const otherLayout = layoutFile === STAFF_LAYOUT ? CANDIDATE_LAYOUT : STAFF_LAYOUT;
      expect(childrenOf(table, otherLayout)).toBe(childrenOf(coreRoutes, otherLayout));
      expect(table.at(-1)).toBe(coreRoutes.at(-1));
    },
  );

  it("keeps the bundle's order in each place", () => {
    const fake = oneWebRoute(ROUTE_FILE);
    const table = composeEditionRoutes(coreRoutes, [
      { ...fake, id: "test-ee-a", path: "org/test-ee-a", shell: "staff" },
      { ...fake, id: "test-ee-b", path: "test-ee-b" },
      { ...fake, id: "test-ee-c", path: "org/test-ee-c", shell: "staff" },
      { ...fake, id: "test-ee-d", path: "test-ee-d" },
    ]);
    expect(table.slice(-3).map((entry) => entry.id)).toEqual(["test-ee-b", "test-ee-d", undefined]);
    expect(
      childrenOf(table, STAFF_LAYOUT)
        .slice(-2)
        .map((entry) => entry.id),
    ).toEqual(["test-ee-a", "test-ee-c"]);
  });

  it("writes neither the core table nor any entry in it", () => {
    const frozen = deepFreeze(structuredClone(coreRoutes));
    const fake = oneWebRoute(ROUTE_FILE);
    const table = composeEditionRoutes(frozen, [
      fake,
      { ...fake, id: "test-ee-staff", path: "org/test-ee-page", shell: "staff" },
      { ...fake, id: "test-ee-candidate", path: "profile/test-ee-page", shell: "candidate" },
    ]);
    expect(table).not.toBe(frozen);
    expect(frozen).toEqual(coreRoutes);
  });

  it("refuses to compose over a core table that does not end with the catch-all", () => {
    expect(() => composeEditionRoutes(coreRoutes.slice(0, -1), [oneWebRoute(ROUTE_FILE)])).toThrow(
      /no longer ends with its catch-all/,
    );
    // Nothing to join, nothing to check: the table goes back as it came.
    const withoutCatchAll = coreRoutes.slice(0, -1);
    expect(composeEditionRoutes(withoutCatchAll, [])).toBe(withoutCatchAll);
  });

  it.each([
    ["staff", STAFF_LAYOUT],
    ["candidate", CANDIDATE_LAYOUT],
  ] as const)(
    "refuses a %s-shell route when the core table has no such layout",
    (shell, layoutFile) => {
      const withoutLayout = coreRoutes.filter((entry) => entry.file !== layoutFile);
      const page = { ...oneWebRoute(ROUTE_FILE), shell };
      expect(() => composeEditionRoutes(withoutLayout, [page])).toThrow(layoutFile);
      // A route outside the shells does not need the layout.
      expect(composeEditionRoutes(withoutLayout, [oneWebRoute(ROUTE_FILE)])).toHaveLength(
        withoutLayout.length + 1,
      );
    },
  );
});

/** Every id the core table uses, by React Router's own rule for an entry that states none. */
function coreIds(entries: RouteConfigEntry[]): { id: string; explicit: boolean }[] {
  return entries.flatMap((entry) => [
    { id: entry.id ?? entry.file.replace(/\.[a-z0-9]+$/i, ""), explicit: entry.id !== undefined },
    ...coreIds(entry.children ?? []),
  ]);
}

/** An entry that counts every read of every field. */
function countingEntry(fields: Record<string, unknown>) {
  const reads: Record<string, number> = {};
  const entry = new Proxy(fields, {
    get(target, key, receiver) {
      if (typeof key === "string") reads[key] = (reads[key] ?? 0) + 1;
      return Reflect.get(target, key, receiver);
    },
  });
  return { entry, reads };
}

describe("a bundle with anything wrong in it is refused whole", () => {
  it("names the variable and the specifier when the module cannot be imported, and keeps the cause", async () => {
    const cause = new Error("test-ee-web: no such module");
    const importModule = vi.fn(async () => {
      throw cause;
    });
    const refusal = readEditionWebRoutes({ MW_EE_WEB_MODULE: MODULE }, { importModule });
    await expect(refusal).rejects.toThrow(
      `MW_EE_WEB_MODULE is set but its module could not be imported (specifier: "${MODULE}")`,
    );
    await expect(refusal).rejects.toHaveProperty("cause", cause);
  });

  it("refuses a specifier the real import cannot resolve", async () => {
    const specifier = fileURLToPath(
      new URL("./test-ee-web-module-that-is-not-there.mjs", import.meta.url),
    );
    const refusal = readEditionWebRoutes({ MW_EE_WEB_MODULE: specifier });
    await expect(refusal).rejects.toThrow(specifier);
    await expect(refusal).rejects.toHaveProperty("cause", expect.any(Error));
  });

  it.each([
    ["null", null],
    ["a string", "test-ee-route"],
    ["a number", 7],
    ["an array", [oneWebRoute(ROUTE_FILE)]],
    ["a function", () => oneWebRoute(ROUTE_FILE)],
  ])("refuses an entry that is %s, naming its position", async (_name, entry) => {
    await expect(read([oneWebRoute(ROUTE_FILE), entry])).rejects.toThrow(
      /MW_EE_WEB_MODULE .*malformed entry \(item 1\)/,
    );
  });

  it("refuses a sparse array at the hole", async () => {
    const sparse: unknown[] = [oneWebRoute(ROUTE_FILE)];
    sparse[2] = { ...oneWebRoute(ROUTE_FILE), id: "test-ee-other", path: "test-ee-other" };
    await expect(read(sparse)).rejects.toThrow(/malformed entry \(item 1\)/);
  });

  it("refuses the root route's id", async () => {
    await expect(read([{ ...oneWebRoute(ROUTE_FILE), id: "root" }])).rejects.toThrow(
      /id is already taken \(item 0, "root"\)/,
    );
  });

  it.each(["__proto__", "hasOwnProperty", "constructor", "toString", "valueOf"])(
    "refuses the id %s, a name every object answers to",
    async (id) => {
      await expect(read([{ ...oneWebRoute(ROUTE_FILE), id }])).rejects.toThrow(
        `id is already taken (item 0, "${id}")`,
      );
    },
  );

  it("refuses an id the bundle uses twice", async () => {
    const twice = [oneWebRoute(ROUTE_FILE), { ...oneWebRoute(ROUTE_FILE), path: "test-ee-other" }];
    await expect(read(twice)).rejects.toThrow(/id is already taken \(item 1, "test-ee-route"\)/);
  });

  it("refuses every id a core route has, stated or derived from its file", () => {
    const ids = coreIds(coreRoutes);
    // Not vacuous: the walk reaches both kinds, the layouts and the nested routes.
    expect(ids.length).toBeGreaterThan(100);
    expect(ids).toContainEqual({ id: "routes/org-decisions", explicit: true });
    expect(ids).toContainEqual({ id: "routes/home", explicit: false });
    expect(ids).toContainEqual({ id: "layouts/staff-shell", explicit: false });
    expect(ids).toContainEqual({ id: "routes/message-thread", explicit: false });
    expect(new Set(ids.map(({ id }) => id)).size).toBe(ids.length);
    for (const { id } of ids) {
      const entry = { ...oneWebRoute(ROUTE_FILE), id };
      expect(() => composeEditionRoutes(coreRoutes, [oneWebRoute(ROUTE_FILE), entry])).toThrow(
        `id a core route already has (item 1, "${id}")`,
      );
    }
  });

  it.each([
    ["relative", "app/testing/edition-web-route-fixture.tsx"],
    ["relative to the app directory, as a core entry's is", "routes/home.tsx"],
    ["absolute, with nothing there", `${ROUTE_FILE}.is-not-there.tsx`],
    ["absolute, a directory", fileURLToPath(new URL("./app/testing", import.meta.url))],
  ])("refuses a file that is %s, naming the position, the id and the file", async (_name, file) => {
    const refusal = read([oneWebRoute(ROUTE_FILE), { ...oneWebRoute(file), id: "test-ee-other" }]);
    await expect(refusal).rejects.toThrow("MW_EE_WEB_MODULE");
    await expect(refusal).rejects.toThrow(`item 1, "test-ee-other": "${file}"`);
  });

  it("returns nothing of a refused bundle, however many of its entries are sound", async () => {
    const sound = oneWebRoute(ROUTE_FILE);
    const importModule = moduleWith([
      sound,
      { ...sound, id: "test-ee-other", file: "relative.tsx" },
    ]);
    const outcome = await readEditionWebRoutes({ MW_EE_WEB_MODULE: MODULE }, { importModule }).then(
      (routes) => ({ routes }),
      (error: unknown) => ({ error }),
    );
    expect(outcome).not.toHaveProperty("routes");
    expect(outcome).toHaveProperty("error", expect.any(Error));
    // Composition has the same all-or-nothing shape: it throws, and no table comes back.
    const colliding = [sound, { ...sound, id: "routes/home", path: "test-ee-other" }];
    expect(() => composeEditionRoutes(coreRoutes, colliding)).toThrow();
  });

  it("reads each field of an entry exactly once", async () => {
    const { entry, reads } = countingEntry({ ...oneWebRoute(ROUTE_FILE), shell: "staff" });
    const routes = await read([entry]);
    expect(reads).toEqual({ id: 1, path: 1, file: 1, shell: 1, formContentTypeGate: 1 });
    expect(routes).toStrictEqual([{ ...oneWebRoute(ROUTE_FILE), shell: "staff" }]);
  });

  it("joins the value an entry answered when it was checked, not a later one", async () => {
    let asked = 0;
    const shifting = {
      id: "test-ee-route",
      file: ROUTE_FILE,
      get path() {
        asked += 1;
        return asked === 1 ? "test-ee-route" : "signin";
      },
    };
    const routes = await read([shifting]);
    expect(asked).toBe(1);
    const table = composeEditionRoutes(coreRoutes, routes);
    expect(table.at(-2)?.path).toBe("test-ee-route");
    expect(asked).toBe(1);
  });
});

/** The bundle with one route on `path`, composed over the real core table. */
function composeOn(path: string, shell?: "candidate" | "staff") {
  const entry = { ...oneWebRoute(ROUTE_FILE), path, ...(shell === undefined ? {} : { shell }) };
  return composeEditionRoutes(coreRoutes, [entry]);
}

const FIXED_SEGMENT = fc.stringMatching(/^[a-z0-9._-]{1,3}$/);
/** A parameter, bare or — the core form's own kind — with a fixed suffix; `.b` is drawn often so that it meets `a.b`. */
const PARAMETER_SEGMENT = fc.oneof(
  fc.stringMatching(/^:[A-Za-z][A-Za-z0-9]{0,2}$/),
  fc.stringMatching(/^:[A-Za-z][A-Za-z0-9]{0,2}(?:\.[a-z0-9_-]{1,2}){1,2}$/),
  fc.constantFrom(":k.b", ":k.a.b"),
);
/** A path in the form: one to four segments, fixed ones drawn from a small pool so that two paths often meet. */
const FORM_PATH = fc
  .tuple(
    fc.array(fc.oneof(fc.constantFrom("a", "b", "a.b"), FIXED_SEGMENT, PARAMETER_SEGMENT), {
      minLength: 0,
      maxLength: 3,
    }),
    fc.oneof(fc.constantFrom("a", "b", "*"), FIXED_SEGMENT, PARAMETER_SEGMENT),
  )
  .map(([head, last]) => [...head, last].join("/"));

/** A pathname `path` matches: its parameters and its splat filled from `fill`. */
function instantiate(path: string, fill: readonly string[], tail: readonly string[]): string {
  const segments = path.split("/").flatMap((segment, place) => {
    if (segment === "*") return tail;
    if (!segment.startsWith(":")) return segment;
    const dot = segment.indexOf(".");
    return (fill[place % fill.length] ?? "x") + (dot === -1 ? "" : segment.slice(dot));
  });
  return `/${segments.join("/")}`;
}

describe("a path has one owner", () => {
  it.each([
    "/a",
    "a/",
    "a//b",
    "A",
    "a/B",
    "a/:1x",
    "a/:",
    "a/*/b",
    "*/a",
    "a?",
    "a/:id?",
    ":id?",
    "a b",
    "a/**",
    "a*",
    "a/:id.json",
    "a/(b)",
    "a%2fb",
  ])("refuses the malformed path %j, naming the position, the id and the path", async (path) => {
    const refusal = read([{ ...oneWebRoute(ROUTE_FILE), path }]);
    await expect(refusal).rejects.toThrow("MW_EE_WEB_MODULE");
    await expect(refusal).rejects.toThrow(`malformed path (item 0, "test-ee-route": "${path}")`);
  });

  it.each(["a", "a/b.json", ".well-known/a_b-c", "a/:id", "a/:id/*", ":id", "a/:jobId/b", "*"])(
    "reads the well-formed path %j",
    async (path) => {
      expect(await read([{ ...oneWebRoute(ROUTE_FILE), path }])).toHaveLength(1);
    },
  );

  it("every core path is in the same form, so the comparison reads both sides", () => {
    const paths = coreRoutePaths(coreRoutes);
    // Not vacuous: a walk that found nothing would pass the loop below.
    expect(paths.length).toBeGreaterThan(100);
    expect(paths.filter((path) => path === "")).toHaveLength(1);
    expect(paths).toContain("messages/:threadId");
    expect(paths.at(-1)).toBe("*");
    expect(paths.filter((path) => path !== "" && !CORE_WEB_PATH_FORM.test(path))).toEqual([]);
    // The one core path outside the bundle's form: a parameter with a suffix.
    expect(paths.filter((path) => path !== "" && !EDITION_WEB_PATH_FORM.test(path))).toEqual([
      ":indexNowKey.txt",
    ]);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toContain("org/invite");
  });

  it("refuses every core path as a bundle path, naming the core route it meets", () => {
    const paths = coreRoutePaths(coreRoutes).filter((path) => path !== "");
    expect(paths.length).toBeGreaterThan(100);
    for (const path of paths) {
      expect(() => composeOn(path)).toThrow(
        /MW_EE_WEB_MODULE .*a path a core route answers \(item 0, "test-ee-route": ".*" meets the core route "/,
      );
    }
    // The catch-all's own spelling meets the first core route there is.
    expect(() => composeOn("*")).toThrow('meets the core route "" at "/"');
  });

  it.each([
    ["a fixed path in a core parameter's place", "jobs/test-ee-route", "jobs/:jobId"],
    [
      "a fixed path under the candidate realm's auth handler",
      "api/auth/test-ee-route",
      "api/auth/*",
    ],
    ["a fixed path under the staff realm's auth handler", "api/org-auth/a/b/c", "api/org-auth/*"],
    ["the bare prefix of a core splat", "api/auth", "api/auth/*"],
    ["a parameter over a core fixed path", "org/:page", "org/signin"],
    ["a parameter over the top level", ":page", "signin"],
    ["a splat over a core prefix", "org/*", "org/signin"],
    ["a nested core route", "messages/:id", "messages/:threadId"],
    [
      "a path under a nested core parameter",
      "messages/test-ee/window",
      "messages/:threadId/window",
    ],
  ])("refuses %s: %s meets %s", (_name, path, corePath) => {
    expect(() => composeOn(path)).toThrow(`"${path}" meets the core route "${corePath}" at "/`);
  });

  it.each([
    ["public/jobs", "/public/jobs"],
    ["public/jobs/test-ee-route", "/public/jobs/test-ee-route"],
    ["public/jobs/:id", "/public/jobs/x"],
    ["public/:a/:b", "/public/jobs/x"],
    ["public/*", "/public/jobs"],
    ["sitemap-jobs.xml", "/sitemap-jobs.xml"],
    ["sitemap-jobs/:key", "/sitemap-jobs/00000000-0000-4000-8000-000000000000.xml"],
    ["sitemap-jobs/00000000-0000-4000-8000-000000000000.xml", undefined],
    ["sitemap-jobs/*", undefined],
  ])("keeps the publicly indexed paths the core's: %s", (path, indexed) => {
    expect(() => composeOn(path)).toThrow("a path a core route answers");
    // Not a table of arbitrary rows: the path really reaches an indexed URL.
    const url = indexed ?? `/${path.replace("*", "00000000-0000-4000-8000-000000000000.xml")}`;
    expect(isPublicIndexingPath(url)).toBe(true);
    expect(matchPath(path, url)).not.toBeNull();
  });

  it.each([
    ["test-ee-route", undefined],
    ["test-ee-route/v2/*", undefined],
    ["org/test-ee-page", "staff"],
    ["api/test-ee-route", undefined],
    ["public/test-ee-route", undefined],
    ["profile/test-ee-page", "candidate"],
  ] as const)("joins %s, which no core route answers", (path, shell) => {
    const table = composeOn(path, shell);
    const joined = shell === undefined ? table : childrenOf(table, `layouts/${shell}-shell.tsx`);
    expect(joined.map((entry) => entry.path)).toContain(path);
  });

  it("refuses two bundle paths that differ only in a parameter's name, and reads two that overlap", async () => {
    const fake = oneWebRoute(ROUTE_FILE);
    const other = { ...fake, id: "test-ee-other" };
    await expect(
      read([
        { ...fake, path: "a/:x" },
        { ...other, path: "a/:y" },
      ]),
    ).rejects.toThrow(
      'the same path twice (item 1, "test-ee-other": "a/:y", already taken by "a/:x")',
    );
    await expect(read([fake, { ...other, shell: "staff" }])).rejects.toThrow("the same path twice");
    expect(
      await read([
        { ...fake, path: "a/b" },
        { ...other, path: "a/:x" },
      ]),
    ).toHaveLength(2);
  });

  it.each([
    ["a segment no shell uses", "test-ee-page", "staff"],
    ["a segment only the candidate shell uses", "profile/test-ee-page", "staff"],
    ["a segment only the staff shell uses", "org/test-ee-page", "candidate"],
  ] as const)("refuses a shell route that starts with %s", (_name, path, shell) => {
    expect(() => composeOn(path, shell)).toThrow(
      `a ${shell}-shell route outside that shell's paths (item 0, "test-ee-route": "${path}")`,
    );
  });

  it("the segments a shell admits are the ones sign-in returns to", () => {
    expect(shellSegments(coreRoutes, "staff")).toEqual(new Set(RETURN_TO_SEGMENTS.staff));
    // The candidate table also names three surfaces outside the shell.
    const outsideShell = ["decisions", "oauth", "security-setup"];
    expect(RETURN_TO_SEGMENTS.candidate).toEqual(expect.arrayContaining(outsideShell));
    expect(shellSegments(coreRoutes, "candidate")).toEqual(
      new Set(RETURN_TO_SEGMENTS.candidate.filter((segment) => !outsideShell.includes(segment))),
    );
    expect(shellSegments(coreRoutes, "candidate").size).toBeGreaterThan(10);
  });

  it("a shared pathname is one React Router matches against both paths", () => {
    fc.assert(
      fc.property(FORM_PATH, FORM_PATH, (one, other) => {
        const shared = sharedPathname(one, other);
        if (shared === undefined) return;
        expect(matchPath(one, shared)).not.toBeNull();
        expect(matchPath(other, shared)).not.toBeNull();
      }),
      { numRuns: 2000 },
    );
  });

  it("two paths React Router matches against one pathname share one", () => {
    const fill = fc.array(fc.oneof(fc.constantFrom("a", "b", "a.b"), FIXED_SEGMENT), {
      minLength: 1,
      maxLength: 3,
    });
    const tail = fc.array(fc.oneof(fc.constantFrom("a", "b"), FIXED_SEGMENT), { maxLength: 3 });
    let met = 0;
    fc.assert(
      fc.property(FORM_PATH, FORM_PATH, fill, tail, (one, other, values, rest) => {
        const pathname = instantiate(one, values, rest);
        // The pathname is one of `one`'s own, by React Router's reading too.
        expect(matchPath(one, pathname)).not.toBeNull();
        if (matchPath(other, pathname) === null) return;
        met += 1;
        expect(sharedPathname(one, other)).toBeDefined();
        expect(sharedPathname(other, one)).toBeDefined();
      }),
      { numRuns: 2000 },
    );
    // The generator does produce pairs that meet; otherwise the property holds over nothing.
    expect(met).toBeGreaterThan(50);
  });

  it("a parameter with a suffix shares a pathname only with what ends the same way", () => {
    expect(sharedPathname(":key.txt", "test-ee-route")).toBeUndefined();
    expect(sharedPathname("test-ee-route", ":key.txt")).toBeUndefined();
    expect(sharedPathname(":key.txt", ".txt")).toBeUndefined();
    expect(sharedPathname(":key.txt", "robots.txt")).toBe("/robots.txt");
    expect(sharedPathname(":key.txt", ":page")).toBe("/x.txt");
    expect(sharedPathname(":key.txt", ":other.b.txt")).toBe("/x.b.txt");
    expect(sharedPathname(":key.txt", ":other.xml")).toBeUndefined();
    expect(sharedPathname(":key.txt", "*")).toBe("/x.txt");
    expect(sharedPathname(":key.txt", "a/:key.txt")).toBeUndefined();
    for (const path of [":key.txt", "a/:key.b.txt", ":key.txt/*"]) {
      expect(CORE_WEB_PATH_FORM.test(path), path).toBe(true);
      expect(EDITION_WEB_PATH_FORM.test(path), path).toBe(false);
    }
    for (const path of [":key-txt", ":key.", ":key.TXT", ":.txt", "a:key.txt"]) {
      expect(CORE_WEB_PATH_FORM.test(path), path).toBe(false);
    }
  });

  it.each([
    ["a fixed path the key file's route would answer", "test-ee-route.txt"],
    ["a parameter over the top level", ":page"],
  ])("refuses %s: %s meets the key file's route or an earlier one", (_name, path) => {
    expect(() => composeOn(path)).toThrow("a path a core route answers");
  });

  it("refuses a bundle path with a suffixed parameter: the form is the core's own", async () => {
    await expect(read([{ ...oneWebRoute(ROUTE_FILE), path: ":name.txt" }])).rejects.toThrow(
      "MW_EE_WEB_MODULE",
    );
  });

  it("the index route shares a pathname only with a path that can be empty", () => {
    expect(sharedPathname("", "*")).toBe("/");
    expect(sharedPathname("*", "")).toBe("/");
    expect(sharedPathname("", "a")).toBeUndefined();
    expect(sharedPathname("", ":id")).toBeUndefined();
    expect(sharedPathname("a", "a/:id")).toBeUndefined();
    expect(sharedPathname("a/*", "a")).toBe("/a");
    expect(sharedPathname("a/*", "a/:id/b")).toBe("/a/x/b");
  });
});

describe("editionWebBuildDefine", () => {
  const fake = oneWebRoute(ROUTE_FILE);

  it.each([
    ["unset", {}],
    ["empty", { MW_EE_WEB_MODULE: "" }],
  ])("%s: writes nothing, whatever routes it is handed", (_name, env) => {
    expect(editionWebBuildDefine(env, [])).toStrictEqual({});
    expect(editionWebBuildDefine(env, [fake])).toStrictEqual({});
  });

  it("writes one key: a string literal holding the id and the path of each route, in order", () => {
    const page = { ...fake, id: "test-ee-page", path: "org/test-ee-page", shell: "staff" as const };
    const define = editionWebBuildDefine({ MW_EE_WEB_MODULE: MODULE }, [page, fake]);
    expect(Object.keys(define)).toEqual([EDITION_WEB_BUILD_KEY]);
    expect(EDITION_WEB_BUILD_KEY).toBe("import.meta.env.MW_EDITION_WEB_BUILD");
    // The define value is source text: one parse yields the string the server reads, the next its content.
    const written: unknown = JSON.parse(define[EDITION_WEB_BUILD_KEY] ?? "");
    expect(typeof written).toBe("string");
    expect(JSON.parse(written as string)).toStrictEqual({
      routes: [
        { id: "test-ee-page", path: "org/test-ee-page" },
        { id: "test-ee-route", path: "test-ee-route" },
      ],
    });
    // Where the route module sits on the build machine stays out of the build.
    expect(define[EDITION_WEB_BUILD_KEY]).not.toContain(ROUTE_FILE);
  });

  it("still states the fact for a module that adds no route", () => {
    const define = editionWebBuildDefine({ MW_EE_WEB_MODULE: MODULE }, []);
    expect(JSON.parse(JSON.parse(define[EDITION_WEB_BUILD_KEY] ?? ""))).toStrictEqual({
      routes: [],
    });
  });
});

describe("a route's declaration that the form content-type rule does not apply to it", () => {
  const fake = oneWebRoute(ROUTE_FILE);
  const declared = { ...fake, formContentTypeGate: "exempt" as const };

  it("is read and kept on the entry, and spent before the table", async () => {
    const routes = await read([declared]);
    expect(routes).toStrictEqual([declared]);
    // The table entry is still the three keys.
    expect(composeEditionRoutes(coreRoutes, routes).at(-2)).toStrictEqual(fake);
  });

  it.each([
    ["true", true],
    ["another word", "gated"],
    ["null", null],
    ["the empty string", ""],
    ["the word in another case", "Exempt"],
  ])("is refused as %s, naming the position", async (_name, value) => {
    const refusal = read([
      fake,
      { ...fake, id: "test-ee-other", path: "test-ee-other", formContentTypeGate: value },
    ]);
    await expect(refusal).rejects.toThrow(
      /MW_EE_WEB_MODULE .*malformed `formContentTypeGate` \(item 1\)/,
    );
  });

  it("is written into the build's fact on the routes that declared it, and on no other", () => {
    const other = { ...fake, id: "test-ee-other", path: "test-ee-other" };
    const define = editionWebBuildDefine({ MW_EE_WEB_MODULE: MODULE }, [declared, other]);
    expect(JSON.parse(JSON.parse(define[EDITION_WEB_BUILD_KEY] ?? ""))).toStrictEqual({
      routes: [
        { id: "test-ee-route", path: "test-ee-route", formContentTypeGate: "exempt" },
        { id: "test-ee-other", path: "test-ee-other" },
      ],
    });
  });
});
