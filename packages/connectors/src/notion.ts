import { z } from "zod";
import { ConnectorApiError, type ConnectorDeps, connectorRequest, readConnectorJson } from "./http";
import type { ConnectorSearchResult, ConnectorTokenSet } from "./types";

const NOTION_API = "https://api.notion.com/v1";
/** Pinned API revision — bump deliberately, never per request. */
export const NOTION_VERSION = "2022-06-28";

/** Pagination bounds for one page's block flatten: 100 blocks × 30 requests. */
const NOTION_BLOCKS_PAGE_SIZE = 100;
export const NOTION_BLOCKS_MAX_REQUESTS = 30;

const tokenResponseSchema = z.object({
  access_token: z.string(),
  workspace_name: z.string().nullable().optional(),
});

const searchResponseSchema = z.object({
  results: z.array(z.unknown()).optional().default([]),
});

const blockListSchema = z.object({
  results: z.array(z.unknown()).optional().default([]),
  has_more: z.boolean().optional().default(false),
  next_cursor: z.string().nullable().optional().default(null),
});

/** Notion's OAuth entry — `owner=user` is the workspace-install grant shape. */
export function notionAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL(`${NOTION_API}/oauth/authorize`);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("owner", "user");
  url.searchParams.set("state", input.state);
  return url.href;
}

/**
 * Authorization-code exchange (HTTP Basic client auth, Notion's shape). The
 * response already names the workspace — no separate label fetch, no refresh
 * token, no expiry.
 */
export async function exchangeNotionCode(
  input: { clientId: string; clientSecret: string; code: string; redirectUri: string },
  deps: ConnectorDeps = {},
): Promise<ConnectorTokenSet> {
  const basic = Buffer.from(`${input.clientId}:${input.clientSecret}`).toString("base64");
  const response = await connectorRequest(
    `${NOTION_API}/oauth/token`,
    {
      method: "POST",
      headers: { authorization: `Basic ${basic}`, "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
      }),
    },
    deps,
  );
  if (response.status !== 200) {
    throw new ConnectorApiError(response.status, "token grant failed");
  }
  const payload = tokenResponseSchema.parse(await readConnectorJson(response));
  return {
    accessToken: payload.access_token,
    refreshToken: null,
    accessTokenExpiresAt: null,
    scope: null,
    accountLabel: payload.workspace_name ?? null,
  };
}

/** Workspace-wide page search, top 20, never persisted. */
export async function searchNotionPages(
  input: { accessToken: string; query: string },
  deps: ConnectorDeps = {},
): Promise<ConnectorSearchResult[]> {
  const response = await connectorRequest(
    `${NOTION_API}/search`,
    {
      method: "POST",
      headers: notionHeaders(input.accessToken),
      body: JSON.stringify({
        query: input.query,
        filter: { property: "object", value: "page" },
        page_size: 20,
      }),
    },
    deps,
  );
  if (response.status !== 200) {
    throw new ConnectorApiError(response.status, "page search failed");
  }
  const payload = searchResponseSchema.parse(await readConnectorJson(response));
  const results: ConnectorSearchResult[] = [];
  for (const entry of payload.results) {
    const page = asRecord(entry);
    if (page === null || page.object !== "page" || typeof page.id !== "string") continue;
    results.push({ ref: page.id, label: pageTitle(page) });
  }
  return results;
}

/**
 * Flatten one page's blocks to line text: `rich_text` per block, `child_page`
 * as its title line only (no recursion), paginated to the request bound. The
 * caller slices to the extractor ceiling.
 */
export async function fetchNotionPageText(
  input: { accessToken: string; pageId: string },
  deps: ConnectorDeps = {},
): Promise<string> {
  const lines: string[] = [];
  let cursor: string | null = null;
  for (let request = 0; request < NOTION_BLOCKS_MAX_REQUESTS; request += 1) {
    const url = new URL(`${NOTION_API}/blocks/${encodeURIComponent(input.pageId)}/children`);
    url.searchParams.set("page_size", String(NOTION_BLOCKS_PAGE_SIZE));
    if (cursor !== null) url.searchParams.set("start_cursor", cursor);
    const response = await connectorRequest(
      url.href,
      { method: "GET", headers: notionHeaders(input.accessToken) },
      deps,
    );
    if (response.status !== 200) {
      throw new ConnectorApiError(response.status, "block read failed");
    }
    const payload = blockListSchema.parse(await readConnectorJson(response));
    for (const entry of payload.results) {
      const line = blockLine(entry);
      if (line !== "") lines.push(line);
    }
    if (!payload.has_more || payload.next_cursor === null) break;
    cursor = payload.next_cursor;
  }
  return lines.join("\n");
}

function notionHeaders(accessToken: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    "notion-version": NOTION_VERSION,
    "content-type": "application/json",
  };
}

/** The page's title property text; Notion's own fallback name otherwise. */
function pageTitle(page: Record<string, unknown>): string {
  const properties = asRecord(page.properties);
  if (properties !== null) {
    for (const property of Object.values(properties)) {
      const record = asRecord(property);
      if (record === null || record.type !== "title") continue;
      const text = richTextPlain(record.title);
      if (text !== "") return text;
    }
  }
  return "Untitled";
}

/** One block's text line: its `rich_text` if present; a `child_page`'s title line. */
function blockLine(entry: unknown): string {
  const block = asRecord(entry);
  if (block === null || typeof block.type !== "string") return "";
  if (block.type === "child_page") {
    const child = asRecord(block.child_page);
    return typeof child?.title === "string" ? child.title : "";
  }
  const body = asRecord(block[block.type]);
  return body === null ? "" : richTextPlain(body.rich_text);
}

function richTextPlain(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((piece) => {
      const record = asRecord(piece);
      return typeof record?.plain_text === "string" ? record.plain_text : "";
    })
    .join("")
    .trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
