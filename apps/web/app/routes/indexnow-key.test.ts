import type { RouteConfigEntry } from "@react-router/dev/routes";
import { indexNowKeyFilePath } from "@matchwire/schema";
import { matchRoutes, type RouteObject } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formContentTypeGate } from "../content-type-gate.server";
import { indexingPolicy } from "../indexing.server";
import { previewGate } from "../preview-gate.server";
import { coreRoutes } from "../routes";
import type { Route } from "./+types/indexnow-key";
import { action, loader } from "./indexnow-key";

vi.mock("@matchwire/db", () => ({
  getDb: () => {
    throw new Error("the key file must not read the database");
  },
}));
afterEach(() => vi.unstubAllEnvs());

const KEY = "indexnow-key-for-tests-0001";
const ORIGIN = "https://jobs.test";
const KEY_FILE = `/${KEY}.txt`;
const FIXED_FILE = "/indexnow-key.txt";
const call = (request: Request) => loader({ request } as Route.LoaderArgs);
const get = (path: string, init?: RequestInit) => call(new Request(`${ORIGIN}${path}`, init));
/** A mutation as the server answers it: through the content-type gate, with the pattern the router matched. */
function mutate(path: string, method: string, headers: Record<string, string> = {}): Response {
  const request = new Request(`${ORIGIN}${path}`, { method, headers });
  const gated = formContentTypeGate({ request, params: {}, pattern: ":indexNowKey.txt" }, () =>
    Promise.resolve(undefined),
  );
  return gated ?? action({ request } as Route.ActionArgs);
}
const statusAndBody = async (response: Response) => [response.status, await response.text()];

/** The variables the deployment judgement reads, cleared: a production deployment. */
function stubProduction(...stated: [key?: string | undefined]) {
  const key = stated.length === 0 ? KEY : stated[0];
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "");
  vi.stubEnv("MW_DEPLOYMENT_ENV", "");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("MW_INDEXNOW_KEY", key);
}

/** The route table as the router matches it. */
function routeObjects(entries: RouteConfigEntry[]): RouteObject[] {
  return entries.map(
    (entry) =>
      ({
        path: entry.path,
        index: entry.index,
        caseSensitive: entry.caseSensitive,
        children: entry.children ? routeObjects(entry.children) : undefined,
      }) as RouteObject,
  );
}
const routeAnswering = (path: string) =>
  matchRoutes(routeObjects(coreRoutes), path)
    ?.flatMap((match) => (match.route.path ? [match.route.path] : []))
    .join("/");

describe("the host's IndexNow key file", () => {
  it("is routed at every root <name>.txt nothing else answers, and nowhere else", () => {
    expect(indexNowKeyFilePath(KEY)).toBe(KEY_FILE);
    for (const path of [KEY_FILE, FIXED_FILE, `/${KEY}.TXT`, `/${KEY}.txt/`, "/a1b2c3d4.txt"]) {
      expect(routeAnswering(path), path).toBe(":indexNowKey.txt");
    }
    for (const path of [`/${KEY}`, `/${KEY}.txt.bak`, `/ja/${KEY}.txt`, `//${KEY}.txt`]) {
      expect(routeAnswering(path), path).toBe("*");
    }
    expect(routeAnswering("/robots.txt")).toBe("robots.txt");
  });

  it("answers the key and nothing else, as plain text, whoever asks", async () => {
    stubProduction(` ${KEY}\n`);
    const response = get(KEY_FILE, {
      headers: { Cookie: "session=whatever", Authorization: "Bearer x" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(await response.text()).toBe(KEY);
    const head = get(KEY_FILE, { method: "HEAD" });
    expect(await statusAndBody(head)).toEqual([200, ""]);
  });

  it.each(["a1b2c3d4", "A".repeat(128)])("serves a key of either length bound: %s", async (key) => {
    stubProduction(key);
    expect(await statusAndBody(get(`/${key}.txt`))).toEqual([200, key]);
    expect(await statusAndBody(get(FIXED_FILE))).toEqual([404, ""]);
  });

  it.each([
    ["the fixed file", FIXED_FILE],
    ["the suffix in another case", `/${KEY}.TXT`],
    ["a trailing slash", `/${KEY}.txt/`],
    ["the key in another case", `/${KEY.toUpperCase()}.txt`],
    ["one letter of the key in another case", `/I${KEY.slice(1)}.txt`],
    ["another name of a key's shape", "/a1b2c3d4e5f6.txt"],
    ["the key with one more character", `/${KEY}0.txt`],
    ["the key percent-encoded", `/%69${KEY.slice(1)}.txt`],
    ["a query on the fixed file", `${FIXED_FILE}?key=${KEY}`],
    ["a percent-encoded dot", `/${KEY}%2Etxt`],
    ["a data request's spelling", `/${KEY}.txt.data`],
  ])("answers 404 with no body for %s, key or not", async (_, path) => {
    stubProduction();
    expect(await statusAndBody(get(path))).toEqual([404, ""]);
    expect(await statusAndBody(get(path, { method: "HEAD" }))).toEqual([404, ""]);
  });

  // The loader sees the resolved path; the server refuses these spellings before it (server-root-text-file.ts).
  it("reads the path as the URL parser leaves it — dot segments resolved — and nothing behind it", async () => {
    stubProduction();
    for (const path of [
      `${KEY_FILE}?x=1`,
      `/./${KEY}.txt`,
      `/a/../${KEY}.txt`,
      `/%2e/${KEY}.txt`,
    ]) {
      expect(await statusAndBody(get(path)), path).toEqual([200, KEY]);
    }
  });

  it.each([
    ["no key", undefined],
    ["an empty key", ""],
    ["a key of seven characters", "a1b2c3d"],
    ["a key of 129 characters", "a".repeat(129)],
    ["a value with an underscore", "a1b2c3d4_"],
    ["a value with other characters", `${KEY}/../x`],
    ["the fixed file's stem", "indexnow-key"],
  ])("answers 404 with no body everywhere for %s", async (_, value) => {
    stubProduction(value);
    const named = value === undefined || value === "" ? KEY_FILE : `/${value}.txt`;
    for (const path of [named, KEY_FILE, FIXED_FILE]) {
      expect(await statusAndBody(get(path)), path).toEqual([404, ""]);
      expect(mutate(path, "POST").status, path).toBe(404);
    }
  });

  // Two rows of deployment-indexing.test.ts that are not production: the
  // route reads that one predicate, whose table holds the rest.
  it.each([
    [undefined, undefined, "development"],
    ["production", "pr-owned", "production"],
  ])("serves no key outside production: %s / %s / %s", async (deployment, railway, node) => {
    vi.stubEnv("MW_INDEXNOW_KEY", KEY);
    vi.stubEnv("MW_DEPLOYMENT_ENV", deployment ?? "");
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", railway ?? "");
    vi.stubEnv("NODE_ENV", node);
    expect(await statusAndBody(get(KEY_FILE))).toEqual([404, ""]);
    expect(await statusAndBody(get(FIXED_FILE))).toEqual([404, ""]);
    expect(mutate(KEY_FILE, "POST").status).toBe(404);
  });

  it.each(["POST", "PUT", "DELETE"])(
    "refuses %s where the key file is, and finds nothing anywhere else",
    async (method) => {
      stubProduction();
      const refused = mutate(KEY_FILE, method);
      expect([refused.status, refused.headers.get("allow"), await refused.text()]).toEqual([
        405,
        "GET, HEAD",
        "",
      ]);
      for (const path of [FIXED_FILE, `/${KEY}.TXT`, "/a1b2c3d4e5f6.txt"]) {
        const missing = mutate(path, method);
        expect([missing.status, missing.headers.get("allow"), await missing.text()]).toEqual([
          404,
          null,
          "",
        ]);
      }
      // Whatever body the request states: no 415 hints at a surface here.
      for (const type of ["application/json", "application/x-www-form-urlencoded"]) {
        expect(mutate(KEY_FILE, method, { "Content-Type": type }).status).toBe(405);
        expect(mutate(FIXED_FILE, method, { "Content-Type": type }).status).toBe(404);
      }
      vi.stubEnv("MW_INDEXNOW_KEY", "");
      expect(mutate(KEY_FILE, method).status).toBe(404);
    },
  );

  it("stays out of the index and behind the preview wall like every private resource", async () => {
    stubProduction();
    vi.stubEnv("MW_BASIC_AUTH", "test:credential");
    for (const authenticated of [false, true]) {
      const request = new Request(`https://preview.test${KEY_FILE}`, {
        headers: authenticated
          ? { Authorization: `Basic ${Buffer.from("test:credential").toString("base64")}` }
          : {},
      });
      const response = await indexingPolicy(
        { request },
        async () => (await previewGate({ request }, async () => call(request))) as Response,
      );
      expect(response.status).toBe(authenticated ? 200 : 401);
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
      expect(response.headers.get("cache-control")).toContain("no-store");
      const body = await response.text();
      if (authenticated) expect(body).toBe(KEY);
      else expect(body).not.toContain(KEY);
    }
  });
});
