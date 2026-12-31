import { describe, expect, it } from "vitest";
import {
  documentPath,
  documentPathname,
  documentSearchParams,
  isDataRequestPath,
  withQuery,
} from "./document-request";

const get = (url: string) => new Request(`http://localhost${url}`);

describe("the document a request stands for", () => {
  it("a page request is its own document", () => {
    const request = get("/decisions/slot/abc?tab=log&_panel=1");
    expect(documentPathname(request)).toBe("/decisions/slot/abc");
    expect(documentSearchParams(request).toString()).toBe("tab=log&_panel=1");
  });

  it("a data request drops `.data` and `_routes`, and nothing else", () => {
    const request = get("/decisions.data?tab=log&_routes=routes%2Fdecisions&page=2");
    expect(documentPathname(request)).toBe("/decisions");
    expect(documentSearchParams(request).toString()).toBe("tab=log&page=2");
  });

  it("a trailing-slash path's data request is `/_.data`: the `_.data` goes, the slash stays", () => {
    // Spelled like React Router's `getNormalizedPath`, which reads the URLs
    // its `singleFetchUrl` writes: `/` → `/_.data`, `/org/` → `/org/_.data`.
    for (const [pathname, document] of [
      ["/_.data", "/"],
      ["/org/_.data", "/org/"],
      ["/org.data", "/org"],
      ["/decisions/x.data", "/decisions/x"],
      ["/decisions", "/decisions"],
      ["/_", "/_"],
      ["/org/_", "/org/_"],
    ] as const) {
      expect(documentPath(pathname), pathname).toBe(document);
    }
    const root = get("/_.data?settings=data&_routes=routes%2Fhome");
    expect(documentPathname(root)).toBe("/");
    expect(documentSearchParams(root).toString()).toBe("settings=data");
    expect(documentPathname(get("/org/_.data?_routes=routes%2Forg-home"))).toBe("/org/");
  });

  it("`_routes` on a page request is the visitor's own query and is kept", () => {
    expect(documentSearchParams(get("/decisions?_routes=x")).toString()).toBe("_routes=x");
  });

  it("isDataRequestPath reads the `.data` suffix exactly as React Router does", () => {
    for (const pathname of ["/x.data", "/_.data", "/org/_.data"]) {
      expect(isDataRequestPath(pathname), pathname).toBe(true);
    }
    // Case-sensitive and suffix-only: `/x.DATA` is a document path and so is
    // a `.data` segment followed by a slash.
    for (const pathname of ["/x", "/_", "/x.data/", "/x.DATA"]) {
      expect(isDataRequestPath(pathname), pathname).toBe(false);
    }
  });

  it("withQuery leaves no dangling `?`", () => {
    expect(withQuery("/org/decisions", new URLSearchParams())).toBe("/org/decisions");
    expect(withQuery("/org/decisions", new URLSearchParams("tab=log"))).toBe(
      "/org/decisions?tab=log",
    );
  });
});
