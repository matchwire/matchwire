import { createMemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  catalogIsWhole,
  clientInstance,
  ensureWholeCatalog,
  REST_CATALOG_TIMEOUT_MS,
  wholeCatalogBeforeLeavingEntrance,
} from "./client-catalog";
import { REST_NAMESPACES } from "./entrance";
import type { ResourceBundle } from "./instance";

const REST_HREF = "/api/i18n/ja/0123456789abcdef";

function entranceResources(): ResourceBundle {
  return {
    ja: { common: { hello: "やあ" }, auth: { title: "ログイン" } },
    en: { common: { hello: "Hello" }, auth: { title: "Log in" } },
  };
}

function restBody(): Record<string, Record<string, Record<string, string>>> {
  const namespaces = (word: string) =>
    Object.fromEntries(REST_NAMESPACES.map((namespace) => [namespace, { word }]));
  return { ja: namespaces("残り"), en: namespaces("rest") };
}

/** A new document: the loader's object is new, so the catalog starts over. */
function openDocument(tier: "entrance" | "full", restHref: string | null = REST_HREF) {
  return clientInstance({ locale: "ja", resources: entranceResources(), tier, restHref });
}

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("the browser's one instance", () => {
  it("answers the same loader data with the instance it holds, and a new document with a new one", () => {
    const resources = entranceResources();
    const options = { locale: "ja", resources, tier: "entrance", restHref: REST_HREF } as const;
    const first = clientInstance(options);
    expect(clientInstance(options)).toBe(first);
    expect(clientInstance({ ...options, resources: entranceResources() })).not.toBe(first);
  });

  it("a document served whole has nothing to fetch", async () => {
    openDocument("full", null);
    expect(catalogIsWhole()).toBe(true);
    expect(await ensureWholeCatalog()).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("bringing the rest in", () => {
  it("adds every rest namespace for the locale and en to the instance the page renders with", async () => {
    const instance = openDocument("entrance");
    expect(catalogIsWhole()).toBe(false);
    expect(instance.t("home:word")).toBe("word");
    fetchMock.mockResolvedValueOnce(answer(restBody()));

    expect(await ensureWholeCatalog()).toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(REST_HREF);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "same-origin" });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(catalogIsWhole()).toBe(true);
    for (const namespace of REST_NAMESPACES) {
      expect(instance.t(`${namespace}:word`)).toBe("残り");
      expect(instance.getFixedT("en")(`${namespace}:word`)).toBe("rest");
    }
    // The locale and the entrance's own words are untouched.
    expect(instance.language).toBe("ja");
    expect(instance.t("auth:title")).toBe("ログイン");
  });

  it("is one request however many wait, and none once the catalog is whole", async () => {
    openDocument("entrance");
    let release: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    const waiting = [ensureWholeCatalog(), ensureWholeCatalog(), ensureWholeCatalog()];
    release(answer(restBody()));
    expect(await Promise.all(waiting)).toEqual([true, true, true]);
    expect(await ensureWholeCatalog()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the request fails", () => Promise.reject(new TypeError("network"))],
    ["the name is from another build", () => Promise.resolve(answer("", 404))],
    ["the server fails", () => Promise.resolve(answer({}, 500))],
    ["the body is not JSON", () => Promise.resolve(new Response("<html>", { status: 200 }))],
    ["the body is empty", () => Promise.resolve(answer({}))],
    ["the body is a list", () => Promise.resolve(answer([]))],
    [
      "a locale is not one the product speaks",
      () => Promise.resolve(answer({ fr: restBody().en })),
    ],
    [
      "a namespace is missing",
      () => {
        const body = restBody();
        delete body.ja?.[REST_NAMESPACES[0] as string];
        return Promise.resolve(answer(body));
      },
    ],
    [
      "a namespace is not a catalog",
      () => {
        const body = restBody() as Record<string, Record<string, unknown>>;
        (body.en as Record<string, unknown>)[REST_NAMESPACES[0] as string] = "text";
        return Promise.resolve(answer(body));
      },
    ],
  ])(
    "when %s, the catalog stays as it was and the next call asks again",
    async (_label, respond) => {
      const instance = openDocument("entrance");
      fetchMock.mockImplementationOnce(respond);

      expect(await ensureWholeCatalog()).toBe(false);

      expect(catalogIsWhole()).toBe(false);
      expect(instance.hasResourceBundle("ja", "home")).toBe(false);
      expect(instance.hasResourceBundle("en", "home")).toBe(false);
      fetchMock.mockResolvedValueOnce(answer(restBody()));
      expect(await ensureWholeCatalog()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
});

describe("a rest that carries more than the core's namespaces", () => {
  /** The core's rest and one namespace this script has no list of. */
  function restWithOneMore(more: { ja: unknown; en: unknown }) {
    const body: Record<string, Record<string, unknown>> = restBody();
    (body.ja as Record<string, unknown>).testEeCatalog = more.ja;
    (body.en as Record<string, unknown>).testEeCatalog = more.en;
    return body;
  }

  it("adds the namespace for the locale and en, beside every core one", async () => {
    const instance = openDocument("entrance");
    expect(instance.t("testEeCatalog:word")).toBe("word");
    fetchMock.mockResolvedValueOnce(
      answer(
        restWithOneMore({ ja: { word: "test-ee word (ja)" }, en: { word: "test-ee word (en)" } }),
      ),
    );

    expect(await ensureWholeCatalog()).toBe(true);

    expect(catalogIsWhole()).toBe(true);
    expect(instance.t("testEeCatalog:word")).toBe("test-ee word (ja)");
    expect(instance.getFixedT("en")("testEeCatalog:word")).toBe("test-ee word (en)");
    for (const namespace of REST_NAMESPACES) {
      expect(instance.t(`${namespace}:word`)).toBe("残り");
      expect(instance.getFixedT("en")(`${namespace}:word`)).toBe("rest");
    }
    expect(instance.t("auth:title")).toBe("ログイン");
  });

  it("a key the locale lacks in that namespace falls back to en", async () => {
    const instance = openDocument("entrance");
    fetchMock.mockResolvedValueOnce(
      answer(restWithOneMore({ ja: {}, en: { word: "test-ee word (en)" } })),
    );
    expect(await ensureWholeCatalog()).toBe(true);
    expect(instance.t("testEeCatalog:word")).toBe("test-ee word (en)");
  });

  it.each([
    ["text", "test-ee word"],
    ["a list", [{ word: "test-ee word" }]],
    ["null", null],
    ["a number", 1],
  ])(
    "when that namespace is %s, the catalog stays as it was and the next call asks again",
    async (_label, content) => {
      const instance = openDocument("entrance");
      fetchMock.mockResolvedValueOnce(
        answer(restWithOneMore({ ja: { word: "test-ee word (ja)" }, en: content })),
      );

      expect(await ensureWholeCatalog()).toBe(false);

      expect(catalogIsWhole()).toBe(false);
      expect(instance.hasResourceBundle("ja", "testEeCatalog")).toBe(false);
      expect(instance.hasResourceBundle("ja", "home")).toBe(false);
      expect(instance.hasResourceBundle("en", "home")).toBe(false);
      fetchMock.mockResolvedValueOnce(answer(restBody()));
      expect(await ensureWholeCatalog()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("a rest namespace already holding a key is still taken in whole", async () => {
    const instance = openDocument("entrance");
    instance.addResource("ja", "home", "early", "test-ee early");
    fetchMock.mockResolvedValueOnce(answer(restBody()));
    expect(await ensureWholeCatalog()).toBe(true);
    expect(instance.t("home:word")).toBe("残り");
    expect(instance.t("home:early")).toBe("test-ee early");
  });

  it("a namespace the document brought stays as the document brought it", async () => {
    const instance = openDocument("entrance");
    const body: Record<string, Record<string, unknown>> = restBody();
    (body.ja as Record<string, unknown>).auth = { title: "test-ee title", more: "test-ee more" };
    (body.en as Record<string, unknown>).common = { hello: "test-ee hello" };
    fetchMock.mockResolvedValueOnce(answer(body));

    expect(await ensureWholeCatalog()).toBe(true);

    expect(instance.t("auth:title")).toBe("ログイン");
    expect(instance.t("auth:more")).toBe("more");
    expect(instance.getFixedT("en")("common:hello")).toBe("Hello");
    expect(instance.t("home:word")).toBe("残り");
  });
});

describe("an answer that never comes", () => {
  afterEach(() => vi.useRealTimers());

  it("counts as a failure once the wait is over, and the navigation is let through", async () => {
    vi.useFakeTimers();
    openDocument("entrance");
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal;
          signals.push(signal);
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const next = vi.fn(async () => "data");
    let settled: string | undefined;
    const through = wholeCatalogBeforeLeavingEntrance(
      { request: new Request("https://app.test/search") },
      next,
    ).then((value) => {
      settled = value;
    });

    await vi.advanceTimersByTimeAsync(REST_CATALOG_TIMEOUT_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await through;

    expect(settled).toBe("data");
    expect(signals[0]?.aborted).toBe(true);
    expect(catalogIsWhole()).toBe(false);
  });
});

describe("the root's client middleware", () => {
  const navigation = (path: string) => ({ request: new Request(`https://app.test${path}`) });

  it("a destination inside the entrance waits for nothing", async () => {
    openDocument("entrance");
    const next = vi.fn(async () => "data");
    expect(await wholeCatalogBeforeLeavingEntrance(navigation("/org/signup/verify"), next)).toBe(
      "data",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a destination outside asks for the rest beside its own data and returns after both", async () => {
    openDocument("entrance");
    const order: string[] = [];
    let release: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => {
      order.push("rest requested");
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    const next = vi.fn(async () => {
      order.push("data loaded");
      return "data";
    });

    let settled = false;
    const through = wholeCatalogBeforeLeavingEntrance(navigation("/search"), next).then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["rest requested", "data loaded"]);
    expect(settled).toBe(false);

    release(answer(restBody()));
    expect(await through).toBe("data");
    expect(catalogIsWhole()).toBe(true);
  });

  it("a failed request still lets the navigation through — the gate at render decides", async () => {
    openDocument("entrance");
    fetchMock.mockRejectedValueOnce(new TypeError("network"));
    const next = vi.fn(async () => "data");
    expect(await wholeCatalogBeforeLeavingEntrance(navigation("/"), next)).toBe("data");
    expect(catalogIsWhole()).toBe(false);
  });

  /**
   * The premise the tier stands on: the browser router runs a route's client middleware on a
   * navigation where no loader runs, and commits the destination only after the middleware returned —
   * including the part of it that runs after `next()`.
   */
  it("the router runs it on a navigation with no loader and commits after it returned", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const router = createMemoryRouter(
      [
        {
          id: "root",
          path: "/",
          shouldRevalidate: () => false,
          middleware: [
            async ({ request }, next) => {
              const { pathname } = new URL(request.url);
              order.push(`enter ${pathname}`);
              await next();
              if (pathname === "/outside") await gate;
              order.push(`leave ${pathname}`);
            },
          ],
          children: [
            { id: "entrance", path: "entrance" },
            { id: "outside", path: "outside" },
          ],
        },
      ],
      { initialEntries: ["/entrance"] },
    );
    router.initialize();
    await new Promise((resolve) => setTimeout(resolve, 0));
    order.length = 0;

    const navigating = router.navigate("/outside");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["enter /outside"]);
    expect(router.state.location.pathname).toBe("/entrance");
    expect(router.state.navigation.state).toBe("loading");

    release();
    await navigating;
    expect(order).toEqual(["enter /outside", "leave /outside"]);
    expect(router.state.location.pathname).toBe("/outside");
    router.dispose();
  });
});
