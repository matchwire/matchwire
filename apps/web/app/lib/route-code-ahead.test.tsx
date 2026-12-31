// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import {
  createMemoryRouter,
  Link,
  Outlet,
  RouterProvider,
  UNSAFE_FrameworkContext,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pagelessRouteCode,
  RouteCodeAhead,
  type RouteCodeManifest,
  roleOnScreen,
  roleRouteCode,
} from "./route-code-ahead";

/**
 * Code is read ahead once a document has settled (docs/decisions/0261): the
 * routes without a page wherever the document is, and every route of the
 * role on screen — which files, when, and that a failed read is no event at
 * all.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** A build's manifest in small: a shell, two pages, three routes without one. */
function manifest(): RouteCodeManifest {
  const route = (module: string, hasDefaultExport: boolean, more: object = {}) => ({
    module,
    imports: [],
    hasDefaultExport,
    ...more,
  });
  return {
    entry: { module: "/assets/entry.js", imports: ["/assets/chunk-react.js"] },
    routes: {
      root: route("/assets/root.js", true, { imports: ["/assets/chunk-react.js"] }),
      shell: route("/assets/shell.js", true, { imports: ["/assets/chunk-ui.js"] }),
      "routes/profile": route("/assets/profile.js", true, {
        imports: ["/assets/chunk-ui.js", "/assets/chunk-guard.js"],
        clientActionModule: "/assets/profile-client-action.js",
      }),
      "routes/jobs": route("/assets/jobs.js", true, { imports: ["/assets/chunk-jobs.js"] }),
      "routes/api-companies": route("/assets/api-companies.js", false),
      "routes/api-occupations": route("/assets/api-occupations.js", false, {
        imports: ["/assets/chunk-guard.js", "/assets/chunk-wire.js"],
        clientActionModule: "/assets/api-occupations-client-action.js",
      }),
      "routes/api-settings": route("/assets/api-settings.js", false, {
        imports: ["/assets/chunk-wire.js"],
        clientLoaderModule: "/assets/api-settings-client-loader.js",
        clientMiddlewareModule: "/assets/api-settings-client-middleware.js",
      }),
    },
  };
}

const SHOWN = ["root", "shell", "routes/profile"];

/**
 * A build's manifest with both roles in it: each role's layout with two
 * pages under it, the role's pages outside the layout, a sign-in page and a
 * public page outside both, and one route without a page.
 */
function roleManifest(): RouteCodeManifest {
  const route = (
    name: string,
    parentId: string,
    imports: string[] = [],
    hasDefaultExport = true,
  ) => ({ parentId, module: `/assets/${name}.js`, imports, hasDefaultExport });
  const staff = "layouts/staff-shell";
  const candidate = "layouts/candidate-shell";
  const root = {
    module: "/assets/root.js",
    imports: ["/assets/chunk-react.js"],
    hasDefaultExport: true,
  };
  return {
    entry: { module: "/assets/entry.js", imports: ["/assets/chunk-react.js"] },
    routes: {
      root,
      [staff]: route("staff-shell", "root", ["/assets/chunk-shell.js"]),
      "routes/org-home": route("org-home", staff, ["/assets/chunk-cards.js"]),
      "routes/jobs": route("jobs", staff, ["/assets/chunk-jobs.js", "/assets/chunk-shared.js"]),
      "routes/messages": route("messages", staff),
      "routes/message-thread": route("message-thread", "routes/messages", [
        "/assets/chunk-shared.js",
      ]),
      "routes/org-decisions": {
        ...route("decisions", "root", ["/assets/chunk-cards.js", "/assets/chunk-decide.js"]),
        clientActionModule: "/assets/org-decisions-client-action.js",
      },
      "routes/org-decision-detail": route("decision-detail", "root", ["/assets/chunk-decide.js"]),
      [candidate]: route("candidate-shell", "root", ["/assets/chunk-shell.js"]),
      "routes/profile": route("profile", candidate, ["/assets/chunk-profile.js"]),
      "routes/search": route("search", candidate, ["/assets/chunk-search.js"]),
      "routes/home": route("home", "root", ["/assets/chunk-home.js"]),
      "routes/decisions": route("decisions", "root", ["/assets/chunk-decide.js"]),
      "routes/decision-detail": route("decision-detail", "root", ["/assets/chunk-decide.js"]),
      "routes/signin": route("signin", "root", ["/assets/chunk-entrance.js"]),
      "routes/public-job": route("public-job", "root", ["/assets/chunk-public.js"]),
      "routes/api-companies": route("api-companies", "root", [], false),
    },
  };
}

const STAFF_FROM_HOME = [
  "/assets/chunk-decide.js",
  "/assets/chunk-jobs.js",
  "/assets/chunk-shared.js",
  "/assets/decision-detail.js",
  "/assets/decisions.js",
  "/assets/jobs.js",
  "/assets/message-thread.js",
  "/assets/messages.js",
  "/assets/org-decisions-client-action.js",
];

const CANDIDATE_FROM_PROFILE = [
  "/assets/chunk-decide.js",
  "/assets/chunk-home.js",
  "/assets/chunk-search.js",
  "/assets/decision-detail.js",
  "/assets/decisions.js",
  "/assets/home.js",
  "/assets/search.js",
];

describe("roleRouteCode", () => {
  const onStaffHome = ["root", "layouts/staff-shell", "routes/org-home"];
  const onProfile = ["root", "layouts/candidate-shell", "routes/profile"];

  it("returns every route of the staff role: under the layout at any depth, and its decisions pages outside it", () => {
    expect(roleRouteCode(roleManifest(), onStaffHome, "staff").sort()).toEqual(STAFF_FROM_HOME);
  });

  it("returns every route of the candidate role: under the layout, the home and its decisions pages", () => {
    expect(roleRouteCode(roleManifest(), onProfile, "candidate").sort()).toEqual(
      CANDIDATE_FROM_PROFILE,
    );
  });

  it("leaves the other role, the sign-in page and the public page alone", () => {
    const staff = roleRouteCode(roleManifest(), onStaffHome, "staff");
    for (const href of [
      "/assets/profile.js",
      "/assets/search.js",
      "/assets/home.js",
      "/assets/candidate-shell.js",
      "/assets/signin.js",
      "/assets/public-job.js",
      "/assets/api-companies.js",
    ]) {
      expect(staff).not.toContain(href);
    }
    const candidate = roleRouteCode(roleManifest(), onProfile, "candidate");
    for (const href of ["/assets/jobs.js", "/assets/org-home.js", "/assets/signin.js"]) {
      expect(candidate).not.toContain(href);
    }
  });

  it("drops what the document already holds and names a shared file once", () => {
    const staff = roleRouteCode(roleManifest(), onStaffHome, "staff");
    // The shown home holds the layout's code and `chunk-cards`, which the decisions page imports too.
    expect(staff).not.toContain("/assets/chunk-cards.js");
    expect(staff).not.toContain("/assets/chunk-shell.js");
    expect(staff).not.toContain("/assets/org-home.js");
    expect(staff.filter((href) => href === "/assets/chunk-shared.js")).toHaveLength(1);
  });

  it("reads the layout itself from a role page outside it", () => {
    const fromDecisions = roleRouteCode(roleManifest(), ["root", "routes/org-decisions"], "staff");
    expect(fromDecisions).toContain("/assets/staff-shell.js");
    expect(fromDecisions).toContain("/assets/org-home.js");
    expect(fromDecisions).not.toContain("/assets/chunk-decide.js");
  });

  it("reads nothing ahead when no route carries the build's page mark", () => {
    const unmarked = roleManifest();
    for (const route of Object.values(unmarked.routes)) {
      delete (route as { hasDefaultExport?: boolean }).hasDefaultExport;
    }
    expect(roleRouteCode(unmarked, onStaffHome, "staff")).toEqual([]);
  });
});

describe("roleOnScreen", () => {
  const shown = (...ids: string[]) => ids.map((id) => ({ id }));

  it("is the role whose layout is on screen", () => {
    expect(roleOnScreen(shown("root", "layouts/staff-shell", "routes/jobs"))).toBe("staff");
    expect(roleOnScreen(shown("root", "layouts/candidate-shell", "routes/profile"))).toBe(
      "candidate",
    );
  });

  it("is the role of a decisions page, which draws its own frame outside the layout", () => {
    expect(roleOnScreen(shown("root", "routes/org-decisions"))).toBe("staff");
    expect(roleOnScreen(shown("root", "routes/org-decision-detail"))).toBe("staff");
    expect(roleOnScreen(shown("root", "routes/decisions"))).toBe("candidate");
    expect(roleOnScreen(shown("root", "routes/decision-detail"))).toBe("candidate");
  });

  it("takes `/` for the candidate role only while it draws the candidate home", () => {
    const home = (loaderData: unknown) => [{ id: "root" }, { id: "routes/home", loaderData }];
    expect(roleOnScreen(home({ view: "candidate" }))).toBe("candidate");
    expect(roleOnScreen(home({ view: "landing" }))).toBeUndefined();
    expect(roleOnScreen(home(undefined))).toBeUndefined();
    expect(roleOnScreen(home(null))).toBeUndefined();
  });

  it("is no role on the sign-in screen or a public page", () => {
    expect(roleOnScreen(shown("root", "routes/signin"))).toBeUndefined();
    expect(roleOnScreen(shown("root", "routes/public-job"))).toBeUndefined();
    expect(roleOnScreen([])).toBeUndefined();
  });
});

describe("pagelessRouteCode", () => {
  it("returns the code of the routes without a page: module, imports and the split client modules", () => {
    expect(pagelessRouteCode(manifest(), SHOWN).sort()).toEqual([
      "/assets/api-companies.js",
      "/assets/api-occupations-client-action.js",
      "/assets/api-occupations.js",
      "/assets/api-settings-client-loader.js",
      "/assets/api-settings-client-middleware.js",
      "/assets/api-settings.js",
      "/assets/chunk-wire.js",
    ]);
  });

  it("leaves a page's code alone, shown or not", () => {
    const ahead = pagelessRouteCode(manifest(), SHOWN);
    for (const href of ["/assets/jobs.js", "/assets/chunk-jobs.js", "/assets/profile.js"]) {
      expect(ahead).not.toContain(href);
    }
  });

  it("drops what the document already holds: the entry's files and the shown routes' code", () => {
    // `chunk-guard` is an import of the shown page and of a route without one.
    expect(pagelessRouteCode(manifest(), SHOWN)).not.toContain("/assets/chunk-guard.js");
    // Shown from a page that does not import it, it is read ahead.
    expect(pagelessRouteCode(manifest(), ["root", "shell", "routes/jobs"])).toContain(
      "/assets/chunk-guard.js",
    );
    expect(pagelessRouteCode(manifest(), [])).not.toContain("/assets/chunk-react.js");
  });

  it("names a file two routes share once", () => {
    const ahead = pagelessRouteCode(manifest(), SHOWN);
    expect(ahead.filter((href) => href === "/assets/chunk-wire.js")).toHaveLength(1);
  });

  it("reads nothing ahead when no route carries the build's page mark", () => {
    const unmarked = manifest();
    for (const route of Object.values(unmarked.routes)) {
      delete (route as { hasDefaultExport?: boolean }).hasDefaultExport;
    }
    expect(pagelessRouteCode(unmarked, SHOWN)).toEqual([]);
  });

  it("tolerates a shown id the manifest does not know", () => {
    expect(pagelessRouteCode(manifest(), ["gone"])).toContain("/assets/api-companies.js");
  });
});

describe("RouteCodeAhead", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;
  /** Every request the resident made, in order. */
  let fetched: Array<{ href: string; init: RequestInit | undefined }>;
  /** What the next requests answer with; a rejection is a line that is down. */
  let answer: () => Promise<Response>;

  beforeEach(() => {
    fetched = [];
    answer = () => Promise.resolve(new Response(""));
    vi.stubGlobal("fetch", (href: string, init?: RequestInit) => {
      fetched.push({ href, init });
      return answer();
    });
  });

  afterEach(() => {
    if (root !== undefined) act(() => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, "connection");
  });

  const hrefs = () => fetched.map((request) => request.href).sort();

  /** The app in small: a sign-in screen, and a layout with pages for each role. */
  function roleTree(at: string) {
    const page = (id: string, path: string) => ({ id, path, element: <p>{id}</p> });
    return createMemoryRouter(
      [
        {
          id: "root",
          path: "/",
          element: (
            <>
              <Outlet />
              <RouteCodeAhead enabled />
            </>
          ),
          children: [
            page("routes/signin", "signin"),
            // `/` as the app has it: one route, the entrance or the candidate home by its loader.
            {
              ...page("routes/home", "home/:view"),
              loader: ({ params }: { params: { view?: string } }) => ({ view: params.view }),
              HydrateFallback: () => null,
            },
            {
              id: "layouts/staff-shell",
              element: <Outlet />,
              children: [page("routes/org-home", "org"), page("routes/jobs", "jobs")],
            },
            {
              id: "layouts/candidate-shell",
              element: <Outlet />,
              children: [page("routes/profile", "profile"), page("routes/search", "search")],
            },
          ],
        },
      ],
      { initialEntries: [at] },
    );
  }

  /** Mount {@link roleTree} on a finished document. */
  function mountRoles(at: string, shared = roleManifest()) {
    const asked: Array<{ callback: () => void; open: boolean }> = [];
    vi.stubGlobal("requestIdleCallback", (callback: () => void) =>
      asked.push({ callback, open: true }),
    );
    vi.stubGlobal("cancelIdleCallback", (handle: number) => {
      const entry = asked[handle - 1];
      if (entry !== undefined) entry.open = false;
    });
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    container = document.createElement("div");
    document.body.appendChild(container);
    const router = roleTree(at);
    const frameworkContext = { manifest: shared } as unknown as NonNullable<
      React.ContextType<typeof UNSAFE_FrameworkContext>
    >;
    root = createRoot(container);
    act(() =>
      root?.render(
        <UNSAFE_FrameworkContext.Provider value={frameworkContext}>
          <RouterProvider router={router} />
        </UNSAFE_FrameworkContext.Provider>,
      ),
    );
    /** The idle turns asked for and neither run nor cancelled. */
    const waiting = () => asked.filter((entry) => entry.open);
    /** Give the browser its idle turn. */
    const settle = () =>
      act(() => {
        for (const entry of waiting()) {
          entry.open = false;
          entry.callback();
        }
      });
    return { waiting, router, settle };
  }

  /** What the browser says about its line; `undefined` is a browser that says nothing. */
  function stubConnection(connection: { saveData: boolean; effectiveType?: string } | undefined) {
    Object.defineProperty(navigator, "connection", { configurable: true, value: connection });
  }

  function tree(enabled: boolean | undefined, shared = manifest()) {
    const router = createMemoryRouter(
      [
        {
          id: "root",
          path: "/",
          element: (
            <>
              <Link to="/jobs">jobs</Link>
              <Outlet />
              <RouteCodeAhead enabled={enabled} />
            </>
          ),
          children: [
            { id: "routes/profile", index: true, element: <p>profile</p> },
            { id: "routes/jobs", path: "jobs", element: <p>jobs</p> },
          ],
        },
      ],
      { initialEntries: ["/"] },
    );
    const frameworkContext = { manifest: shared } as unknown as NonNullable<
      React.ContextType<typeof UNSAFE_FrameworkContext>
    >;
    return {
      router,
      element: (
        <UNSAFE_FrameworkContext.Provider value={frameworkContext}>
          <RouterProvider router={router} />
        </UNSAFE_FrameworkContext.Provider>
      ),
    };
  }

  /** Mount with the document's readiness held; returns the idle callbacks asked for. */
  function mount(
    readyState: DocumentReadyState,
    build: "production" | "other" = "production",
    shared?: RouteCodeManifest,
  ) {
    const idle: Array<() => void> = [];
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => idle.push(callback));
    vi.stubGlobal("cancelIdleCallback", (handle: number) => {
      idle[handle - 1] = () => {};
    });
    vi.spyOn(document, "readyState", "get").mockReturnValue(readyState);
    container = document.createElement("div");
    document.body.appendChild(container);
    const { router, element } = tree(build === "production" ? true : undefined, shared);
    root = createRoot(container);
    act(() => root?.render(element));
    return { idle, router };
  }

  // The shown page (`routes/profile`) already holds `chunk-guard`.
  const EXPECTED = [
    "/assets/api-companies.js",
    "/assets/api-occupations-client-action.js",
    "/assets/api-occupations.js",
    "/assets/api-settings-client-loader.js",
    "/assets/api-settings-client-middleware.js",
    "/assets/api-settings.js",
    "/assets/chunk-wire.js",
  ];

  it("renders nothing on the server and asks for nothing there", () => {
    const { element } = tree(true);
    expect(renderToString(element)).not.toContain("/assets/api-");
    expect(fetched).toEqual([]);
  });

  it("asks for nothing before the document's load and the idle turn, then for each file once at low priority", () => {
    const { idle } = mount("interactive");
    expect(idle).toHaveLength(0);
    expect(fetched).toEqual([]);

    act(() => void window.dispatchEvent(new Event("load")));
    expect(idle).toHaveLength(1);
    expect(fetched).toEqual([]);

    act(() => idle[0]?.());
    expect(hrefs()).toEqual(EXPECTED);
    for (const request of fetched) expect(request.init).toEqual({ priority: "low" });
  });

  it("adds no preload link: a failed preload would stay in the module map as a failure", () => {
    const { idle } = mount("complete");
    act(() => idle[0]?.());
    expect(fetched).toHaveLength(EXPECTED.length);
    expect(document.querySelectorAll('link[rel="modulepreload"]')).toHaveLength(0);
  });

  it("asks for nothing more when the page changes within the document", async () => {
    const { idle, router } = mount("complete");
    act(() => idle[0]?.());
    await act(async () => {
      await router.navigate("/jobs");
    });
    expect(router.state.location.pathname).toBe("/jobs");
    expect(idle).toHaveLength(1);
    expect(fetched).toHaveLength(EXPECTED.length);
  });

  it("reads once per document even when the root is mounted again", () => {
    const shared = manifest();
    const first = mount("complete", "production", shared);
    act(() => first.idle[0]?.());
    expect(fetched).toHaveLength(EXPECTED.length);
    act(() => root?.unmount());
    container?.remove();

    // The root's error face mounts the layout afresh, with fewer routes shown.
    const second = mount("complete", "production", shared);
    act(() => second.idle[0]?.());
    expect(second.idle).toHaveLength(0);
    expect(fetched).toHaveLength(EXPECTED.length);
  });

  it("does nothing when a read fails: no throw, no unhandled rejection, no log, no second request", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    answer = () => Promise.reject(new TypeError("Failed to fetch"));
    const href = window.location.href;
    try {
      const { idle } = mount("complete");
      act(() => idle[0]?.());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(fetched).toHaveLength(EXPECTED.length);
      expect(unhandled).toEqual([]);
      expect(error).not.toHaveBeenCalled();
      expect(idle).toHaveLength(1);
      expect(window.location.href).toBe(href);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does nothing either when the answer is an error or its body cannot be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let asked = 0;
    answer = () => {
      asked += 1;
      if (asked % 2 === 0) return Promise.resolve(new Response("gone", { status: 404 }));
      const broken = new Response("");
      vi.spyOn(broken, "arrayBuffer").mockRejectedValue(new TypeError("network error"));
      return Promise.resolve(broken);
    };
    try {
      const { idle } = mount("complete");
      act(() => idle[0]?.());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(fetched).toHaveLength(EXPECTED.length);
      expect(unhandled).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("cancels the pending read when it unmounts before the idle turn", () => {
    const { idle } = mount("complete");
    act(() => root?.unmount());
    root = undefined;
    act(() => idle[0]?.());
    expect(fetched).toEqual([]);
  });

  it("falls back to a timer where the browser has no idle callback", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    vi.stubGlobal("requestIdleCallback", undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root?.render(tree(true).element));
    expect(fetched).toEqual([]);
    act(() => void vi.advanceTimersByTime(200));
    expect(fetched).toHaveLength(EXPECTED.length);
  });

  it("reads nothing ahead outside a production build", () => {
    const { idle } = mount("complete", "other");
    expect(idle).toHaveLength(0);
    expect(fetched).toEqual([]);
  });

  /**
   * {@link tree} with reads that stay out until the test answers them: a page
   * whose loader is a move's read, and a route without a page whose loader is
   * a part's read — what the decisions panel's `fetcher.load` asks for.
   */
  function mountWithReads(readyState: DocumentReadyState) {
    const idle: Array<() => void> = [];
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => idle.push(callback));
    vi.stubGlobal("cancelIdleCallback", (handle: number) => {
      idle[handle - 1] = () => {};
    });
    vi.spyOn(document, "readyState", "get").mockReturnValue(readyState);
    const answers: Array<() => void> = [];
    const heldRead = () =>
      new Promise<null>((resolve) => {
        answers.push(() => resolve(null));
      });
    const router = createMemoryRouter(
      [
        {
          id: "root",
          path: "/",
          element: (
            <>
              <Outlet />
              <RouteCodeAhead enabled />
            </>
          ),
          children: [
            { id: "routes/profile", index: true, element: <p>profile</p> },
            { id: "routes/jobs", path: "jobs", loader: heldRead, element: <p>jobs</p> },
            { id: "routes/api-companies", path: "api/companies", loader: heldRead },
          ],
        },
      ],
      { initialEntries: ["/"] },
    );
    const frameworkContext = { manifest: manifest() } as unknown as NonNullable<
      React.ContextType<typeof UNSAFE_FrameworkContext>
    >;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <UNSAFE_FrameworkContext.Provider value={frameworkContext}>
          <RouterProvider router={router} />
        </UNSAFE_FrameworkContext.Provider>,
      ),
    );
    /** Answer every read that is out. */
    const answer = async () => {
      await act(async () => {
        for (const resolve of answers.splice(0)) resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    /** A part's read, as `fetcher.load` sends it. */
    const startRead = async () => {
      await act(async () => {
        void router.fetch("panel", "root", "/api/companies");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(router.state.fetchers.get("panel")?.state).toBe("loading");
    };
    /** Give the browser its idle turns. */
    const settle = () =>
      act(() => {
        for (const callback of idle.splice(0)) callback();
      });
    return { idle, router, answer, startRead, settle };
  }

  it("asks for nothing while a part's read is out, and reads once it is back and the browser is idle", async () => {
    const { idle, answer, startRead, settle } = mountWithReads("interactive");
    await startRead();
    act(() => void window.dispatchEvent(new Event("load")));
    expect(idle).toHaveLength(0);
    expect(fetched).toEqual([]);

    await answer();
    expect(idle).toHaveLength(1);
    expect(fetched).toEqual([]);
    settle();
    expect(hrefs()).toEqual(EXPECTED);
  });

  it("asks for nothing while a move is out, and reads once it has landed and the browser is idle", async () => {
    const { idle, router, answer, settle } = mountWithReads("interactive");
    await act(async () => {
      void router.navigate("/jobs");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(router.state.navigation.state).toBe("loading");
    act(() => void window.dispatchEvent(new Event("load")));
    expect(idle).toHaveLength(0);
    expect(fetched).toEqual([]);

    await answer();
    expect(router.state.location.pathname).toBe("/jobs");
    expect(idle).toHaveLength(1);
    expect(fetched).toEqual([]);
    settle();
    expect(hrefs()).toEqual(EXPECTED);
  });

  it("holds the read-ahead when a read starts after the idle turn was asked for, until that read is back", async () => {
    const { idle, answer, startRead, settle } = mountWithReads("complete");
    expect(idle).toHaveLength(1);
    await startRead();
    settle();
    expect(fetched).toEqual([]);
    expect(idle).toHaveLength(0);

    await answer();
    expect(idle).toHaveLength(1);
    settle();
    expect(hrefs()).toEqual(EXPECTED);
  });

  it("asks for nothing while the page is read again, and reads once the re-read is back", async () => {
    const { idle, router, answer, settle } = mountWithReads("interactive");
    await act(async () => {
      void router.navigate("/jobs");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await answer();
    expect(router.state.location.pathname).toBe("/jobs");
    await act(async () => {
      void router.revalidate();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(router.state.revalidation).toBe("loading");
    act(() => void window.dispatchEvent(new Event("load")));
    expect(idle).toHaveLength(0);
    expect(fetched).toEqual([]);

    await answer();
    expect(idle).toHaveLength(1);
    settle();
    expect(hrefs()).toEqual(EXPECTED);
  });

  const PAGELESS = ["/assets/api-companies.js"];

  it("reads only the routes without a page on a document outside both roles", () => {
    const { settle } = mountRoles("/signin");
    settle();
    expect(hrefs()).toEqual(PAGELESS);
  });

  it("reads the role's routes too on a document opened inside it, the small set first", () => {
    const { settle } = mountRoles("/org");
    expect(fetched).toEqual([]);
    settle();
    expect(fetched[0]?.href).toBe("/assets/api-companies.js");
    expect(hrefs()).toEqual([...PAGELESS, ...STAFF_FROM_HOME].sort());
    for (const request of fetched) expect(request.init).toEqual({ priority: "low" });
    expect(document.querySelectorAll('link[rel="modulepreload"]')).toHaveLength(0);
  });

  it("reads a role once, the first time the document shows a page of it", async () => {
    const { waiting, router, settle } = mountRoles("/signin");
    settle();
    expect(hrefs()).toEqual(PAGELESS);

    // Signing in moves into the role without a new document.
    await act(async () => {
      await router.navigate("/org");
    });
    expect(hrefs()).toEqual(PAGELESS);
    expect(waiting()).toHaveLength(1);
    settle();
    expect(hrefs()).toEqual([...PAGELESS, ...STAFF_FROM_HOME].sort());
    const afterStaff = fetched.length;

    await act(async () => {
      await router.navigate("/jobs");
    });
    expect(waiting()).toHaveLength(0);
    expect(fetched).toHaveLength(afterStaff);

    // The other role is read once as well, minus every file already asked for.
    await act(async () => {
      await router.navigate("/profile");
    });
    settle();
    const candidate = fetched.slice(afterStaff).map((request) => request.href);
    expect(candidate.sort()).toEqual(
      CANDIDATE_FROM_PROFILE.filter((href) => !STAFF_FROM_HOME.includes(href)),
    );
    const afterBoth = fetched.length;

    await act(async () => {
      await router.navigate("/org");
    });
    await act(async () => {
      await router.navigate("/search");
    });
    expect(waiting()).toHaveLength(0);
    expect(fetched).toHaveLength(afterBoth);
  });

  it("reads the role a page change brought on screen before the idle turn, in one go", async () => {
    const { waiting, router, settle } = mountRoles("/signin");
    // The first idle turn has not come when the person lands in the role.
    await act(async () => {
      await router.navigate("/org");
    });
    expect(fetched).toEqual([]);
    expect(waiting()).toHaveLength(1);
    settle();
    expect(fetched[0]?.href).toBe("/assets/api-companies.js");
    expect(hrefs()).toEqual([...PAGELESS, ...STAFF_FROM_HOME].sort());
  });

  it("takes `/` for the candidate role only while its loader says it draws the candidate home", async () => {
    const { router, settle } = mountRoles("/signin");
    settle();
    await act(async () => {
      await router.navigate("/home/landing");
    });
    settle();
    expect(hrefs()).toEqual(PAGELESS);

    await act(async () => {
      await router.navigate("/home/candidate");
    });
    settle();
    // Everything of the role but the home's own code, which the page on screen holds.
    expect(hrefs()).toEqual(
      [
        ...PAGELESS,
        "/assets/candidate-shell.js",
        "/assets/chunk-decide.js",
        "/assets/chunk-profile.js",
        "/assets/chunk-search.js",
        "/assets/chunk-shell.js",
        "/assets/decision-detail.js",
        "/assets/decisions.js",
        "/assets/profile.js",
        "/assets/search.js",
      ].sort(),
    );
  });

  it("reads a role once per document even when the root is mounted again", () => {
    const shared = roleManifest();
    const first = mountRoles("/org", shared);
    first.settle();
    const asked = fetched.length;
    act(() => root?.unmount());
    container?.remove();

    const second = mountRoles("/jobs", shared);
    expect(second.waiting()).toHaveLength(0);
    expect(fetched).toHaveLength(asked);
  });

  it("reads only the routes without a page for a browser that asks to save data", async () => {
    stubConnection({ saveData: true });
    const { waiting, router, settle } = mountRoles("/org");
    settle();
    expect(hrefs()).toEqual(PAGELESS);
    await act(async () => {
      await router.navigate("/profile");
    });
    expect(waiting()).toHaveLength(0);
    expect(hrefs()).toEqual(PAGELESS);
  });

  it("reads the role's routes when the browser does not ask to save data, whatever its line", () => {
    stubConnection({ saveData: false, effectiveType: "2g" });
    const { settle } = mountRoles("/org");
    settle();
    expect(hrefs()).toEqual([...PAGELESS, ...STAFF_FROM_HOME].sort());
  });

  it("reads the role's routes when the browser says nothing about its line", () => {
    stubConnection(undefined);
    const { settle } = mountRoles("/org");
    settle();
    expect(hrefs()).toEqual([...PAGELESS, ...STAFF_FROM_HOME].sort());
  });

  it("does nothing when a read of a role's file fails: no throw, no unhandled rejection, no log, no second request", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let asked = 0;
    answer = () => {
      asked += 1;
      if (asked % 3 === 0) return Promise.resolve(new Response("gone", { status: 404 }));
      return Promise.reject(new TypeError("Failed to fetch"));
    };
    const href = window.location.href;
    try {
      const { waiting, settle } = mountRoles("/org");
      settle();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(fetched).toHaveLength(PAGELESS.length + STAFF_FROM_HOME.length);
      expect(unhandled).toEqual([]);
      expect(error).not.toHaveBeenCalled();
      expect(waiting()).toHaveLength(0);
      expect(window.location.href).toBe(href);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
