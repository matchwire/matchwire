import { createStaticHandler, type RouteObject } from "react-router";
import { describe, expect, it } from "vitest";
import { EDITION_WEB_BUILD_KEY, editionWebBuildDefine } from "../edition-web-routes";
import { createFormContentTypeGate } from "./content-type-gate.server";
import { parseEditionWebBuild } from "./edition-web-build.server";

/**
 * The gate of a build that joined an EE module's routes: a route whose entry
 * declared `formContentTypeGate: "exempt"` passes with any body, and nothing
 * else changes. The build's fact is taken from its writer and read by its
 * reader, so the three pieces are held together here.
 */

const DECLARED = "test-ee-route/v2/*";
const UNDECLARED = "test-ee-other";

function buildWith(routes: { id: string; path: string; formContentTypeGate?: "exempt" }[]) {
  const define = editionWebBuildDefine(
    { MW_EE_WEB_MODULE: "test-ee-web-module" },
    routes.map((route) => ({ ...route, file: "/test-ee-route.tsx" })),
  );
  return parseEditionWebBuild(JSON.parse(define[EDITION_WEB_BUILD_KEY] ?? ""));
}

/** Two undeclared routes whose URLs begin like the one core path that is exempt by prefix. */
const BESIDE_CORE_EXEMPT = "api/job-frame-countx";
const UNDER_CORE_EXEMPT = "api/job-frame-count/test-ee-route";

const BUILD = buildWith([
  { id: "test-ee-route", path: DECLARED, formContentTypeGate: "exempt" },
  { id: "test-ee-other", path: UNDECLARED },
  { id: "test-ee-beside", path: BESIDE_CORE_EXEMPT },
  { id: "test-ee-under", path: UNDER_CORE_EXEMPT },
]);

function args(method: string, path: string, pattern: string | undefined, contentType?: string) {
  return {
    request: new Request(`https://example.test${path}`, {
      method,
      headers: contentType === undefined ? {} : { "Content-Type": contentType },
    }),
    params: {},
    ...(pattern === undefined ? {} : { pattern }),
  };
}

const next = () => Promise.resolve(new Response("ok"));

describe("createFormContentTypeGate", () => {
  const gate = createFormContentTypeGate(BUILD);

  it.each([
    ["as the table spells it", DECLARED],
    ["with a leading slash", `/${DECLARED}`],
  ])("passes a declared route's JSON POST and bodyless DELETE: pattern %s", (_name, pattern) => {
    const post = args("POST", "/test-ee-route/v2/Users", pattern, "application/json");
    expect(gate(post, next)).toBeUndefined();
    expect(gate(args("DELETE", "/test-ee-route/v2/Users/1", pattern), next)).toBeUndefined();
  });

  it.each([
    ["an undeclared route of the same module", UNDECLARED, "/test-ee-other"],
    ["no pattern at all", undefined, "/test-ee-route/v2/Users"],
    ["a route beside the declared one", "test-ee-route/v2", "/test-ee-route/v2"],
    [
      "a route under the declared one's prefix",
      "test-ee-route/v2/users/:id",
      "/test-ee-route/v2/users/1",
    ],
    ["a core route", "jobs/:jobId", "/jobs/1"],
    ["an undeclared route beside a core exempt path", BESIDE_CORE_EXEMPT, `/${BESIDE_CORE_EXEMPT}`],
    ["an undeclared route under a core exempt path", UNDER_CORE_EXEMPT, `/${UNDER_CORE_EXEMPT}`],
    ["the declared pattern with two leading slashes", `//${DECLARED}`, "/test-ee-route/v2/Users"],
  ])("answers 415 for %s", (_name, pattern, path) => {
    expect(gate(args("POST", path, pattern, "application/json"), next)?.status).toBe(415);
    expect(gate(args("DELETE", path, pattern), next)?.status).toBe(415);
  });

  it("passes the core's key-file route in a build with the module, and not a module route spelled the same", () => {
    const json = (pattern: string) => args("POST", "/a1b2c3d4.txt", pattern, "application/json");
    expect(gate(json(":indexNowKey.txt"), next)).toBeUndefined();
    expect(gate(json("/:indexNowKey.txt"), next)).toBeUndefined();
    const spelledByModule = createFormContentTypeGate(
      buildWith([{ id: "test-ee-route", path: ":indexNowKey.txt" }]),
    );
    expect(spelledByModule(json(":indexNowKey.txt"), next)?.status).toBe(415);
  });

  it.each([
    ["a build made without the module", null],
    ["a build whose module added no route", buildWith([])],
    ["a build whose module declared nothing", buildWith([{ id: "test-ee-route", path: DECLARED }])],
  ])("answers 415 on the same pattern in %s", (_name, build) => {
    const undeclared = createFormContentTypeGate(build);
    const post = args("POST", "/test-ee-route/v2/Users", DECLARED, "application/json");
    expect(undeclared(post, next)?.status).toBe(415);
  });

  it.each([
    ["the core's JSON resource", "api/job-frame-count", "/api/job-frame-count"],
    ["the same resource's data URL", "api/job-frame-count", "/api/job-frame-count.data"],
    ["the candidate realm's auth handler", "api/auth/*", "/api/auth/sign-in/email"],
    ["a core exempt path with no pattern handed over", undefined, "/api/job-frame-count"],
  ])("keeps the core's own exemption in a build with the module: %s", (_name, pattern, path) => {
    expect(gate(args("POST", path, pattern, "application/json"), next)).toBeUndefined();
  });

  it("leaves a form body and a bodyless read alone, declared or not", () => {
    const form = "application/x-www-form-urlencoded";
    expect(gate(args("POST", "/test-ee-other", UNDECLARED, form), next)).toBeUndefined();
    expect(gate(args("GET", "/test-ee-other", UNDECLARED), next)).toBeUndefined();
  });
});

describe("the gate as root middleware of a real React Router handler", () => {
  const reached: string[] = [];
  const answer = (name: string) => () => {
    reached.push(name);
    return new Response(name, { status: name === "catch-all" ? 404 : 200 });
  };
  // The app's shape: a pathless root carrying the middleware, the module's two
  // routes in front of the catch-all.
  const routes: RouteObject[] = [
    {
      id: "root",
      middleware: [createFormContentTypeGate(BUILD)],
      children: [
        { id: "test-ee-route", path: DECLARED, action: answer("declared") },
        { id: "test-ee-other", path: UNDECLARED, action: answer("undeclared") },
        { id: "test-ee-beside", path: BESIDE_CORE_EXEMPT, action: answer("undeclared") },
        { id: "test-ee-under", path: UNDER_CORE_EXEMPT, action: answer("undeclared") },
        { id: "core-exempt", path: "api/job-frame-count", action: answer("core") },
        { id: "not-found", path: "*", action: answer("catch-all") },
      ],
    },
  ];
  const handler = createStaticHandler(routes);

  async function post(path: string): Promise<{ status: number; body: string; reached: string[] }> {
    reached.length = 0;
    const request = new Request(`https://example.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const response = await handler.queryRoute(request, {
      generateMiddlewareResponse: async (queryRoute) => (await queryRoute(request)) as Response,
    });
    if (!(response instanceof Response)) throw new Error("the handler did not answer a Response");
    return { status: response.status, body: await response.text(), reached: [...reached] };
  }

  it.each([
    "/test-ee-route/v2/Users",
    "/test-ee-route/v2/Users/abc",
    "/TEST-EE-ROUTE/V2/Users",
    "/test-ee-route/v2/Users/",
    "/test-ee-route/v2",
  ])("a JSON POST to the declared route reaches its action: %s", async (path) => {
    expect(await post(path)).toEqual({ status: 200, body: "declared", reached: ["declared"] });
  });

  it.each([
    "/test-ee-other",
    "/TEST-EE-OTHER",
    "/test-ee-other/",
    `/${BESIDE_CORE_EXEMPT}`,
    `/${UNDER_CORE_EXEMPT}`,
  ])("a JSON POST to the undeclared route is answered 415 before its action: %s", async (path) => {
    const answered = await post(path);
    expect(answered.status).toBe(415);
    expect(answered.reached).toEqual([]);
  });

  it("a JSON POST to the core's exempt path still reaches the core's action", async () => {
    expect(await post("/api/job-frame-count")).toEqual({
      status: 200,
      body: "core",
      reached: ["core"],
    });
  });

  it.each(["/test-ee-route", "/test-ee-route/v3/Users", "/test-ee-other/more", "/no-such-path"])(
    "a JSON POST to a path no route answers still falls to the catch-all: %s",
    async (path) => {
      expect(await post(path)).toEqual({ status: 404, body: "catch-all", reached: ["catch-all"] });
    },
  );
});
