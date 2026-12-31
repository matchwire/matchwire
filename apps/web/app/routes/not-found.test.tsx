import type { RouteConfigEntry } from "@react-router/dev/routes";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { matchRoutes, MemoryRouter, type RouteObject } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formContentTypeGate } from "../content-type-gate.server";
import { jaTestInstance } from "../i18n/test-instance";
import { coreRoutes as routes } from "../routes";
import NotFound, { action, loader } from "./not-found";

/**
 * The catch-all loader returns 404 and renders catalog copy with a home link in
 * the shell-free single-column layout.
 */

function render(): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <MemoryRouter initialEntries={["/no-such-path"]}>
        <NotFound />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

describe("not-found splat route", () => {
  it("returns 404 and a branded not-found page title", () => {
    const result = loader({
      request: new Request("http://localhost/no-such-path", {
        headers: { cookie: "mw_locale=en" },
      }),
    } as never) as unknown as { data: { metaTitle: string }; init?: { status?: number } };
    expect(result.init?.status).toBe(404);
    expect(result.data.metaTitle).toBe("Not found — matchwire");
  });

  it("explains missing pages with a descriptive heading and home link instead of a numeric heading", () => {
    const html = render();
    expect(html).toMatch(/<h1[^>]*>ページが見つかりません<\/h1>/);
    expect(html).not.toContain(">404<");
    expect(html).toContain("お探しのページは見つかりませんでした。");
    expect(html).toContain('href="/"');
    expect(html).toContain("ホームへ戻る");
  });
});

/** The registered route table, reduced to what `matchRoutes` needs (paths only, no file modules). */
function toMatchable(entries: RouteConfigEntry[]): RouteObject[] {
  return entries.map((entry) => ({
    path: entry.path,
    index: entry.index,
    children: entry.children === undefined ? undefined : toMatchable(entry.children),
  })) as RouteObject[];
}

describe("retired Resend webhook path", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The ONE inbound Resend webhook surface is backend `POST /webhooks/resend`
  // (ADR-0124 revised); the web route is retired and the path must answer a
  // plain 404 — not a content-type-gate 415, and not a resurrected receiver —
  // even when the signing secret env that used to activate it is present.
  it("JSON POST /api/webhooks/resend falls to the catch-all 404 regardless of MW_RESEND_WEBHOOK_SECRET", () => {
    vi.stubEnv("MW_RESEND_WEBHOOK_SECRET", "whsec_dGVzdC1zZWNyZXQ="); // betterleaks:allow
    const matches = matchRoutes(toMatchable(routes), "/api/webhooks/resend");
    const leaf = matches?.at(-1);
    // No registered route claims the path: the root catch-all is the match.
    expect(leaf?.route.path).toBe("*");
    // The gate passes the catch-all through instead of answering 415…
    const gated = formContentTypeGate(
      {
        request: new Request("https://example.test/api/webhooks/resend", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
        params: leaf?.params ?? {},
      },
      () => Promise.resolve(new Response(null, { status: 200 })),
    );
    expect(gated).toBeUndefined();
    // …and the catch-all action answers 404 for the POST.
    const result = action() as { init?: { status?: number } };
    expect(result.init?.status).toBe(404);
  });
});
