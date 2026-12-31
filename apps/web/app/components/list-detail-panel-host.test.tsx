// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, Link, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { byTestId } from "./kept-read.test-helper";
import { ListDetailPanel, type ListDetailPanelHost } from "./list-detail-panel";
import { CANDIDATE_PANEL_GRAMMAR, panelOpenHref } from "./panel-params";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SLOT_REF = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PERSON = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface FakeAnswer {
  realm: "candidate";
  view: { name: string } | null;
}

const fakeHost: ListDetailPanelHost = {
  grammar: CANDIDATE_PANEL_GRAMMAR,
  renderHeader: (_selection, data) => (
    <p data-testid="fake-header">
      {data === undefined ? "…" : ((data as FakeAnswer).view?.name ?? "×")}
    </p>
  ),
  renderBody: (selection, data, env) => (
    <div data-testid="fake-body">
      <span data-testid="fake-body-selection">
        {selection.kind === "decision" ? `${selection.decisionKind}:${selection.ref}` : "person"}
      </span>
      <span data-testid="fake-body-name">{(data as FakeAnswer).view?.name ?? "×"}</span>
      <button type="button" data-testid="fake-decide" onClick={env.onDecided}>
        decide
      </button>
    </div>
  ),
  referenceJobIdOf: () => null,
};

function Host() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  const rows = [`slot:${SLOT_REF}`];
  return (
    <main>
      <Link
        to={panelOpenHref(location.pathname, search, `slot:${SLOT_REF}`)}
        preventScrollReset
        data-testid="door-slot"
      >
        slot
      </Link>
      <ListDetailPanel accept={["decision"]} rows={{ decision: rows }} host={fakeHost} />
    </main>
  );
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

async function mount(initialEntry: string): Promise<void> {
  router = createMemoryRouter(
    [
      { path: "/decisions", Component: Host },
      {
        path: "/org/decisions/:kind/:ref",
        loader: ({ params }) =>
          ({
            realm: "candidate",
            view: params.ref === SLOT_REF ? { name: "Connection Co." } : null,
          }) satisfies FakeAnswer,
      },
    ],
    { initialEntries: [initialEntry] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe("injecting the host adapter", () => {
  it("parses with host rules and passes loader results to host header and body renderers", async () => {
    await mount("/decisions");
    await act(async () => {
      byTestId("door-slot")?.click();
    });
    expect(byTestId("list-detail-panel")).not.toBeNull();
    expect(byTestId("fake-header")?.textContent).toBe("Connection Co.");
    expect(byTestId("fake-body-selection")?.textContent).toBe(`slot:${SLOT_REF}`);
    expect(byTestId("fake-body-name")?.textContent).toBe("Connection Co.");
  });

  it("rejects bare UUIDs on candidate hosts while preserving other parameters", async () => {
    await mount(`/decisions?filter=all&panel=${PERSON}`);
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(new URLSearchParams(router.state.location.search).get("filter")).toBe("all");
  });

  it("closes the last panel and removes its parameter when the body calls env.onDecided", async () => {
    await mount(`/decisions?panel=slot:${SLOT_REF}`);
    expect(byTestId("fake-body")).not.toBeNull();
    await act(async () => {
      byTestId("fake-decide")?.click();
    });
    expect(byTestId("list-detail-panel")).toBeNull();
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBeNull();
  });
});
