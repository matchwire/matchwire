// @vitest-environment jsdom
import { testEeFragmentPoint, testEeLoadedFragmentPoint } from "@matchwire/edition/testing";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createRoutesStub, useLoaderData } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWebFragment } from "../edition-web-fragment.server";
import TestEeFragment from "../testing/edition-web-fragment-fixture";
import testEeFragmentLoad from "../testing/edition-web-fragment-load-fixture.server";
import { FragmentPoint, webFragmentData } from "./fragment-point";

/**
 * A point with a fragment renders it, and a point without one renders
 * nothing. The two tables stand in for the two builds: empty, as the files
 * themselves are, and holding the fake fragment, as a build pointed at a
 * module answers them.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const tables = vi.hoisted(() => ({
  components: {} as Record<string, unknown>,
  loads: {} as Record<string, unknown>,
}));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return tables.components;
  },
}));
vi.mock("../edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return tables.loads;
  },
  editionWebFragmentTexts: {},
}));

/** The tables of a build made without a module: the two files as they are. */
async function communityTables(): Promise<void> {
  const table = await vi.importActual<typeof import("../edition-web-fragment-table")>(
    "../edition-web-fragment-table",
  );
  const functions = await vi.importActual<
    typeof import("../edition-web-fragment-functions.server")
  >("../edition-web-fragment-functions.server");
  tables.components = table.editionWebFragmentComponents;
  tables.loads = functions.editionWebFragmentLoads;
}

/** The tables of a build whose module put the fake fragment at both test points. */
function fakeTables(): void {
  tables.components = {
    [testEeFragmentPoint.id]: TestEeFragment,
    [testEeLoadedFragmentPoint.id]: TestEeFragment,
  };
  tables.loads = { [testEeLoadedFragmentPoint.id]: testEeFragmentLoad };
}

let container: HTMLElement | undefined;
let root: Root | undefined;

function renderInParent(element: ReactElement): HTMLElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<div data-testid="parent">{element}</div>);
  });
  const parent = container.querySelector<HTMLElement>("[data-testid='parent']");
  if (parent === null) throw new Error("the parent was not rendered");
  return parent;
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  container = undefined;
  root = undefined;
});

describe("FragmentPoint at a point that does not load", () => {
  it("renders the fragment with the props the page handed over", () => {
    fakeTables();
    const parent = renderInParent(<FragmentPoint point={testEeFragmentPoint} label="hello" />);
    const fragment = parent.querySelector("[data-testid='test-ee-fragment']");
    expect(fragment?.textContent).toBe("hello");
    expect(fragment?.hasAttribute("data-count")).toBe(false);
  });

  it("adds no element of its own: the fragment's root is the parent's only child", () => {
    fakeTables();
    const parent = renderInParent(<FragmentPoint point={testEeFragmentPoint} label="hello" />);
    expect(parent.childNodes).toHaveLength(1);
    expect(parent.firstElementChild?.getAttribute("data-testid")).toBe("test-ee-fragment");
  });

  it("does not hand the point itself to the fragment", () => {
    const received: object[] = [];
    tables.components = {
      [testEeFragmentPoint.id]: (props: object) => {
        received.push(props);
        return null;
      },
    };
    renderInParent(<FragmentPoint point={testEeFragmentPoint} label="hello" />);
    expect(received.at(-1)).toStrictEqual({ label: "hello" });
  });

  it("renders nothing in a build without a module: the parent has no child", async () => {
    await communityTables();
    const parent = renderInParent(<FragmentPoint point={testEeFragmentPoint} label="hello" />);
    expect(parent.childNodes).toHaveLength(0);
  });

  it("renders nothing at a point the module left empty", () => {
    tables.components = { [testEeLoadedFragmentPoint.id]: TestEeFragment };
    const parent = renderInParent(<FragmentPoint point={testEeFragmentPoint} label="hello" />);
    expect(parent.childNodes).toHaveLength(0);
  });
});

describe("FragmentPoint at a point that loads", () => {
  it("renders the fragment with the props and the data", () => {
    fakeTables();
    const parent = renderInParent(
      <FragmentPoint point={testEeLoadedFragmentPoint} label="hello" data={{ count: 3 }} />,
    );
    expect(parent.childNodes).toHaveLength(1);
    const fragment = parent.querySelector("[data-testid='test-ee-fragment']");
    expect(fragment?.textContent).toBe("hello");
    expect(fragment?.getAttribute("data-count")).toBe("3");
  });

  it("renders nothing without data, though the fragment is there", () => {
    fakeTables();
    const parent = renderInParent(
      <FragmentPoint point={testEeLoadedFragmentPoint} label="hello" data={undefined} />,
    );
    expect(parent.childNodes).toHaveLength(0);
  });

  it("renders nothing in a build without a module, data or not", async () => {
    await communityTables();
    const parent = renderInParent(
      <FragmentPoint point={testEeLoadedFragmentPoint} label="hello" data={{ count: 3 }} />,
    );
    expect(parent.childNodes).toHaveLength(0);
  });
});

describe("what a page must hand a point is held by the point's types", () => {
  it("refuses a missing prop, missing data, and data at a point that does not load", () => {
    fakeTables();
    const elements = [
      // @ts-expect-error — the point declares `label`.
      <FragmentPoint key="a" point={testEeFragmentPoint} />,
      // @ts-expect-error — a point that loads is handed `data`, be it `undefined`.
      <FragmentPoint key="b" point={testEeLoadedFragmentPoint} label="hello" />,
      // @ts-expect-error — the point declares `count` as a number.
      <FragmentPoint
        key="c"
        point={testEeLoadedFragmentPoint}
        label="hello"
        data={{ count: "3" }}
      />,
      // @ts-expect-error — a point that does not load takes no `data`.
      <FragmentPoint key="d" point={testEeFragmentPoint} label="hello" data={{ count: 3 }} />,
    ];
    expect(elements).toHaveLength(4);
  });
});

describe("webFragmentData", () => {
  it("answers the data under the point's id, and nothing for route data without that key", () => {
    const data = { count: 3 };
    expect(
      webFragmentData(testEeLoadedFragmentPoint, { own: 1, "test-ee.loaded-fragment": data }),
    ).toBe(data);
    expect(webFragmentData(testEeLoadedFragmentPoint, { own: 1 })).toBeUndefined();
    expect(webFragmentData(testEeLoadedFragmentPoint, {})).toBeUndefined();
  });

  it.each([undefined, null, "test-ee.loaded-fragment", 7])(
    "answers nothing for route data that is %j",
    (routeData) => {
      expect(webFragmentData(testEeLoadedFragmentPoint, routeData)).toBeUndefined();
    },
  );

  it("does not read a key the route data only inherits", () => {
    const inherited = Object.create({ "test-ee.loaded-fragment": { count: 3 } }) as object;
    expect(webFragmentData(testEeLoadedFragmentPoint, inherited)).toBeUndefined();
  });
});

describe("a page whose loader loads a point", () => {
  let seen: unknown;

  /** A page with one value of its own, a loaded point, and a sentinel after it. */
  async function renderPage(): Promise<HTMLElement> {
    const Stub = createRoutesStub([
      {
        path: "/",
        HydrateFallback: () => null,
        loader: async () => ({
          own: "page",
          ...(await loadWebFragment(testEeLoadedFragmentPoint, { seed: 2 })),
        }),
        Component: () => {
          const routeData = useLoaderData<object>();
          seen = routeData;
          return (
            <div data-testid="page">
              <FragmentPoint
                point={testEeLoadedFragmentPoint}
                label="hello"
                data={webFragmentData(testEeLoadedFragmentPoint, routeData)}
              />
            </div>
          );
        },
      },
    ]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(<Stub initialEntries={["/"]} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const page = container.querySelector<HTMLElement>("[data-testid='page']");
    if (page === null) throw new Error("the page was not rendered");
    return page;
  }

  it("with a fragment: the route data has the point's key, and the fragment shows its data", async () => {
    fakeTables();
    const page = await renderPage();
    expect(seen).toStrictEqual({ own: "page", "test-ee.loaded-fragment": { count: 3 } });
    expect(page.childNodes).toHaveLength(1);
    expect(page.firstElementChild?.getAttribute("data-count")).toBe("3");
  });

  it("in a build without a module: the route data has no key for the point, and nothing shows", async () => {
    await communityTables();
    const page = await renderPage();
    expect(seen).toStrictEqual({ own: "page" });
    expect(page.childNodes).toHaveLength(0);
  });
});
