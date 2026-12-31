import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { attr, childTags, elements, parentOfTestId, texts } from "../testing/markup-tree";
import { ConnectCardBody, type ConnectProduct, ReadyConnectBlock } from "./connect-card";

const LOCALES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "locales");

const NO_DOCS: Record<ConnectProduct, string | null> = { claude: null, codex: null };
const ALL_DOCS: Record<ConnectProduct, string> = {
  claude: "https://docs.example.com/docs/connect/claude",
  codex: "https://docs.example.com/docs/connect/codex",
};
const PRODUCTS = ["claude", "codex"] as const;

type Props = Partial<{
  mcpUrl: string | null;
  docsUrls: Record<ConnectProduct, string | null>;
  defaultProduct: ConnectProduct;
}>;

function mount(element: React.ReactNode): string {
  const Stub = createRoutesStub([{ path: "/host", Component: () => element }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

/** /ready's face: the workspace block with its own card frames. */
function renderReady({
  mcpUrl = "https://api.example.com/mcp",
  docsUrls = NO_DOCS,
  ...props
}: Props = {}): string {
  return mount(
    <ReadyConnectBlock mcpUrl={mcpUrl} docsUrls={docsUrls} testId="ready-connect" {...props} />,
  );
}

/** The settings AI tabs' face: the frameless body inside an `@container`
 * host section, the way both tabs mount it. */
function renderBody({
  mcpUrl = "https://api.example.com/mcp",
  docsUrls = NO_DOCS,
  ...props
}: Props = {}): string {
  return mount(
    <section className="@container space-y-3" data-testid="ai-connect-guide">
      <ConnectCardBody mcpUrl={mcpUrl} docsUrls={docsUrls} {...props} />
    </section>,
  );
}

const FACES = [
  ["ready", renderReady],
  ["body", renderBody],
] as const;

const positions = (markup: string, needles: readonly string[]): number[] =>
  needles.map((needle) => markup.indexOf(needle));

const ascending = (values: number[]): boolean =>
  values.every((value, index) => value > -1 && value > (values[index - 1] ?? -1));

// Goes in the pull request that supersedes D-080 or D-081.
describe("the guide carries no note and no door (D-080, D-081)", () => {
  const mcpUrl = "https://api.example.com/mcp";
  const retired = "the notes and doors of the connection guide are retired (D-080, D-081)";

  it("ready: outside the steps, only its headings, the URL and the first word", () => {
    const guide = renderReady({ mcpUrl }).replace(/<ol.*?<\/ol>/gs, "");
    expect(texts(parseFragment(guide)), retired).toEqual([
      ...["いつものAIから使う", "接続URL", mcpUrl, "コピー", "最初のひとことは貼るだけ"],
      ...[
        "matchwireを使う準備をして。いまの状況と足りないものを教えて、定期的な確認も設定して",
        "コピー",
      ],
      ...["クライアント別の手順", "Claude", "ChatGPT / Codex"],
    ]);
    expect(guide, retired).not.toMatch(/<a\b/);
  });

  it("body: nothing stands beside the steps, the URL and the authorization line", () => {
    const tree = parseFragment(renderBody({ mcpUrl }));
    expect(childTags(parentOfTestId(tree, "connect-steps-claude")), retired).toEqual(["ol"]);
    expect(childTags(parentOfTestId(tree, "auth-flow")), retired).toEqual([
      "section",
      "p",
      "section",
    ]);
  });
});

describe("connect body — both faces", () => {
  for (const [face, render] of FACES) {
    it(`${face}: renders heading text, URL, two client tabs, and the paste-ready first message`, () => {
      const markup = render({ mcpUrl: "https://api.example.com/mcp" });
      expect(markup).toContain('data-testid="mcp-url"');
      expect(markup).toContain("https://api.example.com/mcp");
      expect(markup).toContain('data-testid="mcp-url-copy"');
      const tabs = elements(parseFragment(markup)).filter((node) => attr(node, "role") === "tab");
      expect(tabs.map(texts)).toEqual([["Claude"], ["ChatGPT / Codex"]]);
      expect(markup).toContain('data-testid="connect-steps-claude"');
      expect(markup).toContain(">Claude<");
      expect(markup).toContain(">ChatGPT / Codex<");
      expect(markup).not.toContain(">ChatGPT<");
      expect(markup).toContain("最初のひとことは貼るだけ");
      expect(markup).toContain('data-testid="ready-first-word"');
      expect(markup).toContain(
        "matchwireを使う準備をして。いまの状況と足りないものを教えて、定期的な確認も設定して",
      );
      expect(markup).toContain('data-testid="first-word-copy"');
    });

    it(`${face}: the URL and the first word wrap instead of scrolling — no keyboard-unreachable region at 390px`, () => {
      const markup = render({ mcpUrl: "https://api.example.com/mcp" });
      const codeTagOf = (testId: string): string => {
        const at = markup.indexOf(`data-testid="${testId}"`);
        return markup.slice(markup.lastIndexOf("<code", at), at);
      };
      // The URL breaks anywhere. The first word is a sentence: it wraps between
      // words, and a word that cannot fit still breaks.
      const wrap = { "mcp-url": "break-all", "ready-first-word": "wrap-anywhere" } as const;
      for (const testId of ["mcp-url", "ready-first-word"] as const) {
        expect(codeTagOf(testId)).toContain(wrap[testId]);
        expect(codeTagOf(testId)).not.toContain("overflow-x-auto");
        expect(codeTagOf(testId)).not.toContain("whitespace-nowrap");
        expect(codeTagOf(testId)).not.toContain("tabindex");
      }
    });

    for (const product of PRODUCTS) {
      it(`${face}/${product}: steps render from the catalog with all docs URLs null — no link`, () => {
        const markup = render({ defaultProduct: product });
        expect(markup).toContain(`data-testid="connect-steps-${product}"`);
        expect(markup).toContain("アカウントと権限");
        expect(markup).toContain(product === "claude" ? "カスタムコネクタ" : "Streamable HTTP");
        // Four catalog steps per client keep authorization and verification separate.
        expect(markup.match(/<li>/g)?.length).toBe(4);
        expect(markup).not.toContain(`data-testid="manual-link-${product}"`);
        expect(markup).not.toMatch(/<a\b/);
      });

      it(`${face}/${product}: a configured docs origin adds the external manual on top of the steps`, () => {
        const markup = render({ defaultProduct: product, docsUrls: ALL_DOCS });
        expect(markup).toContain(`data-testid="connect-steps-${product}"`);
        expect(markup).toContain(`data-testid="manual-link-${product}"`);
        expect(markup.match(/<a\b/g)).toHaveLength(1);
        expect(markup).toContain(`href="${ALL_DOCS[product]}"`);
        expect(markup).toContain('target="_blank"');
        expect(markup).toContain('rel="noopener noreferrer"');
        expect(markup).toContain("接続と解除の手順を開く");
      });

      it(`${face}/${product}: the manual link stands alone in its line and wears the coarse hit box (D-212)`, () => {
        const markup = render({ defaultProduct: product, docsUrls: ALL_DOCS });
        const tag =
          new RegExp(`<a[^>]*data-testid="manual-link-${product}"[^>]*>`).exec(markup)?.[0] ?? "";
        expect(tag).toMatch(/class="[^"]*\binline-link\b/);
        expect(tag).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
        expect(tag).toMatch(/class="[^"]*\binline-flex\b/);
      });
    }

    it(`${face}/claude: the custom-connector steps are the primary path — the CLI never appears as a step`, () => {
      const markup = render({ defaultProduct: "claude" });
      const listStart = markup.indexOf('data-testid="connect-steps-claude"');
      const list = markup.slice(listStart, markup.indexOf("</ol>", listStart));
      expect(listStart).toBeGreaterThan(-1);
      expect(list).toContain("カスタムコネクタ");
      expect(list.match(/<li>/g)?.length).toBe(4);
      expect(list).not.toContain("claude mcp add");
    });

    it(`${face}: a Codex default opens the unified ChatGPT / Codex panel`, () => {
      const markup = render({ defaultProduct: "codex" });
      expect(markup).toContain('data-testid="connect-steps-codex"');
      expect(markup).not.toContain('data-testid="connect-steps-chatgpt"');
    });

    for (const defaultProduct of PRODUCTS) {
      it.each([NO_DOCS, ALL_DOCS])(
        `${face}/${defaultProduct}: without an endpoint show only available help`,
        (docsUrls) => {
          const markup = render({ defaultProduct, docsUrls, mcpUrl: null });
          expect(markup).toContain('data-testid="mcp-url-pending"');
          expect(markup).toContain("接続URLはサービスの運営者にお問い合わせください。");
          expect(markup).not.toMatch(
            /connect-steps-|auth-flow|ready-first-word|codex-snippet|mcp-url-copy|mcp_servers|&lt;接続URL&gt;|\/mcp/,
          );
          expect(markup.includes(`href="${ALL_DOCS[defaultProduct]}"`)).toBe(docsUrls === ALL_DOCS);
        },
      );
    }

    it.each(["https://api.example.com/mcp", "https://api.example.com/mcp/org"])(
      `${face}: the Codex example uses the displayed URL %s`,
      (mcpUrl) => {
        const markup = render({ defaultProduct: "codex", mcpUrl });
        expect(markup).toContain(`[mcp_servers.matchwire]\nurl = &quot;${mcpUrl}&quot;`);
        expect(markup).toContain(`>${mcpUrl}</code>`);
        expect(markup).not.toContain("&lt;接続URL&gt;");
      },
    );
  }

  it("the six retired keys are gone from every locale's connections.json — a readdir walk, not a grep", () => {
    // `connect.steps.*` is a preserve pattern in i18next.config.ts, so a
    // leftover `cliNote` would keep `pnpm i18n:check` green; `connect.intro`
    // and the two delegation keys are extractor-managed but a leftover in
    // ONE locale is exactly what terminal-completeness cannot see once all
    // four carry it. The walk counts its locales so an empty dir cannot pass.
    const locales = readdirSync(LOCALES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(locales).toEqual(["en", "ja", "zh-Hans", "zh-Hant"]);
    for (const locale of locales) {
      const catalog = JSON.parse(
        readFileSync(join(LOCALES_DIR, locale, "connections.json"), "utf8"),
      );
      expect(Object.keys(catalog), locale).not.toContain("delegationNote");
      expect(Object.keys(catalog), locale).not.toContain("delegationLink");
      expect(Object.keys(catalog.connect), locale).not.toContain("intro");
      expect(Object.keys(catalog.connect.steps.claude), locale).not.toContain("cliNote");
      // The step catalog itself survives the retirement.
      expect(Object.keys(catalog.connect.steps.claude).sort(), locale).toEqual([
        "four",
        "one",
        "three",
        "two",
      ]);
    }
  });
});

describe("ReadyConnectBlock equal columns on /ready (D-081, D-122)", () => {
  it("shows only the body card heading without the optional badge or hints (D-108)", () => {
    const markup = renderReady({ mcpUrl: "https://api.example.com/mcp" });
    expect(markup).toContain("いつものAIから使う");
    expect(markup).not.toContain("任意");
    expect(markup).toContain('data-testid="ready-connect"');
    // Onboarding context already explains these — no auth line, no hints.
    expect(markup).not.toContain('data-testid="auth-flow"');
    expect(markup).not.toContain('data-testid="ready-first-word-hint"');
    expect(markup).not.toContain('data-testid="ready-first-word-note"');
    expect(markup).not.toContain("この接続URLを設定します");
  });

  it("orders the connection URL, opening message and client instructions in the DOM (AC1)", () => {
    for (const mcpUrl of ["https://api.example.com/mcp", null]) {
      const markup = renderReady({ mcpUrl });
      const order = positions(markup, [
        'data-testid="ready-connect"',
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
      expect(ascending(order), JSON.stringify(order)).toBe(true);
    }
  });

  it("places the main card before the rail without order utilities and pins the rail from 981px (AC2)", () => {
    const markup = renderReady();
    const cardAt = markup.indexOf('data-testid="ready-connect-card"');
    const railAt = markup.indexOf('data-testid="ready-connect-rail"');
    expect(cardAt).toBeGreaterThan(-1);
    expect(railAt).toBeGreaterThan(cardAt);
    const railTag = markup.slice(markup.lastIndexOf("<aside", railAt), markup.indexOf(">", railAt));
    expect(railTag).toContain("min-[981px]:page-rail");
    expect(markup).not.toContain("order-last");
    expect(markup).not.toContain("order-first");
  });

  it("uses grid-cols-2 at 981px without container queries (AC3)", () => {
    const markup = renderReady();
    const rootAt = markup.indexOf('data-testid="ready-connect"');
    const rootTag = markup.slice(
      markup.lastIndexOf("<section", rootAt),
      markup.indexOf(">", rootAt),
    );
    expect(rootTag).toContain("grid-cols-1");
    expect(rootTag).toContain("min-[981px]:grid-cols-2");
    expect(rootTag).not.toContain("ready-workspace-cols");
    expect(markup).not.toContain("380px");
    // The settings-tab container query never rides /ready's face.
    expect(markup).not.toContain("@container");
    expect(markup).not.toContain("@min-[901px]:");
    expect(markup).not.toContain("--connect-cols");
  });

  it("uses the /conditions rail border classes for both cards", () => {
    const markup = renderReady();
    for (const testId of ["ready-connect-card", "ready-connect-rail"]) {
      const at = markup.indexOf(`data-testid="${testId}"`);
      const tag = markup.slice(markup.lastIndexOf("<", at), at);
      expect(tag, testId).toContain(
        "rounded-card border border-border-soft bg-surface p-5 shadow-card",
      );
      expect(tag, testId).toContain("min-w-0");
    }
  });
});

describe("ConnectCardBody on the AI settings tab", () => {
  it("uses container width alone for the two-column breakpoint", () => {
    const markup = renderBody();
    // The host measures itself…
    expect(markup).toMatch(/class="[^"]*@container[^"]*"/);
    // …and the split is a container-query breakpoint, never a viewport one:
    // inside the settings modal's ~620px column it stays one column at any
    // screen width.
    expect(markup).toContain("@min-[901px]:grid-cols-(--connect-cols)");
    expect(markup).toContain("--connect-cols:minmax(0,1.2fr) minmax(0,1fr)");
    expect(markup).not.toMatch(/[^@]min-\[901px\]/);
    expect(markup).not.toContain("min-[981px]:");
    expect(markup).not.toContain("ready-workspace-cols");
    expect(markup).not.toContain('data-testid="ready-connect-card"');
    expect(markup).not.toContain('data-testid="ready-connect-rail"');
  });

  it("orders URL, authorization copy, instructions and opening message with hint and note (AC4)", () => {
    for (const mcpUrl of ["https://api.example.com/mcp", null]) {
      const markup = renderBody({ mcpUrl });
      const order = positions(markup, [
        mcpUrl === null ? 'data-testid="mcp-url-pending"' : 'data-testid="mcp-url"',
        ...(mcpUrl === null
          ? []
          : [
              'data-testid="auth-flow"',
              'data-testid="connect-steps-claude"',
              'data-testid="ready-first-word-hint"',
              'data-testid="ready-first-word"',
              'data-testid="ready-first-word-note"',
            ]),
      ]);
      expect(ascending(order), JSON.stringify(order)).toBe(true);
    }
    // The URL intro rides the non-streamlined face only when a URL exists.
    expect(renderBody({ mcpUrl: "https://api.example.com/mcp" })).toContain(
      "この接続URLを設定します",
    );
    // The hint says what the message asks for: reading the situation and setting up a regular check.
    expect(renderBody({ mcpUrl: "https://api.example.com/mcp" })).toContain(
      "いまの状況と足りないものを確かめ、定期的な確認を設定するようAIに頼むひとことです。",
    );
  });

  it("leaves the heading and optional chip to the host", () => {
    const markup = renderBody();
    expect(markup).not.toContain("いつものAIから使う");
    expect(markup).not.toContain("任意");
  });
});
