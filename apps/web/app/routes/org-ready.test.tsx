import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import type { ConnectProduct } from "../components/connect-card";
import { I18N_NAMESPACES } from "../i18n/config";
import { jaTestInstance } from "../i18n/test-instance";
import { attr, byTestId, childElements, headingBoxTexts } from "../testing/markup-tree";
import jaConnections from "../locales/ja/connections.json";
import type { Route } from "./+types/org-ready";
import OrgReadyPage from "./org-ready";

/**
 * The staff ready page is the candidate `/ready` skeleton on the employer
 * lane (D-157): one face for every role and every visit — the completion
 * heading, the shared connect block with the employer entrance, and the
 * completion POST. Integration tests cover loader, action and database
 * behavior; this file pins the markup and the retired catalogs.
 */

const LOCALES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "locales");

const NO_DOCS: Record<ConnectProduct, string | null> = { claude: null, codex: null };
const ORG_MANUAL = "https://docs.example.com/docs/connect/org";
const ORG_DOCS: Record<ConnectProduct, string | null> = {
  claude: ORG_MANUAL,
  codex: ORG_MANUAL,
};
const ORG_MCP_URL = "https://api.example.com/mcp/org";

const baseData = {
  metaTitle: "You're ready — matchwire",
  mcpUrl: ORG_MCP_URL as string | null,
  docsUrls: NO_DOCS,
  continuesElsewhere: false,
};

function render(overrides: Partial<typeof baseData> = {}, entry = "/org/ready"): string {
  const data = { ...baseData, ...overrides };
  const Stub = createRoutesStub([
    {
      path: "/org/ready",
      Component: () => (
        <OrgReadyPage {...({ loaderData: data } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[entry]} />
    </I18nextProvider>,
  );
}

const countOccurrences = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1;

/** Every needle appears, and in this order. */
function expectOrder(markup: string, needles: string[]): void {
  const positions = needles.map((needle) => markup.indexOf(needle));
  for (const [index, at] of positions.entries()) {
    expect(at, `needle ${index}: ${needles[index]}`).toBeGreaterThan(positions[index - 1] ?? -1);
  }
}

function expectCheckMarkLeadsHeading(markup: string) {
  const markAt = markup.indexOf(">✓<");
  expect(markAt).toBeGreaterThan(-1);
  expect(markAt).toBeLessThan(markup.indexOf(">準備ができました<"));
}

describe("AC1: matching DOM order with candidate /ready", () => {
  it("orders org-ready, the ready heading, org-ready-connect and org-ready-footer", () => {
    for (const mcpUrl of [ORG_MCP_URL, null]) {
      const markup = render({ mcpUrl });
      expectOrder(markup, [
        'data-testid="org-ready"',
        ">準備ができました<",
        'data-testid="org-ready-connect"',
        'data-testid="org-ready-footer"',
      ]);
      // The check mark leads the heading and carries no testid, as on /ready.
      expectCheckMarkLeadsHeading(markup);
    }
  });

  it("orders the connection URL, opening message and instructions rail as on the candidate page", () => {
    for (const mcpUrl of [ORG_MCP_URL, null]) {
      const markup = render({ mcpUrl });
      const block = markup.slice(markup.indexOf('data-testid="org-ready-connect"'));
      expectOrder(block, [
        'data-testid="ready-connect-card"',
        ">接続URL<",
        mcpUrl === null ? 'data-testid="mcp-url-pending"' : 'data-testid="mcp-url"',
        ...(mcpUrl === null
          ? []
          : [
              ">最初のひとことは貼るだけ<",
              'data-testid="ready-first-word"',
              'data-testid="ready-connect-rail"',
              ">クライアント別の手順<",
              'data-testid="connect-steps-claude"',
            ]),
      ]);
    }
  });

  it("uses two columns from a 981px viewport without container queries or order utilities (D-081, D-122)", () => {
    const markup = render({ mcpUrl: ORG_MCP_URL });
    expect(markup).toContain("min-[981px]:grid-cols-2");
    expect(markup).not.toContain("@container");
    expect(markup).not.toContain("order-first");
    expect(markup).not.toContain("order-last");
    const railAt = markup.indexOf('data-testid="ready-connect-rail"');
    const railTag = markup.slice(markup.lastIndexOf("<aside", railAt), markup.indexOf(">", railAt));
    expect(railTag).toContain("min-[981px]:page-rail");
  });
});

describe("AC2: omitting employer-only explanations, notes, badges and links", () => {
  const RETIRED_COPY = ["Planned"];
  const RETIRED_TESTIDS = ["ready-intent-line", "ready-first-word-hint", "ready-first-word-note"];

  it("omits retired copy and test IDs with and without mcpUrl", () => {
    for (const mcpUrl of [ORG_MCP_URL, null]) {
      const markup = render({ mcpUrl, docsUrls: ORG_DOCS });
      for (const copy of RETIRED_COPY) {
        expect(markup, copy).not.toContain(copy);
      }
      for (const testId of RETIRED_TESTIDS) {
        expect(markup, testId).not.toContain(`data-testid="${testId}"`);
      }
    }
  });

  // Goes in the pull request that supersedes D-157.
  it("shows only the heading and connection block above the footer", () => {
    const markup = render({ mcpUrl: ORG_MCP_URL });
    expect(headingBoxTexts(markup), "the status sentence on /org/ready is retired (D-157)").toEqual(
      ["✓", "準備ができました"],
    );
    const page = byTestId(parseFragment(markup), "org-ready");
    expect(
      childElements(page)
        .flatMap(childElements)
        .map((child) => attr(child, "data-testid") ?? child.tagName),
      "a section of the company's own on /org/ready is retired (D-157)",
    ).toEqual(["div", "org-ready-connect"]);
  });

  it("The first message appears once when an endpoint is available", () => {
    for (const mcpUrl of [ORG_MCP_URL, null]) {
      expect(
        countOccurrences(
          render({ mcpUrl }),
          "matchwireを使う準備をして。いまの状況と足りないものを教えて、定期的な確認も設定して",
        ),
      ).toBe(mcpUrl === null ? 0 : 1);
    }
  });

  it("links only to external HTTPS manuals without in-app navigation", () => {
    const markup = render({ mcpUrl: ORG_MCP_URL, docsUrls: ORG_DOCS });
    const hrefs = [...markup.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      expect(href).toBe(ORG_MANUAL);
    }
  });
});

describe("AC3: employer URL, manuals and instructions", () => {
  it("shows and copies /mcp/org without the standalone candidate /mcp", () => {
    const markup = render({ mcpUrl: ORG_MCP_URL });
    expect(markup).toContain('data-testid="mcp-url"');
    expect(markup).toContain(ORG_MCP_URL);
    expect(markup).toContain('data-testid="mcp-url-copy"');
    expect(markup).not.toMatch(/api\.example\.com\/mcp[^/]/);
    expect(markup).not.toContain('data-testid="mcp-url-pending"');
  });

  it("shows pending without a fake URL or Copy when unconfigured", () => {
    const markup = render({ mcpUrl: null });
    expect(markup).toContain('data-testid="mcp-url-pending"');
    expect(markup).toContain(jaConnections.connect.urlPending);
    expect(markup).not.toContain('data-testid="mcp-url-copy"');
  });

  it("links the initial Claude tab to the staff manual with connect.manualMore", () => {
    const markup = render({ mcpUrl: ORG_MCP_URL, docsUrls: ORG_DOCS });
    const linkAt = markup.indexOf('data-testid="manual-link-claude"');
    expect(linkAt).toBeGreaterThan(-1);
    const anchor = markup.slice(markup.lastIndexOf("<a ", linkAt), markup.indexOf("</a>", linkAt));
    expect(anchor).toContain(`href="${ORG_MANUAL}"`);
    expect(anchor).toContain(jaConnections.connect.manualMore);
    expect(anchor).not.toContain("接続マニュアルを開く");
  });

  it("keeps instructions without manual links when every docsUrls value is null", () => {
    const markup = render({ mcpUrl: ORG_MCP_URL, docsUrls: NO_DOCS });
    expect(markup).not.toContain("manual-link-");
    expect(markup).toContain(jaConnections.connect.steps.claude.one);
    expect(markup).toContain(jaConnections.connect.steps.claude.four);
  });
});

describe("AC4: completion POST as the only footer action", () => {
  it("uses org-ready-home as a bg-wire-solid Home submit button in a POST form", () => {
    const markup = render();
    const footer = markup.slice(markup.indexOf('data-testid="org-ready-footer"'));
    expect(footer).toContain('method="post"');
    expect(footer).toMatch(
      /<button[^>]*data-testid="org-ready-home"[^>]*type="submit"|<button[^>]*type="submit"[^>]*data-testid="org-ready-home"/,
    );
    const buttonAt = footer.indexOf('data-testid="org-ready-home"');
    const button = footer.slice(
      footer.lastIndexOf("<button", buttonAt),
      footer.indexOf("</button>") + "</button>".length,
    );
    expect(button).toContain("bg-wire-solid");
    expect(button).toMatch(/class="[^"]*\bcoarse-hit-height\b/);
    expect(button).toContain(">ホームへ</button>");
  });

  it("omits additional footer text and spans inside the root div", () => {
    const markup = render();
    const footerAt = markup.indexOf('data-testid="org-ready-footer"');
    const footer = markup.slice(
      footerAt,
      markup.indexOf("</div>", markup.indexOf("</form>", footerAt)),
    );
    expect(footer).not.toContain("<span");
    expect(footer).not.toContain("<p");
  });

  it("uses Continue for supplied destinations with the same test ID, classes and current-URL POST form as Home (D-220)", () => {
    const footerButton = (markup: string) => {
      const footer = markup.slice(markup.indexOf('data-testid="org-ready-footer"'));
      return footer.slice(footer.indexOf("<form"), footer.indexOf("</form>"));
    };
    const home = footerButton(render({}, "/org/ready"));
    const onward = footerButton(
      render({ continuesElsewhere: true }, "/org/ready?returnTo=%2Fjobs"),
    );
    expect(home).toContain(">ホームへ</button>");
    expect(onward).toContain(">続ける</button>");
    expect(onward).not.toContain("ホームへ");
    // The form posts to the step's own URL, so the action reads the same query.
    expect(onward).toContain('action="/org/ready?returnTo=%2Fjobs"');
    expect(onward.replace(">続ける<", "><").replace("?returnTo=%2Fjobs", "")).toBe(
      home.replace(">ホームへ<", "><"),
    );
  });
});

// A key smuggled into a wider vessel (`connections.manualLink` at the catalog
// root, `connections.steps.*` under another parent of org.json) passes this
// walk by design; `pnpm i18n:check` lists such a key as unused and reddens.
describe("AC5: scanning directories for retired keys", () => {
  it("omits orgReady.json, org.json connections and connections.json connect.manualLink across four locales", () => {
    const locales = readdirSync(LOCALES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(locales).toEqual(["en", "ja", "zh-Hans", "zh-Hant"]);
    for (const locale of locales) {
      expect(existsSync(join(LOCALES_DIR, locale, "orgReady.json")), locale).toBe(false);
      const connections = JSON.parse(
        readFileSync(join(LOCALES_DIR, locale, "connections.json"), "utf8"),
      );
      expect(Object.keys(connections.connect.steps), locale).toEqual(["claude", "codex"]);
    }
  });

  it("includes onboarding and connections in I18N_NAMESPACES", () => {
    expect(I18N_NAMESPACES).toContain("onboarding");
    expect(I18N_NAMESPACES).toContain("connections");
  });
});
