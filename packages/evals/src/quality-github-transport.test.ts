import { expect, test, vi } from "vitest";
import { z } from "zod";
import { API, connectGitHub, pages, type GitHubTransport } from "./quality-github-transport";
const schema = z.object({ id: z.number() });
const path = "/repos/test/repo/issues";
const link = (page: number, suffix = "") =>
  `<${API}${path}?per_page=100&page=${page}${suffix}>; rel="next"`;
function collection(replies: { data: unknown; link: string | null }[]) {
  const seen: string[] = [];
  const transport = {
    json: async (_: string, path: string) => {
      seen.push(path);
      return { status: 200, ...replies.shift() };
    },
  } as GitHubTransport;
  return { transport, seen };
}
test("all native pages include later markers", async () => {
  const f = collection([
    { data: [{ id: 1 }], link: link(2) },
    { data: [{ id: 2 }], link: null },
  ]);
  expect(await pages(f.transport, path, schema, binding)).toEqual([{ id: 1 }, { id: 2 }]);
  expect(f.seen).toHaveLength(2);
});
test.each([
  [{ data: [{ id: 1 }], link: link(3) }],
  [{ data: [{ id: 1 }], link: link(1) }],
  [{ data: [{ id: 1 }], link: link(2, "&labels=foreign") }],
  [{ data: [{ id: 1 }], link: link(2).replace("api.github.com", "evil.example") }],
  [
    { data: [{ id: 1 }], link: link(2) },
    { data: [{ id: 1 }], link: null },
  ],
  [
    { data: [{ id: 1 }], link: link(2) },
    { data: {}, link: null },
  ],
  [{ data: [], link: link(2) }],
])("incomplete native pages refuse %#", async (...replies) => {
  const f = collection(replies);
  await expect(pages(f.transport, path, schema, binding)).rejects.toThrow();
});
test.each([403, 404, 422, 429, 500])(
  "native %s cannot become successful mutation",
  async (status) => {
    const t = connectGitHub("synthetic", async () => new Response("{}", { status }));
    if (status === 404) expect((await t.json("GET", path)).status).toBe(404);
    else await expect(t.json("POST", path, {})).rejects.toThrow();
  },
);
test("credentials, origins, raw upload and credential-free bounded download", async () => {
  expect(() => connectGitHub(undefined)).toThrow();
  const seen: { url: string; init?: RequestInit }[] = [];
  const t = connectGitHub("synthetic", async (url, init) => {
    seen.push({ url: String(url), init });
    if (String(url).startsWith(API))
      return new Response(null, {
        status: 302,
        headers: { location: "https://release-assets.githubusercontent.com/signed" },
      });
    return new Response("full");
  });
  expect((await t.download("/repos/test/repo/releases/assets/1", 4)).toString()).toBe("full");
  expect(seen[1]?.init?.headers).toBeUndefined();
  await expect(t.download("//evil.example", 4)).rejects.toThrow();
  const oversized = connectGitHub("synthetic", async () => new Response("too long"));
  await expect(oversized.download(path, 2)).rejects.toThrow();
  for (const location of [
    "http://release-assets.githubusercontent.com/x",
    "https://evil.example/x",
    "https://u:p@release-assets.githubusercontent.com/x",
  ]) {
    const unsafe = connectGitHub(
      "synthetic",
      async () => new Response(null, { status: 302, headers: { location } }),
    );
    await expect(unsafe.download(path, 8)).rejects.toThrow();
  }
  const upload = connectGitHub("synthetic", async (_, init) => {
    expect(Buffer.from(init?.body as Uint8Array).toString()).toBe("full");
    return new Response("{}", { status: 201 });
  });
  await upload.upload(
    "https://uploads.github.com/repos/test/repo/releases/1/assets?name=x",
    Buffer.from("full"),
  );
});

test("a previously advertised final page cannot disappear", async () => {
  const f = collection([
    { data: [{ id: 1 }], link: `${link(2)}, ${link(3).replace('rel="next"', 'rel="last"')}` },
    { data: [{ id: 2 }], link: null },
  ]);
  await expect(pages(f.transport, path, schema, binding)).rejects.toThrow("pagination-incomplete");
});
test("native JSON POST explicitly declares its media type", async () => {
  const transport = connectGitHub("synthetic", async (_url, init) => {
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
    return new Response("{}", { status: 201 });
  });
  await transport.json("POST", path, { title: "synthetic" });
});

test.each(["prev", "first"])(
  "contradictory %s cannot turn an unread page into an empty collection",
  async (relation) => {
    const f = collection([{ data: [], link: link(2).replace('rel="next"', `rel="${relation}"`) }]);
    await expect(pages(f.transport, path, schema, binding)).rejects.toThrow(
      "pagination-incomplete",
    );
  },
);

const binding = { repository: "test/repo", repositoryId: 11 };
const rows = (length: number, offset = 0) =>
  Array.from({ length }, (_, id) => ({ id: id + offset }));
test.each([0, 99, 100])("a %i-row response without Link is terminal", async (size) => {
  const f = collection([{ data: rows(size), link: null }]);
  expect(await pages(f.transport, path, schema, binding)).toEqual(rows(size));
  expect(f.seen).toEqual([`${path}?per_page=100&page=1`]);
});
// Captured at per_page=1: numeric repository next/last on comments; Issue next
// page=2&after=Y3Vyc29yOnYyOpLPAAABoPmRauDPAAAAAVH17rI%3D and prev page=1&before=
// Y3Vyc29yOnYyOpLPAAABoPl4aIjPAAAAAVHxigo%3D. Below are deterministic 100-row adaptations.
test.each([0, 1, 100])(
  "numeric alias and opaque Issue cursors include 100+%i rows",
  async (size) => {
    const after = "Y3Vyc29yOnYyOpLPAAABoPmRauDPAAAAAVH17rI%3D";
    const next = `/repositories/11/issues?per_page=100&page=2&after=${after}`;
    const f = collection([
      { data: rows(100), link: `<${API}${next}>; rel="next"` },
      {
        data: rows(size, 100),
        link:
          "<" +
          API +
          '/repositories/11/issues?per_page=100&page=1&before=Y3Vyc29yOnYyOpLPAAABoPl4aIjPAAAAAVHxigo%3D>; rel="prev"',
      },
    ]);
    expect(await pages(f.transport, path, schema, binding)).toEqual(rows(100 + size));
    expect(f.seen).toEqual([`${path}?per_page=100&page=1`, next]);
  },
);

test.each([
  "/issues",
  "/issues/1/comments",
  "/releases/22/assets",
  "/issues/1/sub_issues",
  "/issues/1/dependencies/blocking",
  "/issues/1/dependencies/blocked_by",
])("name to numeric alias and full terminal: %s", async (suffix) => {
  const first = `/repos/test/repo${suffix}?per_page=100&page=1`;
  const second = `/repositories/11${suffix}?page=2&per_page=100`;
  const f = collection([
    { data: rows(100), link: `<${API}${second}>; rel="next", <${API}${second}>; rel="last"` },
    { data: rows(100, 100), link: `<${API}${first}>; rel="prev", <${API}${first}>; rel="first"` },
  ]);
  expect(await pages(f.transport, first, schema, binding)).toEqual(rows(200));
  expect(f.seen).toEqual([first, second]);
});
test.each([
  "/repositories/12/issues?per_page=100&page=2",
  "/repos/other/repo/issues?per_page=100&page=2",
  "/repositories/11/issues/1/comments?per_page=100&page=2",
  "/repositories/11/issues?per_page=99&page=2",
  "/repositories/11/issues?per_page=100&page=2&state=open",
  "/repositories/11/issues?per_page=100&page=2&since=new",
  "/repositories/11/issues?per_page=100&page=2&page=2",
  "/repositories/11/issues?per_page=100&page=2&after=a&after=b",
  "/repositories/11/issues?per_page=100&page=2&after=a&before=b",
  "/repositories/11/issues?per_page=100&page=2&before=b",
  "/repositories/11/issues?per_page=100&page=2&after=",
  "/repositories/11/issues?per_page=100&page=2&after=%0A",
  ...["\t", "\r", "\n", " ", String.fromCharCode(0), String.fromCharCode(127)].map(
    (control) => `/repositories/11/issues?per_page=100&page=2&after=a${control}`,
  ),
  `/repositories/11/issues?per_page=100&page=2&after=${"a".repeat(2049)}`,
  "/repositories/11/issues?per_page=100&page=2&cursor=x",
  "/repositories/11/issues?per_page=100&page=9007199254740992",
  "/repositories/11/issues?per_page=100&page=2#fragment",
  "https://evil.example/repositories/11/issues?per_page=100&page=2",
  "http://api.github.com/repositories/11/issues?per_page=100&page=2",
  "https://user:pass@api.github.com/repositories/11/issues?per_page=100&page=2",
])("unsafe continuation never gets requested: %s", async (url) => {
  const f = collection([
    { data: rows(1), link: `<${url.startsWith("/") ? API + url : url}>; rel="next"` },
  ]);
  await expect(pages(f.transport, path, schema, binding)).rejects.toThrow();
  expect(f.seen).toEqual([`${path}?per_page=100&page=1`]);
});
test.each(["not-a-link", `${link(2)}, ${link(2)}`, link(2).replace('rel="next"', 'rel="other"')])(
  "malformed or duplicate relation is refused: %s",
  async (header) => {
    const f = collection([{ data: rows(1), link: header }]);
    await expect(pages(f.transport, path, schema, binding)).rejects.toThrow();
    expect(f.seen).toEqual([`${path}?per_page=100&page=1`]);
  },
);
test("filters remain pinned while opaque bytes are passed through unchanged", async () => {
  const next =
    "/repositories/11/issues?labels=a%2Cb&state=all&since=stamp&per_page=100&page=2&after=a%2Fb%2B%3D";
  const f = collection([
    { data: rows(1), link: `<${API}${next}>; rel="next"` },
    { data: rows(1, 1), link: null },
  ]);
  expect(
    await pages(f.transport, `${path}?labels=a%2Cb&state=all&since=stamp`, schema, binding),
  ).toHaveLength(2);
  expect(f.seen[1]).toBe(next);
});
test.each(["/issues/1/comments", "/releases/22/assets"])(
  "collection identity and cursor restriction: %s",
  async (suffix) => {
    for (const next of [suffix.replace(/1|22/, "99"), `${suffix}?after=a`]) {
      const target = next.includes("?") ? `${next}&` : `${next}?`;
      const f = collection([
        { data: rows(1), link: `<${API}/repositories/11${target}per_page=100&page=2>; rel="next"` },
      ]);
      await expect(
        pages(f.transport, `/repos/test/repo${suffix}`, schema, binding),
      ).rejects.toThrow();
      expect(f.seen).toHaveLength(1);
    }
  },
);
test("repeated forward cursors refuse before a third request", async () => {
  const f = collection(
    [2, 3].map((page) => ({ data: rows(1, page), link: link(page, "&after=opaque") })),
  );
  await expect(pages(f.transport, path, schema, binding)).rejects.toThrow();
  expect(f.seen).toEqual([
    `${path}?per_page=100&page=1`,
    `${path}?per_page=100&page=2&after=opaque`,
  ]);
});
test.each([false, true])("100 request bound, overflow=%s", async (overflow) => {
  const f = collection(
    Array.from({ length: 100 }, (_, i) => ({
      data: rows(100, i * 100),
      link: i < 99 || overflow ? link(i + 2) : null,
    })),
  );
  const result = pages(f.transport, path, schema, binding);
  if (overflow) await expect(result).rejects.toThrow();
  else expect(await result).toHaveLength(10000);
  expect(f.seen).toHaveLength(100);
});
test.each(["rows", "status", "lost", "last"])(
  "later %s failure cannot return a partial collection",
  async (fault) => {
    const f = collection([
      { data: rows(1), link: `${link(2)}, ${link(2).replace('rel="next"', 'rel="last"')}` },
      {
        data: fault === "rows" ? rows(101, 1) : rows(1, 1),
        link: fault === "last" ? link(3) : null,
      },
    ]);
    const json = f.transport.json;
    f.transport.json = async (...args) => {
      if (f.seen.length === 1 && fault === "lost") throw Error("lost");
      const result = await json(...args);
      return fault === "status" && f.seen.length === 2 ? { ...result, status: 404 } : result;
    };
    await expect(pages(f.transport, path, schema, binding)).rejects.toThrow();
  },
);
test("8MiB response boundary and no mutation retry", async () => {
  let calls = 0;
  const t = connectGitHub("synthetic", async () => {
    calls++;
    return new Response("x".repeat(8 * 1024 * 1024 + 1));
  });
  await expect(t.json("POST", path, {})).rejects.toThrow("capacity");
  expect(calls).toBe(1);
});
test.each([
  "/repos/foreign/repo/issues",
  "https://evil.example/repos/test/repo/issues",
  `${path}?page=1&page=2`,
])("invalid initial binding gets no request: %s", async (initial) => {
  const f = collection([]);
  await expect(pages(f.transport, initial, schema, binding)).rejects.toThrow();
  expect(f.seen).toEqual([]);
});

test("scoped issue updates use native PATCH", async () => {
  const fetcher = vi.fn(async (_url, init) => {
    expect(init?.method).toBe("PATCH");
    expect(init?.body).toBe(JSON.stringify({ title: "updated" }));
    return new Response("{}");
  });
  await connectGitHub("synthetic", fetcher).json("PATCH", `${path}/1`, { title: "updated" });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("each native request is bounded by its own timeout", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const fetcher = vi.fn(async () => new Response("{}"));
  try {
    await connectGitHub("synthetic", fetcher).json("GET", path);
    expect(timeout).toHaveBeenLastCalledWith(30_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    timeout.mockRestore();
  }
});
