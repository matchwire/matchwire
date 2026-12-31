import * as Sentry from "@sentry/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createI18nInstance } from "../../i18n/instance";
import { jaTestInstance } from "../../i18n/test-instance";
import { linkClassesInside, QUIET_EXIT_BOX } from "../../testing/tag-classes";
import { ErrorFace, RouteErrorContent, shellErrorTitle } from "./route-error";
import { thrownRouteError } from "./route-error-test-fixture";

vi.mock("@sentry/react-router", () => ({ captureException: vi.fn() }));

/** The reload hand's copy and the load-failure sentence, as the ja catalog spells them. */
const RELOAD = "もう一度読み込む";
const LOAD_FAILED = "ページを読み込めませんでした。通信を確認して、もう一度お試しください。";

// The Home Link requires router context; `path` is where the face is shown
// (the reload hand's target).
function renderContent(
  error: unknown,
  options: { i18n?: ReturnType<typeof jaTestInstance>; path?: string } = {},
): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={options.i18n ?? jaTestInstance()}>
      <MemoryRouter initialEntries={[options.path ?? "/"]}>
        <RouteErrorContent error={error} />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

/** Empty catalog matching the real root-loader failure path in `provider.tsx`. */
function emptyCatalogInstance() {
  return createI18nInstance({ lng: "en", resources: {} });
}

beforeEach(() => {
  vi.mocked(Sentry.captureException).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("RouteErrorContent", () => {
  it("prioritizes localized error.data strings on 404", async () => {
    const error = await thrownRouteError("Job not found (test)", { status: 404 });
    const html = renderContent(error);
    expect(html).toContain("Job not found (test)");
    expect(html).toMatch(/<h1[^>]*>ページが見つかりません<\/h1>/);
    expect(html).not.toContain("The requested page could not be found.");
  });

  it("shows error.data strings on 400 as well", async () => {
    const error = await thrownRouteError("Invalid search criteria (test)", { status: 400 });
    const html = renderContent(error);
    expect(html).toContain("Invalid search criteria (test)");
  });

  it("falls back to notFound for non-string 404 data", async () => {
    const error = await thrownRouteError({ reason: "x" }, { status: 404 });
    const html = renderContent(error);
    expect(html).toContain("お探しのページは見つかりませんでした。");
    expect(html).toMatch(/<h1[^>]*>ページが見つかりません<\/h1>/);
    expect(html).not.toContain(">404<");
  });

  it("falls back to generic error copy without retry for other non-string 4xx responses", async () => {
    const error = await thrownRouteError({ reason: "x" }, { status: 400 });
    const html = renderContent(error, { path: "/search?q=1" });
    expect(html).toContain("エラー");
    expect(html).toContain("予期しないエラーが発生しました。");
    expect(html).not.toContain(RELOAD);
  });

  it("shows a load failure below the error heading on 5xx route responses", async () => {
    const error = await thrownRouteError(null, { status: 500 });
    const html = renderContent(error);
    expect(html).toContain("エラー");
    expect(html).toContain(LOAD_FAILED);
    expect(html).not.toContain("予期しないエラーが発生しました。");
  });

  it("uses load failure copy instead of displaying raw 5xx response strings", async () => {
    const error = await thrownRouteError("<html>Application failed to respond</html>", {
      status: 502,
    });
    const html = renderContent(error);
    expect(html).toContain(LOAD_FAILED);
    expect(html).not.toContain("Application failed to respond");
  });

  it("reports non-route errors to Sentry once and shows a load failure", () => {
    const html = renderContent(new Error("boom"));
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(html).toContain(LOAD_FAILED);
  });

  it("offers full document reload at the current path and query alongside Home for 5xx and non-route errors", async () => {
    const serverError = await thrownRouteError(null, { status: 500 });
    for (const error of [serverError, new Error("boom")]) {
      const html = renderContent(error, { path: "/report?w=m3" });
      // The reload is a document navigation: no client-side handler, so the
      // anchor's `href` alone carries it (JS or not).
      expect(html).toMatch(new RegExp(`<a [^>]*href="/report\\?w=m3"[^>]*>${RELOAD}</a>`));
      expect(html).toContain("ホームへ戻る");
      expect(html).toContain('href="/"');
      expect(html.indexOf(RELOAD)).toBeLessThan(html.indexOf("ホームへ戻る"));
    }
  });

  it("omits reload on 404 and 400 responses", async () => {
    const notFound = await thrownRouteError("Not found", { status: 404 });
    const badRequest = await thrownRouteError("Invalid search criteria", { status: 400 });
    for (const error of [notFound, badRequest]) {
      const html = renderContent(error, { path: "/report?w=m3" });
      expect(html).not.toContain(RELOAD);
      expect(html).not.toContain('href="/report?w=m3"');
      expect(html).toContain("ホームへ戻る");
    }
  });

  it("shows access denial, guidance on whom to ask and Home without retry on 403", async () => {
    const error = await thrownRouteError("Reviewers cannot open this (test)", { status: 403 });
    const html = renderContent(error, { path: "/jobs" });
    expect(html).toMatch(/<h1[^>]*>権限がありません<\/h1>/);
    expect(html).toContain("Reviewers cannot open this (test)");
    expect(html).toContain("開く必要がある場合は、組織の管理者に依頼してください。");
    expect(html.indexOf("評価者の権限では開けません")).toBeLessThan(
      html.indexOf("開く必要がある場合は"),
    );
    expect(html).toContain("ホームへ戻る");
    expect(html).not.toContain(RELOAD);
    // Only the 403 says who to ask: a 404 has nobody to ask.
    const notFound = renderContent(await thrownRouteError("Not found", { status: 404 }));
    expect(notFound).not.toContain("組織の管理者に依頼");
  });

  it("uses English defaultValue for 403 without exposing missing catalog keys", async () => {
    const error = await thrownRouteError({}, { status: 403 });
    const html = renderContent(error, { i18n: emptyCatalogInstance() });
    expect(html).toContain("No access");
    expect(html).toContain("If you need to open it, ask your organization&#x27;s admin.");
    expect(html).not.toContain("forbidden.title");
    expect(html).not.toContain("forbidden.askAdmin");
  });

  it("skips Sentry for 4xx route responses", async () => {
    const error = await thrownRouteError("Not found", { status: 404 });
    renderContent(error);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("uses English fallback text without leaking keys for an empty catalog", async () => {
    const notFound = await thrownRouteError({}, { status: 404 });
    const notFoundHtml = renderContent(notFound, { i18n: emptyCatalogInstance() });
    expect(notFoundHtml).toContain("Page not found");
    expect(notFoundHtml).toContain("The requested page could not be found.");
    expect(notFoundHtml).not.toContain("notFound.message");
    expect(notFoundHtml).not.toContain("notFound.title");

    const genericHtml = renderContent(new Error("boom"), { i18n: emptyCatalogInstance() });
    expect(genericHtml).toContain("Error");
    expect(genericHtml).toContain(
      "The page could not be loaded. Check your connection and try again.",
    );
    expect(genericHtml).toContain(">Reload</a>");
    expect(genericHtml).not.toContain("error.title");
    expect(genericHtml).not.toContain("error.loadFailed");
    expect(genericHtml).not.toContain("error.reload");

    const badRequest = await thrownRouteError({}, { status: 400 });
    const badRequestHtml = renderContent(badRequest, { i18n: emptyCatalogInstance() });
    expect(badRequestHtml).toContain("An unexpected error occurred.");
    expect(badRequestHtml).not.toContain("error.message");
  });

  it("prioritizes error.data strings even with an empty catalog", async () => {
    const error = await thrownRouteError("Server-confirmed text", { status: 404 });
    const html = renderContent(error, { i18n: emptyCatalogInstance() });
    expect(html).toContain("Server-confirmed text");
  });

  it("shows non-route error stacks only in development", () => {
    const error = new Error("boom");
    error.stack = "Error: boom\n    at explode (app/routes/report.tsx:1:1)";

    vi.stubEnv("DEV", false);
    const production = renderContent(error);
    expect(production).not.toContain("<pre");
    expect(production).not.toContain("boom");
    expect(production).not.toContain("explode");

    vi.stubEnv("DEV", true);
    const development = renderContent(error);
    expect(development).toContain("<pre");
    expect(development).toContain("explode (app/routes/report.tsx:1:1)");
  });

  it("uses homeHref for the return link and defaults to /", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <MemoryRouter initialEntries={["/org/members"]}>
          <RouteErrorContent error={new Error("boom")} homeHref="/org" />
        </MemoryRouter>
      </I18nextProvider>,
    );
    expect(html).toContain('href="/org"');
    expect(html).toContain('href="/org/members"');
    expect(html).not.toContain('href="/"');
  });

  it("uses English defaultValue for the Home link with an empty catalog", async () => {
    const error = await thrownRouteError({}, { status: 404 });
    const html = renderContent(error, { i18n: emptyCatalogInstance() });
    expect(html).toContain('href="/"');
    expect(html).toContain("Back to home");
    expect(html).not.toContain("error.backHome");
  });

  it("styles errors with design tokens", async () => {
    const error = await thrownRouteError("Not found", { status: 404 });
    const html = renderContent(error);
    expect(html).toContain('<main class="');
    expect(html).toContain("text-page");
    expect(html).toContain("text-fg");
    expect(html).toContain("text-body");
    expect(html).toContain("text-fg-muted");
    expect(html).not.toContain("<main><h1>");
  });
});

describe("ErrorFace return link bounds", () => {
  /** The face under a test id, so the reader finds its links and an undrawn face reads as none. */
  function renderFace(props: {
    links: readonly { to: string; label: string; testId?: string }[];
    reload?: { to: string; label: string };
  }): string {
    return renderToStaticMarkup(
      <MemoryRouter initialEntries={["/"]}>
        <ErrorFace heading="Heading" message="Text" testId="face" {...props} />
      </MemoryRouter>,
    );
  }

  /** A way back keeps the neutral face and wears the box; it is never the wire-coloured link. */
  function expectQuietExit(classes: readonly string[] | undefined, at: string) {
    expect(classes, at).toBeDefined();
    for (const token of QUIET_EXIT_BOX) expect(classes, at).toContain(token);
    for (const token of ["text-meta", "hover:text-fg", "rounded-input"]) {
      expect(classes, at).toContain(token);
    }
    expect(classes, at).not.toContain("inline-link");
  }

  it("keeps the single neutral link free of inline-link styling with a 44px coarse target", () => {
    const links = linkClassesInside(
      renderFace({ links: [{ to: "/org", label: "Back home" }] }),
      "face",
      "main",
    );
    expect(links).toHaveLength(1);
    expectQuietExit(links[0], "home");
  });

  it("gives both links identical targets on the missing candidate view", () => {
    const markup = renderFace({
      links: [
        { to: "/candidates", label: "Back to candidates", testId: "back-to-candidates" },
        { to: "/org", label: "Back home" },
      ],
    });
    const links = linkClassesInside(markup, "face", "main");
    expect(links).toHaveLength(2);
    expectQuietExit(links[0], "back");
    expectQuietExit(links[1], "home");
    expect(markup.indexOf("Back to candidates")).toBeLessThan(markup.indexOf("Back home"));
  });

  it("preserves return link bounds beside a button-styled reload action without underlining on 5xx", () => {
    const links = linkClassesInside(
      renderFace({
        links: [{ to: "/org", label: "Back home" }],
        reload: { to: "/report", label: "Reload" },
      }),
      "face",
      "main",
    );
    expect(links).toHaveLength(2);
    expect(links[0]).toContain("coarse-hit-height");
    expect(links[0]).not.toContain("underline");
    expect(links[0]).not.toContain("text-fg-muted");
    expectQuietExit(links[1], "home");
  });

  it("applies the same bounds to the Home link on a boundary 404 response", async () => {
    const html = renderContent(await thrownRouteError("Not found", { status: 404 }));
    const anchors = (html.match(/<a [^>]*>/g) ?? []).map(
      (tag) => /class="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? [],
    );
    expect(anchors).toHaveLength(1);
    expectQuietExit(anchors[0], "boundary home");
  });
});

describe("shellErrorTitle", () => {
  const titles = { notFound: "NF", forbidden: "FB", failed: "ER" };

  it("maps a thrown 404 and 403 to the faces that name themselves", async () => {
    expect(shellErrorTitle(await thrownRouteError("x", { status: 404 }), titles)).toBe("NF");
    expect(shellErrorTitle(await thrownRouteError("x", { status: 403 }), titles)).toBe("FB");
  });

  it("maps every other status and a non-route error to the failure title", async () => {
    expect(shellErrorTitle(await thrownRouteError(null, { status: 500 }), titles)).toBe("ER");
    expect(shellErrorTitle(await thrownRouteError("x", { status: 400 }), titles)).toBe("ER");
    expect(shellErrorTitle(new Error("boom"), titles)).toBe("ER");
    expect(shellErrorTitle(undefined, titles)).toBe("ER");
  });
});
