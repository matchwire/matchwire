// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub, useActionData } from "react-router";
import { describe, expect, it } from "vitest";
import type { ConnectProduct } from "../components/connect-card";
import { jaTestInstance } from "../i18n/test-instance";
import { clearLastSend, guardTransport } from "../lib/transport-failure";
import jaCommon from "../locales/ja/common.json";
import { byTestId, texts } from "../testing/markup-tree";
import { classesByTestId } from "../testing/tag-classes";
import type { Route } from "./+types/ready";
import ReadyPage from "./ready";

/**
 * The candidate ready page shows one connection example with the configured
 * MCP URL and a POST action to finish onboarding. Integration tests cover
 * loader and action data.
 */

const NO_DOCS: Record<ConnectProduct, string | null> = { claude: null, codex: null };

function render(
  overrides: Partial<{
    onboarded: boolean;
    intentActive: boolean;
    mcpUrl: string | null;
    docsUrls: Record<ConnectProduct, string | null>;
    continuesElsewhere: boolean;
  }> = {},
  actionData?: Record<string, unknown>,
): string {
  const data = {
    metaTitle: "You're ready — matchwire",
    onboarded: false,
    intentActive: true,
    mcpUrl: "https://api.example.com/mcp" as string | null,
    docsUrls: NO_DOCS,
    continuesElsewhere: false,
    ...overrides,
  };
  const Stub = createRoutesStub([
    {
      path: "/ready",
      Component: () => (
        <ReadyPage {...({ loaderData: data, actionData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/ready"]} />
    </I18nextProvider>,
  );
}

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

const countOccurrences = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1;

function expectPendingFacesRetired(markup: string) {
  expect(markup).not.toContain('data-testid="auth-flow"');
  expect(markup).not.toContain('data-testid="auth-pending"');
  expect(markup).not.toContain("準備中");
  expect(markup).not.toContain("manual-pending-");
}

describe("/ready rendering", () => {
  it("the connect block contains exactly one example line", () => {
    const markup = render({ mcpUrl: "https://api.example.com/mcp" });
    expect(
      countOccurrences(
        markup,
        "matchwireを使う準備をして。いまの状況と足りないものを教えて、定期的な確認も設定して",
      ),
    ).toBe(1);
  });

  it("omits roadmap language from the body", () => {
    const markup = render({ mcpUrl: "https://api.example.com/mcp" });
    expect(markup).not.toContain("予定です");
  });

  it("submits the bottom-right primary home button as a POST form", () => {
    const markup = render();
    expect(markup).toContain('data-testid="onboarding-ready-footer"');
    expect(markup).toContain('data-testid="onboarding-ready-home"');
    expect(markup).toContain("ホームへ");
    expect(markup).toContain('method="post"');
    // Primary (wire-solid) treatment — the flow-forward button, on the
    // shared Button's coarse hit box (D-273).
    const classes = classesByTestId(markup, "onboarding-ready-home");
    for (const token of ["coarse-hit-height", "bg-wire-solid", "text-wire-on-solid"]) {
      expect(classes).toContain(token);
    }
    expect(markup).toMatch(/<button type="submit"[^>]*data-testid="onboarding-ready-home"/);
    // The footer carries that one button and no closing sentence (D-108).
    expect(markup).not.toContain("ここで終わりです");
  });

  it("labels the primary button Continue with the same testid, classes and POST for forwarded destinations (D-193)", () => {
    const buttonOf = (markup: string) => {
      const at = markup.indexOf('data-testid="onboarding-ready-home"');
      expect(at).toBeGreaterThan(-1);
      return markup.slice(markup.lastIndexOf("<button", at), markup.indexOf("</button>", at));
    };
    const home = buttonOf(render());
    const onward = buttonOf(render({ continuesElsewhere: true }));
    expect(home.endsWith(">ホームへ")).toBe(true);
    expect(onward.endsWith(">続ける")).toBe(true);
    // Only the word differs between the two arms.
    expect(onward.replace(">続ける", ">ホームへ")).toBe(home);
    const footer = render({ continuesElsewhere: true }).slice(
      render({ continuesElsewhere: true }).indexOf('data-testid="onboarding-ready-footer"'),
    );
    expect(footer).toContain('method="post"');
    expect(footer).not.toContain("ホームへ");
    expect(countOccurrences(footer, "<button")).toBe(1);
  });

  it("the connect block shows the real MCP URL and a copy button when env is set", () => {
    const markup = render({ mcpUrl: "https://api.example.com/mcp" });
    expect(markup).toContain("https://api.example.com/mcp");
    expect(markup).toContain('data-testid="mcp-url-copy"');
    expect(markup).toContain('data-testid="first-word-copy"');
  });

  it("an unset MCP URL shows the honest placeholder, never a fake URL", () => {
    const markup = render({ mcpUrl: null });
    expect(markup).toContain('data-testid="mcp-url-pending"');
    expect(markup).not.toContain('data-testid="mcp-url-copy"');
  });

  it("omits redundant connection authorization explanations and key-paste instructions", () => {
    const markup = render({ mcpUrl: "https://api.example.com/mcp" });
    expectPendingFacesRetired(markup);
    // Steps paste the connection URL, never a secret key.
    expect(markup).not.toContain("APIキー");
    expect(markup).not.toContain("mw_sk_");
  });

  it("the shared connect block renders with the claude steps inlined", () => {
    const markup = render();
    expect(markup).toContain('data-testid="ready-connect"');
    expect(markup).toContain('data-testid="connect-steps-claude"');
  });

  it("orders connection URL, opening message and client instructions in the DOM (D-081, AC1)", () => {
    // The body card puts the first word directly under the URL; the steps
    // live on the rail after it. The pending line takes the URL's seat.
    for (const mcpUrl of ["https://api.example.com/mcp", null]) {
      const markup = render({ mcpUrl });
      const blockAt = markup.indexOf('data-testid="ready-connect"');
      expect(blockAt).toBeGreaterThan(-1);
      const block = markup.slice(blockAt);
      const order = [
        ">接続URL<",
        mcpUrl === null ? 'data-testid="mcp-url-pending"' : 'data-testid="mcp-url"',
        ...(mcpUrl === null
          ? []
          : [
              ">最初のひとことは貼るだけ<",
              'data-testid="ready-first-word"',
              ">クライアント別の手順<",
              'data-testid="connect-steps-claude"',
            ]),
      ].map((needle) => block.indexOf(needle));
      for (const [index, at] of order.entries()) {
        expect(at, `needle ${index}`).toBeGreaterThan(order[index - 1] ?? -1);
      }
    }
  });

  it("places the main card before the rail without order utilities and makes the rail sticky from 981px", () => {
    const markup = render();
    const cardAt = markup.indexOf('data-testid="ready-connect-card"');
    const railAt = markup.indexOf('data-testid="ready-connect-rail"');
    expect(cardAt).toBeGreaterThan(-1);
    expect(railAt).toBeGreaterThan(cardAt);
    const railTag = markup.slice(markup.lastIndexOf("<aside", railAt), markup.indexOf(">", railAt));
    expect(railTag).toContain("min-[981px]:page-rail");
    expect(markup).not.toContain("order-last");
    expect(markup).not.toContain("order-first");
    // The workspace breakpoint is the viewport's, never a container query.
    expect(markup).toContain("min-[981px]:grid-cols-2");
    expect(markup).not.toContain("@container");
  });

  it("explains only inactive intent without repeating active intent details", () => {
    const active = render({ intentActive: true });
    expect(active).not.toContain("代理人AIが、任せた通りに動きはじめます。");
    const inactive = render({ intentActive: false });
    expect(inactive).toContain("意欲を上げたときに動きはじめます。");
  });

  it("shows one ready heading regardless of materials without missing-material instructions (D-108)", () => {
    const markup = render();
    expect(markup).toContain(">準備ができました<");
    expect(markup).not.toContain("あと少しで準備完了");
    expect(markup).not.toContain('data-testid="ready-no-material-note"');
    expect(markup).not.toContain('data-testid="ready-no-material-profile-link"');
    // The retired `onboarding:readyNoMaterial.note` (ja) full text — the
    // empty-state sentence now lives on home alone (D-077).
    expect(markup).not.toContain(
      "職歴・学歴のいずれもまだないため、マッチングは始まりません。ここで完了して、後から書くか取り込むこともできます。",
    );
  });

  // Goes in the pull request that supersedes D-080 or D-108.
  it("limits copy to the heading, connection block and one button without notes, links or closing text (D-080, D-108)", () => {
    const tree = parseFragment(render());
    const retired = "the notes of /ready and the sentence beside its button are retired";
    const guide = texts(byTestId(tree, "ready-connect"));
    expect(guide).not.toEqual([]);
    expect(texts(byTestId(tree, "onboarding-ready")), `${retired} (D-080)`).toEqual([
      "✓",
      "準備ができました",
      ...guide,
    ]);
    expect(texts(byTestId(tree, "onboarding-ready-footer")), `${retired} (D-108)`).toEqual([
      "ホームへ",
    ]);
  });

  it("shows only the heading and example input in the first-word block", () => {
    const markup = render();
    expect(markup).toContain("最初のひとことは貼るだけ");
    expect(markup).not.toContain('data-testid="ready-first-word-hint"');
    expect(markup).not.toContain('data-testid="ready-first-word-note"');
  });
});

describe("/ready: the finish cut off before the verdict (D-248)", () => {
  it("send-failed sits inside the footer, next to the one button that is the retry", async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const loaderData = {
      metaTitle: "You're ready — matchwire",
      onboarded: false,
      intentActive: true,
      mcpUrl: null,
      docsUrls: NO_DOCS,
      continuesElsewhere: false,
    };
    const Stub = createRoutesStub([
      {
        path: "/ready",
        Component: () => (
          <ReadyPage
            {...({ loaderData, actionData: useActionData() } as unknown as Route.ComponentProps)}
          />
        ),
        action: () =>
          guardTransport(async () => {
            throw new TypeError("Failed to fetch");
          }),
      },
    ]);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <I18nextProvider i18n={jaTestInstance()}>
            <Stub initialEntries={["/ready"]} />
          </I18nextProvider>,
        );
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>("[data-testid='onboarding-ready-home']")
          ?.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const footer = container.querySelector("[data-testid='onboarding-ready-footer']");
      const banner = footer?.querySelector("[data-testid='send-failed']");
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
      expect(footer?.querySelector("[data-testid='onboarding-ready-home']")).not.toBeNull();
      expect(
        container.querySelector("[data-testid='onboarding-ready'] [data-testid='send-failed']"),
      ).toBeNull();
      expect(container.querySelectorAll("[data-testid='send-failed']")).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      clearLastSend();
    }
  });

  it("a settled page draws no such Banner", () => {
    expect(render()).not.toContain('data-testid="send-failed"');
  });
});
