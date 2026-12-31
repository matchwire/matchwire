import { fileURLToPath } from "node:url";
import { oneWebRoute } from "@matchwire/edition/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EDITION_WEB_BUILD_KEY, editionWebBuildDefine } from "../edition-web-routes";
import { editionWebBuild, parseEditionWebBuild } from "./edition-web-build.server";

const ROUTE_FILE = fileURLToPath(
  new URL("./testing/edition-web-route-fixture.tsx", import.meta.url),
);

/** What `import.meta.env.MW_EDITION_WEB_BUILD` holds in a build made with these routes. */
function written(routes: Parameters<typeof editionWebBuildDefine>[1]): string {
  const define = editionWebBuildDefine({ MW_EE_WEB_MODULE: "test-ee-web-module" }, routes);
  return JSON.parse(define[EDITION_WEB_BUILD_KEY] ?? "") as string;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the fact a build states about its EE web module", () => {
  it.each([
    ["nothing written", undefined],
    ["an empty value", ""],
  ])("reads %s as a build made without the module", (_name, value) => {
    expect(parseEditionWebBuild(value)).toBeNull();
  });

  it("reads back what the build wrote", () => {
    expect(parseEditionWebBuild(written([oneWebRoute(ROUTE_FILE)]))).toStrictEqual({
      routes: [{ id: "test-ee-route", path: "test-ee-route" }],
    });
    expect(parseEditionWebBuild(written([]))).toStrictEqual({ routes: [] });
  });

  it.each([
    ["not JSON", "{routes", /is not JSON/],
    ["JSON null", "null", /no `routes` array/],
    ["an object without routes", "{}", /no `routes` array/],
    ["routes that is an object", '{"routes":{}}', /no `routes` array/],
    ["a bare array", "[]", /no `routes` array/],
  ])("throws on a written value that is %s", (_name, value, message) => {
    expect(() => parseEditionWebBuild(value)).toThrow(message);
  });

  it("reads the running build's own value", () => {
    vi.stubEnv("MW_EDITION_WEB_BUILD", undefined);
    expect(editionWebBuild()).toBeNull();
    vi.stubEnv("MW_EDITION_WEB_BUILD", written([oneWebRoute(ROUTE_FILE)]));
    expect(editionWebBuild()).toStrictEqual({
      routes: [{ id: "test-ee-route", path: "test-ee-route" }],
    });
  });
});
