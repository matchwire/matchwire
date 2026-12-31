import { EventEmitter } from "node:events";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { coreRoutes } from "./app/routes";
import { accessLog, accessLogLine, routeShape, routeTree, UNMATCHED } from "./server-access-log";

/**
 * A fixed route manifest in the shape the server build carries: a root, an
 * index, a path parameter, a splat under a prefix, a parameter under a
 * pathless layout, and the catch-all.
 */
const MANIFEST = {
  root: { id: "root", path: "" },
  "routes/home": { id: "routes/home", parentId: "root", index: true },
  "routes/org-invite": { id: "routes/org-invite", parentId: "root", path: "org/invite" },
  "routes/message-thread": {
    id: "routes/message-thread",
    parentId: "root",
    path: "messages/:threadId",
  },
  "routes/api-auth": { id: "routes/api-auth", parentId: "root", path: "api/auth/*" },
  "layouts/shell": { id: "layouts/shell", parentId: "root" },
  "routes/search": { id: "routes/search", parentId: "layouts/shell", path: "search/:jobId" },
  "routes/catch-all": { id: "routes/catch-all", parentId: "root", path: "*" },
};

const tree = routeTree(MANIFEST);

/** The same manifest without its catch-all — an EE bundle's shape. */
const treeWithoutCatchAll = routeTree(
  Object.fromEntries(Object.entries(MANIFEST).filter(([id]) => id !== "routes/catch-all")),
);

/**
 * Path values: no `/`, `?`, `#` or `%` (encoding is its own case), opening
 * with `~` — a character no route shape contains, so a value's absence from
 * the written shape is a real absence and not a one-letter coincidence.
 */
const segment = fc.stringMatching(/^~[A-Za-z0-9._~!$&'()*+,;=:@-]{1,24}$/);

function fakeResponse(headers: Record<string, string | number> = {}) {
  const res = new EventEmitter() as EventEmitter & {
    headersSent: boolean;
    statusCode: number;
    getHeader: (name: string) => string | number | undefined;
  };
  res.headersSent = true;
  res.statusCode = 200;
  res.getHeader = (name) => headers[name.toLowerCase()];
  return res;
}

describe("routeShape", () => {
  it.each([
    ["/", "/"],
    ["/org/invite", "/org/invite"],
    ["/org/invite/", "/org/invite"],
    ["/messages/abc123", "/messages/:threadId"],
    ["/messages/abc123/", "/messages/:threadId"],
    ["/api/auth/reset-password/x", "/api/auth/*"],
    ["/api/auth/callback/google", "/api/auth/*"],
    ["/search/42", "/search/:jobId"],
    ["/nope/zzz", "/*"],
  ])("%s is written as %s", (pathname, shape) => {
    expect(routeShape(tree, pathname)).toBe(shape);
  });

  it("keeps the data-request suffix on the shape, in React Router's two spellings", () => {
    expect(routeShape(tree, "/search/42.data")).toBe("/search/:jobId.data");
    expect(routeShape(tree, "/_.data")).toBe("/_.data");
    expect(routeShape(tree, "/messages/abc/_.data")).toBe("/messages/:threadId/_.data");
  });

  it("writes the IndexNow key file's request as the route's shape, never the key in its name", () => {
    const KEY = "indexnow-key-for-tests-0001";
    // The path below is the one the core table registers the key file under.
    expect(coreRoutes.map((entry) => entry.path)).toContain(":indexNowKey.txt");
    const withKeyFile = routeTree({
      ...MANIFEST,
      "routes/indexnow-key": {
        id: "routes/indexnow-key",
        parentId: "root",
        path: ":indexNowKey.txt",
      },
    });
    for (const [pathname, shape] of [
      [`/${KEY}.txt`, "/:indexNowKey.txt"],
      [`/${KEY.toUpperCase()}.TXT`, "/:indexNowKey.txt"],
      [`/${KEY}.txt/`, "/:indexNowKey.txt"],
      [`/${KEY}.txt.data`, "/:indexNowKey.txt.data"],
      ["/indexnow-key.txt", "/:indexNowKey.txt"],
      [`/${KEY}`, "/*"],
      [`/${KEY}.txt.bak`, "/*"],
      [`/ja/${KEY}.txt`, "/*"],
    ] as const) {
      const written = routeShape(withKeyFile, pathname);
      expect(written).toBe(shape);
      expect(written.toLowerCase()).not.toContain(KEY);
      expect(
        accessLogLine({
          method: "GET",
          shape: written,
          status: 200,
          contentLength: "27",
          elapsedMs: 1,
        }).toLowerCase(),
      ).not.toContain(KEY);
    }
  });

  it("writes (unmatched) when no route matches, never the path", () => {
    expect(routeShape(treeWithoutCatchAll, "/nope/zzz")).toBe(UNMATCHED);
  });

  it("writes (unmatched) for a path that cannot be decoded, without warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(routeShape(tree, "/messages/%E0%A4%A")).toBe(UNMATCHED);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("never writes a path value: the parameter and splat names stand in", () => {
    fc.assert(
      fc.property(
        segment,
        fc.array(segment, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        (value, splatSegments, data) => {
          const suffix = data ? ".data" : "";
          const thread = routeShape(tree, `/messages/${value}${suffix}`);
          const search = routeShape(tree, `/search/${value}${suffix}`);
          const auth = routeShape(tree, `/api/auth/${splatSegments.join("/")}${suffix}`);
          expect(thread).toBe(`/messages/:threadId${suffix}`);
          expect(search).toBe(`/search/:jobId${suffix}`);
          expect(auth).toBe(`/api/auth/*${suffix}`);
          for (const written of [thread, search, auth]) {
            expect(written).not.toContain(value);
            for (const piece of splatSegments) expect(written).not.toContain(piece);
          }
        },
      ),
    );
  });

  it("is the same shape whatever the query string says", () => {
    fc.assert(
      fc.property(segment, segment, (value, queryValue) => {
        // Express hands the middleware `req.path` without the query; the
        // written line must hold neither the path value nor the query value.
        const lines: string[] = [];
        for (const [path, query] of [
          [`/messages/${value}`, `k=${queryValue}`],
          // The invitation link: its token rides the query alone (D-232).
          ["/org/invite", `token=${queryValue}`],
        ]) {
          const res = fakeResponse();
          accessLog(tree, (line) => lines.push(line))(
            { method: "GET", path, originalUrl: `${path}?${query}` } as never,
            res as never,
            vi.fn(),
          );
          res.emit("finish");
        }
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatch(/^GET \/messages\/:threadId 200 - - /);
        expect(lines[1]).toMatch(/^GET \/org\/invite 200 - - /);
        for (const line of lines) {
          expect(line).not.toContain(value);
          expect(line).not.toContain(queryValue);
        }
      }),
    );
  });
});

describe("accessLogLine", () => {
  it("writes morgan's tiny columns: method, shape, status, length, time", () => {
    expect(
      accessLogLine({
        method: "GET",
        shape: "/org/invite",
        status: 200,
        contentLength: "123",
        elapsedMs: 4.5,
      }),
    ).toBe("GET /org/invite 200 123 - 4.500 ms");
  });

  it("writes - for a missing content-length and for a response closed before its head", () => {
    expect(
      accessLogLine({ method: "POST", shape: "/*", status: "-", contentLength: "-", elapsedMs: 0 }),
    ).toBe("POST /* - - - 0.000 ms");
  });
});

describe("accessLog middleware", () => {
  it("writes one line on finish from the request path, never the query", () => {
    const lines: string[] = [];
    const middleware = accessLog(tree, (line) => lines.push(line));
    const next = vi.fn();
    const res = fakeResponse({ "content-length": 12 });
    middleware({ method: "GET", path: "/messages/secret-value" } as never, res as never, next);
    expect(next).toHaveBeenCalledOnce();
    expect(lines).toEqual([]);
    res.emit("finish");
    res.emit("close");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^GET \/messages\/:threadId 200 12 - \d+\.\d{3} ms$/);
    expect(lines[0]).not.toContain("secret-value");
  });

  it("writes the line once when the connection closes before the response finishes", () => {
    const lines: string[] = [];
    const middleware = accessLog(tree, (line) => lines.push(line));
    const res = fakeResponse();
    res.headersSent = false;
    middleware({ method: "POST", path: "/search/42" } as never, res as never, vi.fn());
    res.emit("close");
    res.emit("finish");
    expect(lines).toEqual([expect.stringMatching(/^POST \/search\/:jobId - - - \d+\.\d{3} ms$/)]);
  });
});
