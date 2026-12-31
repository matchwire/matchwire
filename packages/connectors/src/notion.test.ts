import { describe, expect, it } from "vitest";
import {
  exchangeNotionCode,
  fetchNotionPageText,
  NOTION_BLOCKS_MAX_REQUESTS,
  NOTION_VERSION,
  notionAuthorizeUrl,
  searchNotionPages,
} from "./notion";
import { fakeConnectorFetch, type FakeConnectorResponse } from "./testing";

describe("notionAuthorizeUrl", () => {
  it("uses the owner=user authorization-code shape with the state", () => {
    const url = new URL(
      notionAuthorizeUrl({
        clientId: "notion-client",
        redirectUri: "https://app.example.com/org/connections/notion/callback",
        state: "nonce-2",
      }),
    );
    expect(url.origin).toBe("https://api.notion.com");
    expect(url.searchParams.get("owner")).toBe("user");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("nonce-2");
  });
});

describe("exchangeNotionCode", () => {
  it("authenticates with Basic client credentials and reads the workspace label", async () => {
    const { impl, calls } = fakeConnectorFetch({
      "https://api.notion.com/v1/oauth/token": {
        status: 200,
        body: { access_token: "secret_notion", workspace_name: "Recruiting workspace" },
      },
    });
    const tokens = await exchangeNotionCode(
      {
        clientId: "notion-client",
        clientSecret: "notion-secret",
        code: "code-2",
        redirectUri: "https://app.example.com/cb",
      },
      { fetchImpl: impl },
    );
    expect(tokens).toEqual({
      accessToken: "secret_notion",
      refreshToken: null,
      accessTokenExpiresAt: null,
      scope: null,
      accountLabel: "Recruiting workspace",
    });
    const expectedBasic = Buffer.from("notion-client:notion-secret").toString("base64");
    expect(calls[0]?.headers.authorization).toBe(`Basic ${expectedBasic}`);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
      grant_type: "authorization_code",
      code: "code-2",
    });
  });
});

describe("searchNotionPages", () => {
  it("filters to pages, extracts title properties, and falls back for untitled", async () => {
    const { impl, calls } = fakeConnectorFetch({
      "https://api.notion.com/v1/search": {
        status: 200,
        body: {
          results: [
            {
              object: "page",
              id: "page-1",
              properties: {
                Name: {
                  type: "title",
                  title: [{ plain_text: "Hiring " }, { plain_text: "criteria" }],
                },
              },
            },
            { object: "page", id: "page-2", properties: {} },
            { object: "database", id: "db-1" },
          ],
        },
      },
    });
    const results = await searchNotionPages(
      { accessToken: "secret_notion", query: "Recruiting" },
      { fetchImpl: impl },
    );
    expect(results).toEqual([
      { ref: "page-1", label: "Hiring criteria" },
      { ref: "page-2", label: "Untitled" },
    ]);
    expect(calls[0]?.headers["notion-version"]).toBe(NOTION_VERSION);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
      query: "Recruiting",
      filter: { property: "object", value: "page" },
      page_size: 20,
    });
  });
});

describe("fetchNotionPageText", () => {
  const childrenUrl = "https://api.notion.com/v1/blocks/page-1/children?*";

  it("flattens rich_text lines and child_page titles without recursing", async () => {
    const { impl } = fakeConnectorFetch({
      [childrenUrl]: {
        status: 200,
        body: {
          results: [
            { type: "heading_1", heading_1: { rich_text: [{ plain_text: "Job details" }] } },
            { type: "paragraph", paragraph: { rich_text: [{ plain_text: "Body" }] } },
            { type: "child_page", child_page: { title: "Child page" } },
            { type: "divider", divider: {} },
          ],
          has_more: false,
          next_cursor: null,
        },
      },
    });
    expect(
      await fetchNotionPageText(
        { accessToken: "secret_notion", pageId: "page-1" },
        { fetchImpl: impl },
      ),
    ).toBe("Job details\nBody\nChild page");
  });

  it("paginates with start_cursor and stops at the request bound", async () => {
    let requestCount = 0;
    const paged: FakeConnectorResponse = { status: 200, body: {} };
    const { impl } = fakeConnectorFetch({ [childrenUrl]: paged });
    const wrapped: typeof impl = async (url, init) => {
      requestCount += 1;
      paged.body = {
        results: [
          { type: "paragraph", paragraph: { rich_text: [{ plain_text: `Row ${requestCount}` }] } },
        ],
        has_more: true,
        next_cursor: `cursor-${requestCount}`,
      };
      return await impl(url, init);
    };
    const text = await fetchNotionPageText(
      { accessToken: "secret_notion", pageId: "page-1" },
      { fetchImpl: wrapped },
    );
    expect(requestCount).toBe(NOTION_BLOCKS_MAX_REQUESTS);
    expect(text.split("\n")).toHaveLength(NOTION_BLOCKS_MAX_REQUESTS);
  });

  it("maps a 401 to an API error for the caller's connector_unauthorized arm", async () => {
    const { impl } = fakeConnectorFetch({ [childrenUrl]: { status: 401, body: {} } });
    await expect(
      fetchNotionPageText({ accessToken: "expired", pageId: "page-1" }, { fetchImpl: impl }),
    ).rejects.toMatchObject({ name: "ConnectorApiError", status: 401 });
  });
});
