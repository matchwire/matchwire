import type { RouteConfigEntry } from "@react-router/dev/routes";
import { createStaticHandler, RouterContextProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { idPathCasing, lowerCaseIdPath } from "./id-path-casing.server";
import { middleware as rootMiddleware } from "./root";
import { coreRoutes } from "./routes";

const UPPER = "3F2B8C1A-9D4E-4F60-A1B2-C3D4E5F60718";
const LOWER = UPPER.toLowerCase();
const OTHER_UPPER = "0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D";
const OTHER_LOWER = OTHER_UPPER.toLowerCase();

describe("lowerCaseIdPath", () => {
  it("lowers every segment that is a uuid from end to end and nothing else of the path", () => {
    expect(lowerCaseIdPath(`/pools/${UPPER}`)).toBe(`/pools/${LOWER}`);
    expect(lowerCaseIdPath(`/Jobs/${UPPER}/Pipeline/${OTHER_UPPER}/`)).toBe(
      `/Jobs/${LOWER}/Pipeline/${OTHER_LOWER}/`,
    );
    // One capital is enough, and the lower-case half of a mixed path is kept.
    expect(lowerCaseIdPath(`/jobs/${LOWER}/pipeline/${OTHER_LOWER.replace("a", "A")}`)).toBe(
      `/jobs/${LOWER}/pipeline/${OTHER_LOWER}`,
    );
  });

  it("answers null for a path already so spelled — the address it sends to is never sent on again", () => {
    for (const path of [`/pools/${UPPER}`, `/jobs/${UPPER}/pipeline/${OTHER_UPPER}`]) {
      const lowered = lowerCaseIdPath(path);
      expect(lowered).not.toBeNull();
      expect(lowerCaseIdPath(lowered ?? "")).toBeNull();
    }
    expect(lowerCaseIdPath("/")).toBeNull();
    expect(lowerCaseIdPath("/Signin")).toBeNull();
    expect(lowerCaseIdPath(`/pools/${LOWER}`)).toBeNull();
  });

  it("leaves a uuid that is only part of a segment, and a segment that only looks like one", () => {
    expect(lowerCaseIdPath(`/${UPPER}.txt`)).toBeNull();
    expect(lowerCaseIdPath(`/sitemap-jobs/${UPPER}.xml`)).toBeNull();
    expect(lowerCaseIdPath(`/pools/x${UPPER}`)).toBeNull();
    expect(lowerCaseIdPath(`/pools/${UPPER.replaceAll("-", "")}`)).toBeNull();
    expect(lowerCaseIdPath(`/pools/${UPPER.slice(0, -1)}G`)).toBeNull();
    expect(lowerCaseIdPath("/pools/%E0%A4%A")).toBeNull();
  });

  it("reads a segment as the router reads a parameter, so an escaped capital is no way around", () => {
    expect(lowerCaseIdPath(`/pools/%33${UPPER.slice(1)}`)).toBe(`/pools/${LOWER}`);
    expect(lowerCaseIdPath(`/pools/%33${LOWER.slice(1)}`)).toBe(`/pools/${LOWER}`);
  });

  it("never answers a path a browser would read as another host", () => {
    expect(lowerCaseIdPath(`//elsewhere.example/${UPPER}`)).toBe(`/elsewhere.example/${LOWER}`);
    expect(lowerCaseIdPath(`///elsewhere.example/${UPPER}`)).toBe(`/elsewhere.example/${LOWER}`);
  });
});

describe("idPathCasing", () => {
  const answer = (address: string, page = address, init: RequestInit = {}) =>
    idPathCasing({
      request: new Request(`https://example.test${address}`, init),
      url: new URL(`https://example.test${page}`),
    });

  it("sends an upper-case path to the lower-case one with 308, the query byte for byte", () => {
    const query = "?job=ABCDEF01-2345-4678-9ABC-DEF012345678&code=AbC%20d+e&state=X%2FY&flag";
    const response = answer(`/pools/${UPPER}${query}`);
    expect(response?.status).toBe(308);
    expect(response?.headers.get("Location")).toBe(`/pools/${LOWER}${query}`);
    // Every method: 308 is the redirect that keeps the method and the body.
    for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
      const other = answer(`/pools/${UPPER}`, `/pools/${UPPER}`, { method });
      expect(other?.status, method).toBe(308);
      expect(other?.headers.get("Location"), method).toBe(`/pools/${LOWER}`);
    }
  });

  it("lets a lower-case path through, whatever its query spells", () => {
    expect(answer(`/pools/${LOWER}?job=${UPPER}`)).toBeUndefined();
    expect(answer(`/org/connections/google/callback?code=${UPPER}&state=${UPPER}`)).toBeUndefined();
    expect(answer("/api/health")).toBeUndefined();
  });

  it("answers the client router's data request with the page's address, as an ordinary move", () => {
    const response = answer(
      `/pools/${UPPER}.data?tab=a%20b&_routes=routes%2Fpool-detail`,
      `/pools/${UPPER}?tab=a+b`,
    );
    expect(response?.status).toBe(308);
    expect(response?.headers.get("Location")).toBe(`/pools/${LOWER}?tab=a%20b`);
    // Not a replacement: the page the person came from stays one step back.
    expect(response?.headers.get("X-Remix-Replace")).toBeNull();
    expect(
      answer(`/pools/${UPPER}.data?_routes=root`, `/pools/${UPPER}`)?.headers.get("Location"),
    ).toBe(`/pools/${LOWER}`);
  });
});

/**
 * The rule and the route table, held together: for every route of the core
 * table that takes a parameter, an address with a capital-letter uuid in each
 * parameter is sent to the address with lower-case ones. A parameter that is
 * only part of its segment is another name, not an id, and is spelled below
 * with why.
 *
 * What this walk does not see: a splat's segments (the two auth realms, the
 * sitemap pages, the catch-all), which take the same rule by shape; routes an
 * EE module adds, which take it by shape as well; and an id a route reads
 * from the query or a form.
 */
const PART_OF_A_NAME: Record<string, string> = {
  ":indexNowKey.txt": "the IndexNow key's file name; the key is compared as the operator wrote it",
};

/** The full path of every route of the table that has one, nesting resolved. */
function walk(entries: RouteConfigEntry[], parent = ""): string[] {
  return entries.flatMap((entry) => {
    const path = [parent, entry.path].filter(Boolean).join("/");
    return [...(entry.path ? [path] : []), ...walk(entry.children ?? [], path)];
  });
}

describe("the rule over the core route table", () => {
  const PARAMETER = /:[\w-]+\??/g;
  const withParameters = walk(coreRoutes).filter((path) => path.includes(":"));

  it("sends every route that takes a parameter to its lower-case address", () => {
    // Not vacuous: the walk reaches the table, down to nested routes.
    expect(withParameters.length).toBeGreaterThan(30);
    expect(withParameters).toContain(
      "evaluation-requests/:requestId/candidates/:personId/materials/:sourceId/open",
    );
    const exempt: string[] = [];
    for (const path of withParameters) {
      const upper = `/${path.replace(PARAMETER, UPPER)}`;
      const lower = `/${path.replace(PARAMETER, LOWER)}`;
      if (path in PART_OF_A_NAME) {
        exempt.push(path);
        expect(lowerCaseIdPath(upper), path).toBeNull();
        continue;
      }
      expect(lowerCaseIdPath(upper), path).toBe(lower);
    }
    expect(exempt).toEqual(Object.keys(PART_OF_A_NAME));
  });
});

describe("the root middleware", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const loader = vi.fn(() => null);
  const action = vi.fn(() => null);

  /** The production chain as the root's middleware, a page under it. */
  async function ask(request: Request): Promise<Response> {
    loader.mockClear();
    action.mockClear();
    const handler = createStaticHandler([
      {
        id: "root",
        path: "/",
        middleware: rootMiddleware as never,
        children: [{ id: "pool", path: "pools/:poolId", loader, action }],
      },
    ]);
    const answered = await handler.query(request, {
      requestContext: new RouterContextProvider(),
      generateMiddlewareResponse: async (query) => {
        const result = await query(request);
        return result instanceof Response ? result : new Response(null, { status: 200 });
      },
    });
    if (!(answered instanceof Response)) throw new Error("the chain answered no response");
    return answered;
  }

  it("answers an upper-case path before the route's loader or action runs, and a lower-case one reaches them", async () => {
    const read = await ask(new Request(`https://example.test/pools/${UPPER}?tab=members`));
    expect(read.status).toBe(308);
    expect(read.headers.get("Location")).toBe(`/pools/${LOWER}?tab=members`);
    expect(loader).not.toHaveBeenCalled();

    const form = { method: "POST", body: new URLSearchParams({ intent: "rename" }) };
    const write = await ask(new Request(`https://example.test/pools/${UPPER}`, form));
    expect(write.status).toBe(308);
    expect(action).not.toHaveBeenCalled();

    expect((await ask(new Request(`https://example.test/pools/${LOWER}`))).status).toBe(200);
    expect(loader).toHaveBeenCalledTimes(1);
    expect((await ask(new Request(`https://example.test/pools/${LOWER}`, form))).status).toBe(200);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("stands behind the gates that refuse a request whatever its spelling", async () => {
    const json = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
    expect((await ask(new Request(`https://example.test/pools/${UPPER}`, json))).status).toBe(415);
    vi.stubEnv("MW_BASIC_AUTH", "preview:secret");
    expect((await ask(new Request(`https://example.test/pools/${UPPER}`))).status).toBe(401);
  });
});
