// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  Outlet,
  RouterProvider,
  useFetcher,
  useRouteError,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RouteErrorContent } from "../components/shell/route-error";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { SendFailedBanner } from "../components/ui/send-failed-banner";
import { jaTestInstance } from "../i18n/test-instance";
import {
  clearLastSend,
  guardTransport,
  readLastSend,
  type TransportFailed,
} from "./transport-failure";
import {
  ForgetLeftSend,
  ForgetLostFaceSend,
  useLastVerdict,
  useSendFailed,
  useSendFailedInPlace,
} from "./use-send-failed";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let failing = true;
/** What a failing send throws; the fetch's own `TypeError` when unset. */
let thrown: unknown = null;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  failing = true;
  thrown = null;
  // The guard's store is module state: every case starts with no cut-off send;
  // each mount puts the document on the path its router starts from.
  clearLastSend();
  window.history.pushState({}, "", "/");
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A hand on the page with its own fetcher; `inPlace` shows its failure itself. */
function Hand({ id, inPlace = false }: { id: string; inPlace?: boolean }) {
  const fetcher = useFetcher();
  const shown = useSendFailedInPlace(inPlace ? fetcher.data : undefined);
  return (
    <>
      <button
        type="button"
        data-testid={id}
        onClick={() => fetcher.submit({ id }, { method: "post" })}
      />
      {shown ? <p data-testid={`${id}-in-place`} /> : null}
    </>
  );
}

function Face({ inPlace = false }: { inPlace?: boolean }) {
  const own = useFetcher();
  const verdict = useSendFailed(own.data);
  return (
    <>
      <output data-testid="verdict">{verdict ?? "none"}</output>
      <output data-testid="own-data">{JSON.stringify(own.data ?? null)}</output>
      <button type="button" data-testid="own" onClick={() => own.submit({}, { method: "post" })} />
      <Hand id="other" inPlace={inPlace} />
    </>
  );
}

async function mount(
  element: React.ReactNode,
  initial = "/page",
  // The root's resident beside every page; `false` is the app without it.
  resident = true,
): Promise<ReturnType<typeof createMemoryRouter>> {
  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            {resident ? <ForgetLeftSend /> : null}
            <Outlet />
          </>
        ),
        children: [
          {
            path: "/page",
            element,
            action: () =>
              guardTransport(async () => {
                if (failing) throw thrown ?? new TypeError("Failed to fetch");
                return { ok: true };
              }),
          },
          // A page with no Banner of its own: it never calls `useSendFailed`.
          { path: "/plain", element: <p data-testid="plain" /> },
          // Another page that carries the Banner.
          { path: "/second", element },
        ],
      },
    ],
    { initialEntries: [initial] },
  );
  window.history.pushState({}, "", initial);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<RouterProvider router={router} />));
  await flush();
  return router;
}

const click = async (id: string) => {
  await act(async () =>
    container.querySelector<HTMLButtonElement>(`[data-testid='${id}']`)?.click(),
  );
  await flush();
};
const verdict = () => container.querySelector("[data-testid='verdict']")?.textContent;
const ownData = () =>
  JSON.parse(container.querySelector("[data-testid='own-data']")?.textContent ?? "null");

describe("useSendFailed", () => {
  it("the face's own cut-off send is 'own'; a later settled answer clears it", async () => {
    await mount(<Face />);
    await click("own");
    expect(verdict()).toBe("own");
    failing = false;
    await click("own");
    expect(verdict()).toBe("none");
  });

  it("the face's own cut-off send is cleared by another hand's send that reaches a verdict, though the own answer stays", async () => {
    await mount(<Face />);
    await click("own");
    expect(verdict()).toBe("own");
    failing = false;
    await click("other");
    // The router keeps the idle fetcher's answer; the Banner reads the line.
    expect(ownData()).toEqual({ transportFailed: true });
    expect(verdict()).toBe("none");
  });

  it("another hand cut off after the face's own send is 'other': the pressed hand is the retry, not the rail's", async () => {
    await mount(<Face />);
    await click("own");
    expect(verdict()).toBe("own");
    await click("other");
    expect(ownData()).toEqual({ transportFailed: true });
    expect(verdict()).toBe("other");
  });

  it("the face's own send cut off again stays 'own'", async () => {
    await mount(<Face />);
    await click("own");
    expect(verdict()).toBe("own");
    await click("own");
    expect(verdict()).toBe("own");
  });

  it("another hand's unread cut-off send is 'other'", async () => {
    await mount(<Face />);
    await click("other");
    expect(verdict()).toBe("other");
  });

  it("a hand that shows its failure in place leaves the page's Banner out — one Banner per failure", async () => {
    await mount(<Face inPlace />);
    await click("other");
    expect(container.querySelector("[data-testid='other-in-place']")).not.toBeNull();
    expect(verdict()).toBe("none");
  });

  it("the next send that reaches a verdict clears another hand's failure", async () => {
    await mount(<Face />);
    await click("other");
    expect(verdict()).toBe("other");
    failing = false;
    await click("own");
    expect(verdict()).toBe("none");
  });

  it("a failure belongs to the document path it was cut off on: another path never reads it, and leaving forgets it", async () => {
    const router = await mount(<Face />);
    await click("other");
    expect(verdict()).toBe("other");
    // The document moves on (the browser router keeps window.location in step).
    window.history.pushState({}, "", "/elsewhere");
    await act(async () => router.navigate("/page?moved=1"));
    await flush();
    expect(verdict()).toBe("none");
    window.history.pushState({}, "", "/page");
    await act(async () => router.navigate("/page"));
    await flush();
    expect(verdict()).toBe("none");
  });

  /** The browser router moves the document's path with its own; the memory router leaves it to the test. */
  const move = async (router: Awaited<ReturnType<typeof mount>>, to: string) => {
    window.history.pushState({}, "", to);
    await act(async () => router.navigate(to));
    await flush();
  };

  it("leaving for a page with no Banner forgets the cut-off send on landing, so coming back says nothing of the earlier visit", async () => {
    const router = await mount(<Face />);
    await click("other");
    expect(verdict()).toBe("other");
    await move(router, "/plain");
    expect(container.querySelector("[data-testid='plain']")).not.toBeNull();
    expect(readLastSend()).toBeNull();
    await move(router, "/page");
    expect(verdict()).toBe("none");
  });

  it("the face's own cut-off send is forgotten the same way", async () => {
    const router = await mount(<Face />);
    await click("own");
    expect(verdict()).toBe("own");
    await move(router, "/plain");
    expect(readLastSend()).toBeNull();
    await move(router, "/page");
    expect(verdict()).toBe("none");
  });

  /**
   * The router pushes the path it lands on before the landed page is drawn,
   * so a Back that takes effect in between has the document on the left page
   * again when the landing is checked: only the router moves here.
   */
  const landWithTheDocumentBack = async (router: Awaited<ReturnType<typeof mount>>) => {
    await act(async () => router.navigate("/plain"));
    await flush();
    expect(window.location.pathname).toBe("/page");
    expect(container.querySelector("[data-testid='plain']")).not.toBeNull();
  };

  it("a landing the router names is leaving though the document is already back on the page: Back right after a link says nothing of the earlier visit", async () => {
    const router = await mount(<Face />);
    await click("other");
    expect(verdict()).toBe("other");
    await landWithTheDocumentBack(router);
    expect(readLastSend()).toBeNull();
    await move(router, "/page");
    expect(verdict()).toBe("none");
  });

  it("the face's own cut-off send is forgotten on such a landing too", async () => {
    const router = await mount(<Face />);
    await click("own");
    expect(verdict()).toBe("own");
    await landWithTheDocumentBack(router);
    expect(readLastSend()).toBeNull();
    await move(router, "/page");
    expect(verdict()).toBe("none");
  });

  it("a move that keeps the path is not leaving: a URL lens keeps the Banner, and the settings modal gives it back on closing", async () => {
    const router = await mount(<Face />);
    await click("other");
    await act(async () => router.navigate("/page?tab=x"));
    await flush();
    expect(verdict()).toBe("other");
    await act(async () => router.navigate("/page?settings=account"));
    await flush();
    expect(verdict()).toBe("none");
    expect(readLastSend()).not.toBeNull();
    await act(async () => router.navigate("/page"));
    await flush();
    expect(verdict()).toBe("other");
  });

  it("the forgetting is the root's resident alone: without it the same walk brings the earlier visit's failure back", async () => {
    const router = await mount(<Face />, "/page", false);
    await click("other");
    await move(router, "/plain");
    expect(readLastSend()).not.toBeNull();
    await move(router, "/page");
    expect(verdict()).toBe("other");
  });

  it("a face only reads: landing on another page that carries the Banner shows nothing there and, without the resident, forgets nothing", async () => {
    const router = await mount(<Face />, "/page", false);
    await click("other");
    await move(router, "/second");
    expect(verdict()).toBe("none");
    expect(readLastSend()).not.toBeNull();
  });

  it("while the settings modal is open the page behind says nothing of other hands", async () => {
    await mount(<Face />, "/page?settings=account");
    await click("other");
    expect(verdict()).toBe("none");
  });
});

describe("the face's one Banner on a send refused for its size", () => {
  const TOO_LARGE =
    "送った内容が大きすぎて受け付けられませんでした。内容を減らして、もう一度お試しください。";
  const SEND_FAILED = "送れませんでした。通信を確認して、もう一度お試しください。";

  /** A face as the routes write it: no branch on the answer's kind. */
  function BannerFace() {
    const own = useFetcher();
    const verdict = useSendFailed(own.data);
    return (
      <I18nextProvider i18n={jaTestInstance()}>
        {verdict !== null ? (
          <SendFailedBanner
            retry={verdict === "own" ? { send: () => true, busy: false } : undefined}
          />
        ) : null}
        <output data-testid="verdict">{verdict ?? "none"}</output>
        <button
          type="button"
          data-testid="own"
          onClick={() => own.submit({}, { method: "post" })}
        />
        <Hand id="other" />
      </I18nextProvider>
    );
  }
  const banner = () => container.querySelector("[data-testid='send-failed']");
  const retry = () => container.querySelector("[data-testid='send-failed-retry']");

  it("'own': the size sentence, no retry though the face passes one; the next verdict clears it", async () => {
    thrown = await thrownRouteError(null, { status: 413 });
    await mount(<BannerFace />);
    await click("own");
    expect(verdict()).toBe("own");
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toBe(TOO_LARGE);
    expect(retry()).toBeNull();
    // Refused again: the same sentence, still no hand.
    await click("own");
    expect(banner()?.textContent).toBe(TOO_LARGE);
    expect(retry()).toBeNull();
    failing = false;
    await click("own");
    expect(banner()).toBeNull();
  });

  it("'other': another hand's refusal is said with the size sentence, and a later cut-off send turns it back", async () => {
    thrown = await thrownRouteError(null, { status: 413 });
    await mount(<BannerFace />);
    await click("other");
    expect(verdict()).toBe("other");
    expect(banner()?.textContent).toBe(TOO_LARGE);
    expect(retry()).toBeNull();
    // The line drops on the face's own send: the Banner speaks of that one.
    thrown = null;
    await click("own");
    expect(verdict()).toBe("own");
    expect(banner()?.textContent).toContain(SEND_FAILED);
    expect(retry()).not.toBeNull();
  });

  it("leaving for a page with no Banner forgets a refused send too", async () => {
    thrown = await thrownRouteError(null, { status: 413 });
    const router = await mount(<BannerFace />);
    await click("other");
    expect(banner()?.textContent).toBe(TOO_LARGE);
    window.history.pushState({}, "", "/plain");
    await act(async () => router.navigate("/plain"));
    await flush();
    expect(readLastSend()).toBeNull();
    window.history.pushState({}, "", "/page");
    await act(async () => router.navigate("/page"));
    await flush();
    expect(banner()).toBeNull();
  });

  it("leaving the page forgets it, and under the settings modal the face says nothing", async () => {
    thrown = await thrownRouteError(null, { status: 413 });
    const router = await mount(<BannerFace />);
    await click("other");
    expect(banner()?.textContent).toBe(TOO_LARGE);
    window.history.pushState({}, "", "/elsewhere");
    await act(async () => router.navigate("/page?moved=1"));
    await flush();
    expect(banner()).toBeNull();
    act(() => root.unmount());
    container.remove();
    await mount(<BannerFace />, "/page?settings=account");
    await click("other");
    expect(banner()).toBeNull();
  });
});

/**
 * The page lost to an error screen on its own path (D-248): the read
 * of the same page fails, the route's boundary takes the face's place, and
 * the face mounted afresh once the read comes back says nothing of the send
 * cut off before. The boundary is the app's shared content unless a case
 * passes its own.
 */
describe("a page lost to its route's error screen forgets its cut-off send", () => {
  let loadFailing = false;
  afterEach(() => {
    loadFailing = false;
  });

  function SharedScreen() {
    return <RouteErrorContent error={useRouteError()} />;
  }

  async function mountLosable(ErrorBoundary: React.ComponentType = SharedScreen) {
    const router = createMemoryRouter(
      [
        {
          element: (
            <>
              <ForgetLeftSend />
              <Outlet />
            </>
          ),
          children: [
            {
              path: "/page",
              element: <Face />,
              ErrorBoundary,
              loader: () => {
                if (loadFailing) throw data(null, { status: 503 });
                return null;
              },
              action: () =>
                guardTransport(async () => {
                  if (failing) throw thrown ?? new TypeError("Failed to fetch");
                  return { ok: true };
                }),
            },
          ],
        },
      ],
      { initialEntries: ["/page"] },
    );
    window.history.pushState({}, "", "/page");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <RouterProvider router={router} />
        </I18nextProvider>,
      ),
    );
    await flush();
    return router;
  }

  /** The same page asked for again, as its own nav item or the menu's door asks. */
  const samePage = async (router: Awaited<ReturnType<typeof mountLosable>>) => {
    await act(async () => router.navigate("/page"));
    await flush();
  };
  const lose = async (router: Awaited<ReturnType<typeof mountLosable>>) => {
    loadFailing = true;
    await samePage(router);
    expect(verdict()).toBeUndefined();
  };
  const recover = async (router: Awaited<ReturnType<typeof mountLosable>>) => {
    loadFailing = false;
    await samePage(router);
  };

  it("another hand's cut-off send is forgotten when the screen comes up, and the face mounted afresh says nothing", async () => {
    const router = await mountLosable();
    await click("other");
    expect(verdict()).toBe("other");
    await lose(router);
    expect(container.textContent).toContain("ページを読み込めませんでした");
    expect(readLastSend()).toBeNull();
    await recover(router);
    expect(verdict()).toBe("none");
  });

  it("the face's own cut-off send is forgotten the same way", async () => {
    const router = await mountLosable();
    await click("own");
    expect(verdict()).toBe("own");
    await lose(router);
    expect(readLastSend()).toBeNull();
    await recover(router);
    expect(verdict()).toBe("none");
  });

  it("a send refused for its size is forgotten the same way", async () => {
    thrown = await thrownRouteError(null, { status: 413 });
    const router = await mountLosable();
    await click("other");
    expect(verdict()).toBe("other");
    await lose(router);
    expect(readLastSend()).toBeNull();
    await recover(router);
    expect(verdict()).toBe("none");
  });

  it("a send still in the air when the screen came up, cut off under it, leaves nothing behind", async () => {
    const router = await mountLosable();
    await lose(router);
    await act(async () => {
      await guardTransport(async () => {
        throw new TypeError("Failed to fetch");
      });
    });
    expect(readLastSend()).toBeNull();
    await recover(router);
    expect(verdict()).toBe("none");
  });

  it("the forgetting is the screen's resident alone: a boundary without it brings the failure back with no hand", async () => {
    const router = await mountLosable(() => <p data-testid="bare-screen" />);
    await click("other");
    await lose(router);
    expect(container.querySelector("[data-testid='bare-screen']")).not.toBeNull();
    expect(readLastSend()).not.toBeNull();
    await recover(router);
    expect(verdict()).toBe("other");
  });

  it("a bare boundary that carries the resident forgets too — the resident, not the shared content, is what forgets", async () => {
    const router = await mountLosable(() => <ForgetLostFaceSend />);
    await click("other");
    await lose(router);
    expect(readLastSend()).toBeNull();
    await recover(router);
    expect(verdict()).toBe("none");
  });

  it("every screen the shared content draws forgets: a failed load, the boundary's 404 and 403, and a thrown non-route error", async () => {
    const screens: unknown[] = [
      await thrownRouteError(null, { status: 500 }),
      await thrownRouteError(null, { status: 404 }),
      await thrownRouteError("You cannot access this page.", { status: 403 }),
      new Error("render failed"),
    ];
    for (const [index, error] of screens.entries()) {
      // One screen at a time; the last stays up for the shared `afterEach` to take down.
      if (index > 0) {
        act(() => root.unmount());
        container.remove();
      }
      await guardTransport(async () => {
        throw new TypeError("Failed to fetch");
      });
      expect(readLastSend()).not.toBeNull();
      const router = createMemoryRouter(
        [{ path: "/", element: <RouteErrorContent error={error} /> }],
        { initialEntries: ["/"] },
      );
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      act(() =>
        root.render(
          <I18nextProvider i18n={jaTestInstance()}>
            <RouterProvider router={router} />
          </I18nextProvider>,
        ),
      );
      await flush();
      expect(readLastSend()).toBeNull();
    }
  });

  it("the same page asked for again and loaded keeps the face, its answer and the record", async () => {
    const router = await mountLosable();
    await click("own");
    expect(verdict()).toBe("own");
    await samePage(router);
    expect(verdict()).toBe("own");
    expect(ownData()).toEqual({ transportFailed: true });
    await click("other");
    await samePage(router);
    expect(verdict()).toBe("other");
  });
});

describe("useLastVerdict", () => {
  function Steps() {
    const fetcher = useFetcher<{ step: string } | TransportFailed>();
    const settled = useLastVerdict(fetcher.data);
    const [n, setN] = useState(0);
    return (
      <>
        <output data-testid="step">{settled?.step ?? "start"}</output>
        <button
          type="button"
          data-testid="send"
          onClick={() => {
            setN(n + 1);
            fetcher.submit({ n: String(n) }, { method: "post" });
          }}
        />
      </>
    );
  }

  it("keeps the step of the last answer that reached a verdict across a cut-off send", async () => {
    const router = createMemoryRouter(
      [
        {
          path: "/",
          element: <Steps />,
          action: async ({ request }) => {
            const n = Number((await request.formData()).get("n"));
            return guardTransport(async () => {
              if (n === 1) throw new TypeError("Failed to fetch");
              return { step: n === 0 ? "password" : "code" };
            });
          },
        },
      ],
      { initialEntries: ["/"] },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(<RouterProvider router={router} />));
    await flush();
    const step = () => container.querySelector("[data-testid='step']")?.textContent;
    await click("send");
    expect(step()).toBe("password");
    await click("send");
    expect(step()).toBe("password");
    await click("send");
    expect(step()).toBe("code");
  });
});
