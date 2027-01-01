import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { byTestId, childElements, texts } from "../../testing/markup-tree";
import type { ConnectProduct } from "../connect-card";
import { AiSettings } from "./ai-settings";
import type { DelegationLedgerData } from "./delegation-ledger";
import type { DeliveryEndpointView } from "./delivery-endpoints-list";

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** A fake fragment at the keys point: a section wearing what the loader got for it. */
function TestEeKeys({ data }: { readonly data: { readonly rows: number } }) {
  return <section data-testid="test-ee-keys" data-rows={data.rows} />;
}

const NO_DOCS: Record<ConnectProduct, string | null> = { claude: null, codex: null };

const emptyLedger = (): DelegationLedgerData => ({
  dormant: false,
  enabled: false,
});

const OAUTH_CLIENT = {
  clientId: "client-abc",
  clientName: "Example MCP Client",
  connectedAt: "2026-07-26T00:00:00.000Z",
  permissions: ["View jobs"],
  usable: null,
};

const ENDPOINT: DeliveryEndpointView = {
  id: "11111111-1111-4111-8111-111111111111",
  url: "https://hooks.example.com/matchwire",
  registeredAt: "2026-07-27T00:00:00.000Z",
  state: "receiving",
  registrant: { kind: "app", clientId: "client-abc", name: "Example MCP Client" },
};

function render(loaderData: {
  mcpUrl?: string | null;
  docsUrls?: Record<ConnectProduct, string | null>;
  oauthConnections?: {
    clientId: string;
    clientName: string | null;
    connectedAt: string;
    permissions: string[];
    usable: string[] | null;
  }[];
  deliveryEndpoints?: DeliveryEndpointView[];
  ledger?: DelegationLedgerData;
  "settings-ai.keys"?: { rows: number };
}): string {
  const data = {
    oauthConnections: [],
    deliveryEndpoints: [],
    ledger: emptyLedger(),
    replyAssist: { enabled: false },
    mcpUrl: null,
    docsUrls: NO_DOCS,
    ...loaderData,
  };
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => <AiSettings data={data} action="/api/settings-ai" />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

function expectFramelessGuide(markup: string, guideAt: number) {
  const guideTag = markup.slice(
    markup.lastIndexOf("<section", guideAt),
    markup.indexOf(">", guideAt) + 1,
  );
  expect(guideTag).toContain("@container");
  expect(guideTag).not.toContain("shadow-card");
}

function expectCardBodyWhole(markup: string) {
  expect(markup).toContain('data-testid="mcp-url"');
  expect(markup).toContain('data-testid="connect-steps-claude"');
  expect(markup).toContain('data-testid="ready-first-word"');
}

describe("candidate AI agent page layout", () => {
  it("leaves the ledger on the coordinator tab and ends with connection guidance without delegation-note or the /ready workspace", () => {
    const markup = render({ mcpUrl: "https://api.example.com/mcp" });
    const guideAt = markup.indexOf('data-testid="ai-connect-guide"');
    expect(guideAt).toBeGreaterThanOrEqual(0);
    expect(markup).not.toContain('data-testid="delegation-ledger"');
    expect(markup).not.toContain('data-testid="ledger-item-slots"');
    expect(markup).not.toContain("任せること");
    expect(markup).not.toContain('data-testid="delegation-note"');
    expect(markup).not.toContain('data-testid="ready-connect-rail"');
    expect(markup).not.toContain('data-testid="ready-connect-card"');
    // Frameless guide: the section carries the @container itself and NO card
    // frame classes (the staff AC5 mirror).
    expectFramelessGuide(markup, guideAt);
    // The heading remains; the optional tag is retired (D-108).
    expect(markup).toContain("いつものAIから使う");
    expect(markup).not.toContain("任意");
    // Goes in the pull request that supersedes D-080 or D-108.
    const [head] = childElements(byTestId(parseFragment(markup), "ai-connect-guide"));
    expect(
      texts(head),
      "the sentence under the guide's heading (D-080) and its tag (D-108) are retired",
    ).toEqual(["いつものAIから使う"]);
    // The card body arrives whole: URL + copy, steps, auth note, first word.
    expectCardBodyWhole(markup);
  });

  it("shows a pending row without fabricating an unconfigured MCP URL", () => {
    const markup = render({});
    expect(markup).toContain('data-testid="mcp-url-pending"');
    expect(markup).toContain("接続URLはサービスの運営者にお問い合わせください。");
    expect(markup).not.toContain('data-testid="mcp-url-copy"');
  });
});

describe("connected AI agents on the candidate page", () => {
  it("omits the entire list section without connections", () => {
    expect(render({})).not.toContain('data-testid="ai-oauth-connections"');
  });

  it("wraps Revoke below a long name without collapsing its column and breaks oversized words inside the column", () => {
    const markup = render({ oauthConnections: [OAUTH_CLIENT] });
    const row = markup.match(
      /<li class="([^"]*)" data-testid="oauth-connection-row-client-abc">/,
    )?.[1];
    expect(row?.split(/\s+/)).toContain("flex-wrap");
    const name = markup
      .match(/<div class="([^"]*)" data-testid="oauth-connection-name-client-abc">/)?.[1]
      ?.split(/\s+/);
    expect(name).toBeDefined();
    expect(name).toContain("flex-1");
    expect(name?.filter((entry) => entry.includes("min-w-"))).toEqual([]);
    expect(name).not.toContain("overflow-hidden");
    expect(name).toContain("max-w-full");
    expect(name).toContain("wrap-break-word");
    expect(name).not.toContain("wrap-anywhere");
  });

  it("lists connected agents above guidance with names, connection dates, two-step revocation and one permissions explanation without action categories", () => {
    const markup = render({ oauthConnections: [OAUTH_CLIENT] });
    const clientsAt = markup.indexOf('data-testid="ai-oauth-connections"');
    const guideAt = markup.indexOf('data-testid="ai-connect-guide"');
    expect(clientsAt).toBeGreaterThanOrEqual(0);
    expect(guideAt).toBeGreaterThan(clientsAt);
    expect(markup).not.toContain('data-testid="delegation-ledger"');
    expect(markup).toContain("接続しているAI");
    expect(markup).toContain('data-testid="ledger-clients-note"');
    expect(markup).toContain(
      "利用規約への同意とアカウントの削除は本人だけができます。接続を失効すると、このアカウントで対象のアプリに与えた同意が取り消され、すべてのセッションで以後の閲覧・操作・接続の更新が止まります。過去の操作や共有済みの情報は取り消せません。",
    );
    // The candidate's note ends with what revoking does to delivery endpoints.
    expect(texts(byTestId(parseFragment(markup), "ledger-clients-note")).join("")).toMatch(
      /過去の操作や共有済みの情報は取り消せません。接続を失効すると、そのアプリが登録した配信先も削除されます。$/,
    );
    expect(markup).toContain('data-testid="oauth-connection-row-client-abc"');
    expect(markup).toContain("Example MCP Client");
    expect(markup).toContain('data-testid="revoke-start-oauth-client-abc"');
    // No standing-delegation grammar anywhere on the row.
    expect(markup).not.toContain("aria-pressed");
    // Goes in the pull request that supersedes D-166.
    expect(
      texts(byTestId(parseFragment(markup), "oauth-connection-row-client-abc")),
      "the last-used value of a connected AI is retired (D-166)",
    ).toEqual(["Example MCP Client", "2026/07/26に接続", "許可した権限", "View jobs", "失効"]);
  });

  it("uses a fallback label for unnamed clients", () => {
    const markup = render({ oauthConnections: [{ ...OAUTH_CLIENT, clientName: null }] });
    expect(markup).toContain('data-testid="oauth-connection-row-client-abc"');
    expect(markup).toContain("接続アプリケーション");
  });
});

describe("delivery endpoints on the candidate page", () => {
  it("omits the section without an endpoint, also while an agent is connected", () => {
    expect(render({})).not.toContain('data-testid="ai-delivery-endpoints"');
    expect(render({ oauthConnections: [OAUTH_CLIENT] })).not.toContain(
      'data-testid="ai-delivery-endpoints"',
    );
  });

  it("stands directly under the connected agents and above the guidance, with the address, the registrant line, the state word and a delete hand", () => {
    const markup = render({ oauthConnections: [OAUTH_CLIENT], deliveryEndpoints: [ENDPOINT] });
    const clientsAt = markup.indexOf('data-testid="ai-oauth-connections"');
    const endpointsAt = markup.indexOf('data-testid="ai-delivery-endpoints"');
    const guideAt = markup.indexOf('data-testid="ai-connect-guide"');
    expect(clientsAt).toBeGreaterThanOrEqual(0);
    expect(endpointsAt).toBeGreaterThan(clientsAt);
    expect(guideAt).toBeGreaterThan(endpointsAt);
    expect(texts(byTestId(parseFragment(markup), "ai-delivery-endpoints"))).toEqual([
      "配信先",
      "配信先は、あなたの通知イベントを受け取るmatchwireの外のアドレスです。削除するか、登録したアプリの接続を失効するまで、受け取り続けます。",
      "https://hooks.example.com/matchwire",
      "Example MCP Clientが2026/07/27に登録",
      "受信中",
      "削除",
    ]);
  });

  it("is there with no connected agent: an endpoint can outlive every connection", () => {
    const markup = render({
      deliveryEndpoints: [{ ...ENDPOINT, state: "stopped", registrant: { kind: "unrecorded" } }],
    });
    expect(markup).not.toContain('data-testid="ai-oauth-connections"');
    expect(texts(byTestId(parseFragment(markup), `delivery-endpoint-row-${ENDPOINT.id}`))).toEqual([
      "https://hooks.example.com/matchwire",
      "2026/07/27に登録。どのアプリが登録したかの記録がないため、アプリの接続を失効しても削除されません。",
      "失敗が続いたため停止中",
      "削除",
    ]);
  });

  it("breaks the address anywhere inside its column and wraps the delete hand under it", () => {
    const markup = render({ deliveryEndpoints: [ENDPOINT] });
    const row = markup.match(
      new RegExp(`<li class="([^"]*)" data-testid="delivery-endpoint-row-${ENDPOINT.id}">`),
    )?.[1];
    expect(row?.split(/\s+/)).toContain("flex-wrap");
    const url = markup
      .match(
        new RegExp(`<strong class="([^"]*)" data-testid="delivery-endpoint-url-${ENDPOINT.id}">`),
      )?.[1]
      ?.split(/\s+/);
    expect(url).toContain("wrap-anywhere");
  });
});

describe("settings-ai.keys extension on the candidate agent page", () => {
  afterEach(() => {
    table.components = {};
  });

  it("omits the key table in community builds even when loader data is present", () => {
    const markup = render({ "settings-ai.keys": { rows: 2 } });
    expect(markup).not.toContain('data-testid="ai-connections-list"');
    expect(markup).not.toContain('data-testid="test-ee-keys"');
  });

  it("renders a supplied fragment with loader data between connected agents and connection guidance", () => {
    table.components = { "settings-ai.keys": TestEeKeys };
    const markup = render({
      oauthConnections: [OAUTH_CLIENT],
      "settings-ai.keys": { rows: 2 },
    });
    const keys = markup.indexOf('data-testid="test-ee-keys"');
    expect(keys).toBeGreaterThan(markup.indexOf('data-testid="ai-oauth-connections"'));
    expect(keys).toBeLessThan(markup.indexOf('data-testid="ai-connect-guide"'));
    expect(markup).toContain('data-rows="2"');
  });

  it("omits the fragment without loader data", () => {
    table.components = { "settings-ai.keys": TestEeKeys };
    const markup = render({});
    expect(markup).not.toContain('data-testid="test-ee-keys"');
  });
});
