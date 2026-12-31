import { z } from "zod";
import { DOCUMENT_BYTES } from "./quality-storage";
import { WriterFault } from "./quality-writer-contract";

export const nativeId = z.number().int().positive().safe();
export const API = "https://api.github.com";
export type GitHubReply = { status: number; data: unknown; link: string | null };
export interface GitHubTransport {
  json(
    method: "GET" | "POST" | "DELETE" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<GitHubReply>;
  upload(url: string, bytes: Buffer): Promise<unknown>;
  download(path: string, maximum: number): Promise<Buffer>;
}
export class GitHubPending extends Error {
  constructor(readonly code: string) {
    super(`github-${code}`);
  }
}
const timeout = 30_000;
async function bytes(response: Response, maximum: number) {
  if (Number(response.headers.get("content-length") ?? 0) > maximum)
    throw new GitHubPending("capacity");
  const reader = response.body?.getReader();
  if (!reader) throw new GitHubPending("response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > maximum) throw new GitHubPending("capacity");
      parts.push(part.value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(parts);
}
function safeUrl(value: string, origin: string) {
  const url = new URL(value);
  if (url.origin !== origin || url.username || url.password || url.hash)
    throw new GitHubPending("origin");
  return url;
}
/** Fixed native origins, bounded bodies, manual redirects and no mutation retries. */
export function connectGitHub(
  token: string | undefined,
  fetcher: typeof fetch = fetch,
): GitHubTransport {
  if (!token?.trim() || /[\r\n]/.test(token)) throw new GitHubPending("credential");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2026-03-10",
  };
  async function request(url: URL, init: RequestInit) {
    try {
      return await fetcher(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new GitHubPending("connection");
    }
  }
  const apiUrl = (path: string) => {
    if (!path.startsWith("/") || path.startsWith("//")) throw new GitHubPending("origin");
    return safeUrl(`${API}${path}`, API);
  };
  return {
    async json(method, path, body) {
      const response = await request(apiUrl(path), {
        method,
        headers: { ...headers, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (![200, 201, 204, 404].includes(response.status)) throw new GitHubPending("response");
      return {
        status: response.status,
        link: response.headers.get("link"),
        data:
          response.status === 204
            ? null
            : JSON.parse((await bytes(response, DOCUMENT_BYTES)).toString()),
      };
    },
    async upload(url, original) {
      if (original.length > DOCUMENT_BYTES) throw new GitHubPending("capacity");
      const response = await request(safeUrl(url, "https://uploads.github.com"), {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/octet-stream" },
        body: new Uint8Array(original),
      });
      if (response.status !== 201) throw new GitHubPending("upload");
      return JSON.parse((await bytes(response, DOCUMENT_BYTES)).toString());
    },
    async download(path, maximum) {
      if (maximum > DOCUMENT_BYTES) throw new GitHubPending("capacity");
      let response = await request(apiUrl(path), {
        headers: { ...headers, Accept: "application/octet-stream" },
      });
      if (response.status === 302) {
        const location = new URL(response.headers.get("location") ?? "");
        if (
          !["release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(
            location.hostname,
          )
        )
          throw new GitHubPending("origin");
        safeUrl(location.href, `https://${location.hostname}`);
        // Signed download requests must not forward the API credential.
        response = await request(location, {});
      }
      if (response.status !== 200) throw new GitHubPending("download");
      return bytes(response, maximum);
    },
  };
}
export async function get(transport: GitHubTransport, path: string) {
  const reply = await transport.json("GET", path);
  if (reply.status !== 200) throw new WriterFault("native-read-unconfirmed");
  return reply.data;
}
type RepositoryBinding = { repository: string; repositoryId: number };
/** Accept native name/ID aliases only under a caller's already verified repository binding. */
function collectionUrl(initial: URL, binding: RepositoryBinding) {
  const prefixes = [
    `/repos/${binding.repository}`,
    `/repositories/${nativeId.parse(binding.repositoryId)}`,
  ];
  const prefix = prefixes.find((value) => initial.pathname.startsWith(`${value}/`));
  const suffix = prefix ? initial.pathname.slice(prefix.length) : "";
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(binding.repository) ||
    !prefix ||
    !/^\/(labels|issues|pulls|issues\/comments|issues\/[1-9][0-9]*\/(comments|sub_issues|dependencies\/(blocking|blocked_by))|releases\/[1-9][0-9]*\/assets)$/.test(
      suffix,
    )
  )
    throw new WriterFault("pagination-incomplete");
  const parameters = (url: URL) => {
    if (new Set(url.searchParams.keys()).size !== [...url.searchParams].length)
      throw new WriterFault("pagination-incomplete");
    const filters = new URLSearchParams(url.search);
    for (const key of ["page", "after", "before"]) filters.delete(key);
    filters.sort();
    return filters.toString();
  };
  const filters = parameters(initial);
  return (url: URL, relation?: string) => {
    const page = url.searchParams.get("page");
    const after = url.searchParams.get("after"),
      before = url.searchParams.get("before");
    if (
      url.origin !== API ||
      url.username ||
      url.password ||
      url.hash ||
      !prefixes.some((prefix) => url.pathname === prefix + suffix) ||
      parameters(url) !== filters ||
      !page ||
      !/^[1-9][0-9]*$/.test(page) ||
      !Number.isSafeInteger(Number(page)) ||
      (after !== null && before !== null) ||
      ((after !== null || before !== null) && suffix !== "/issues") ||
      (after !== null && relation !== "next" && relation !== "last") ||
      (before !== null && relation !== "prev" && relation !== "first") ||
      [after, before].some(
        (cursor) =>
          cursor !== null &&
          (cursor.length === 0 || cursor.length > 2048 || !/^[!-~]+$/.test(cursor)),
      )
    )
      throw new WriterFault("pagination-incomplete");
  };
}
/** Pin every native Link to the selected collection, filters and page sequence. */
function nextPage(
  link: string | null,
  current: URL,
  count: number,
  knownLast: number | undefined,
  validate: ReturnType<typeof collectionUrl>,
) {
  if (link === null) {
    if (knownLast !== undefined && Number(current.searchParams.get("page")) !== knownLast)
      throw new WriterFault("pagination-incomplete");
    return { next: null, last: knownLast };
  }
  const relations = new Map<string, URL>();
  for (const part of link.split(",")) {
    const match = /^\s*<([^<>]+)>;\s*rel="(next|prev|first|last)"\s*$/.exec(part);
    if (!match || relations.has(match[2] ?? "")) throw new WriterFault("pagination-incomplete");
    const target = match[1] ?? "";
    // WHATWG URL parsing silently strips raw controls; reject before it can alter a cursor.
    if ([...target].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127))
      throw new WriterFault("pagination-incomplete");
    const url = new URL(target);
    validate(url, match[2]);
    relations.set(match[2] ?? "", url);
  }
  const next = relations.get("next");
  const page = Number(current.searchParams.get("page"));
  if (
    (relations.has("prev") &&
      (page === 1 || Number(relations.get("prev")?.searchParams.get("page")) !== page - 1)) ||
    (relations.has("first") && Number(relations.get("first")?.searchParams.get("page")) !== 1) ||
    (count === 0 && next !== undefined)
  )
    throw new WriterFault("pagination-incomplete");
  if (next && Number(next.searchParams.get("page")) !== page + 1)
    throw new WriterFault("pagination-incomplete");
  if (
    !next &&
    relations.has("last") &&
    Number(relations.get("last")?.searchParams.get("page")) > page
  )
    throw new WriterFault("pagination-incomplete");
  const last = relations.has("last")
    ? Number(relations.get("last")?.searchParams.get("page"))
    : knownLast;
  if (
    (last !== undefined && (page > last || (!next && page !== last) || (next && page >= last))) ||
    (knownLast !== undefined && last !== knownLast)
  )
    throw new WriterFault("pagination-incomplete");
  return { next: next ?? null, last };
}
export async function pages<T extends { id: number }>(
  transport: GitHubTransport,
  path: string,
  schema: z.ZodType<T>,
  binding: RepositoryBinding,
): Promise<T[]> {
  let url: URL | null = new URL(path, API);
  if (new Set(url.searchParams.keys()).size !== [...url.searchParams].length)
    throw new WriterFault("pagination-incomplete");
  url.searchParams.set("per_page", "100");
  url.searchParams.set("page", "1");
  const validate = collectionUrl(url, binding);
  validate(url);
  let knownLast: number | undefined;
  const all: T[] = [],
    ids = new Set<number>(),
    cursors = new Set<string>();
  for (let page = 0; url && page < 100; page++) {
    const response = await transport.json("GET", `${url.pathname}${url.search}`);
    if (response.status !== 200) throw new WriterFault("pagination-incomplete");
    const rows = z.array(schema).max(100).parse(response.data);
    for (const row of rows) {
      if (ids.has(row.id)) throw new WriterFault("pagination-incomplete");
      ids.add(row.id);
      all.push(row);
    }
    const pagination = nextPage(response.link, url, rows.length, knownLast, validate);
    knownLast = pagination.last;
    url = pagination.next;
    const cursor = url?.searchParams.get("after");
    if (cursor) {
      if (cursors.has(cursor)) throw new WriterFault("pagination-incomplete");
      cursors.add(cursor);
    }
    if (url && rows.length === 0) throw new WriterFault("pagination-incomplete");
  }
  if (url) throw new WriterFault("pagination-incomplete");
  return all;
}
