import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStaticHandler } from "react-router";
import {
  FAVICON_DEFAULT_CACHE_CONTROL,
  FAVICON_FETCHED_CACHE_CONTROL,
  FAVICON_PATH,
} from "./favicon.server";
import { REST_CATALOG_CACHE_CONTROL, restCatalogHref } from "./i18n/entrance";
import { restCatalogVersion } from "./i18n/resources.server";
import { indexingPolicy } from "./indexing.server";
import { loader as restCatalogLoader } from "./routes/api-i18n";
import { previewGate } from "./preview-gate.server";
import { formContentTypeGate } from "./content-type-gate.server";

const request = (path: string) => ({ request: new Request(`https://app.test${path}`) });
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("MW_DEPLOYMENT_ENV", "");
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "");
});
afterEach(() => vi.unstubAllEnvs());
describe("indexing response boundary", () => {
  it.each([200, 302, 401, 403, 404, 410, 415, 500])(
    "protects %s without changing status, body or response fields",
    async (status) => {
      const headers = new Headers({
        "Content-Type": "application/json",
        Location: "/signin",
        Allow: "GET",
        "Content-Disposition": "attachment; filename=profile.json",
        "Cache-Control": "public, max-age=300",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
      });
      headers.append("Set-Cookie", "a=1; HttpOnly");
      headers.append("Set-Cookie", "b=2; HttpOnly");
      const response = await indexingPolicy(
        request("/profile"),
        async () => new Response('"sentinel"', { status, headers }),
      );
      expect(response.status).toBe(status);
      expect(await response.text()).toBe('"sentinel"');
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("X-Robots-Tag")).toContain("noindex, nofollow, noarchive");
      for (const name of ["Content-Type", "Location", "Allow", "Content-Disposition"])
        expect(response.headers.get(name)).toBe(headers.get(name));
      expect(response.headers.getSetCookie()).toEqual(headers.getSetCookie());
    },
  );
  describe("the rest catalog keeps the caching its route declared", () => {
    const REST = "/api/i18n/ja/0123456789abcdef";
    const IMMUTABLE = REST_CATALOG_CACHE_CONTROL;
    const answer = (status: number, extra: Record<string, string> = {}) =>
      new Response(status === 200 ? "{}" : null, {
        status,
        headers: { "Cache-Control": IMMUTABLE, ...extra },
      });

    it("a successful GET is cacheable and still out of the index", async () => {
      const response = await indexingPolicy(request(REST), async () => answer(200));
      expect(response.headers.get("Cache-Control")).toBe(IMMUTABLE);
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    });

    it.each([404, 500, 302])("a %s at that path is private", async (status) => {
      const response = await indexingPolicy(request(REST), async () => answer(status));
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    });

    it("an answer that carries a cookie is private", async () => {
      const response = await indexingPolicy(request(REST), async () =>
        answer(200, { "Set-Cookie": "a=1" }),
      );
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });

    it.each(["public, max-age=300", "no-cache", ""])(
      "an answer that does not carry the route's own declaration (%j) is private",
      async (declared) => {
        const response = await indexingPolicy(
          request(REST),
          async () =>
            new Response("{}", {
              status: 200,
              headers: declared === "" ? {} : { "Cache-Control": declared },
            }),
        );
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      },
    );

    it("the real route's answer passes the boundary cacheable, and its 404 private", async () => {
      const path = restCatalogHref("ja", restCatalogVersion("ja"));
      const through = (target: string) =>
        indexingPolicy(request(target), async () => {
          const [, , , locale, version] = target.split("/");
          return restCatalogLoader({
            params: { locale, version },
            request: new Request(`https://app.test${target}`),
          } as unknown as Parameters<typeof restCatalogLoader>[0]);
        });
      const found = await through(path);
      expect(found.status).toBe(200);
      expect(found.headers.get("Cache-Control")).toBe(IMMUTABLE);
      expect(found.headers.get("X-Robots-Tag")).toBe("noindex");
      expect(found.headers.getSetCookie()).toEqual([]);
      const missing = await through("/api/i18n/ja/0123456789abcdef");
      expect(missing.status).toBe(404);
      expect(missing.headers.get("Cache-Control")).toBe("private, no-store");
    });

    it("a POST to that path is private", async () => {
      const response = await indexingPolicy(
        { request: new Request(`https://app.test${REST}`, { method: "POST" }) },
        async () => answer(200),
      );
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });

    it.each([
      `${REST}.data`,
      `${REST}/`,
      `${REST}/more`,
      "/api/i18n/ja/0123456789ABCDEF",
      "/api/i18n/ja/0123",
      "/api/i18n/ja",
      "/api/i18n-x/ja/0123456789abcdef",
      "/x/api/i18n/ja/0123456789abcdef",
      "/api/locale",
      "/profile",
    ])("no other path is let through: %s", async (path) => {
      const response = await indexingPolicy(request(path), async () => answer(200));
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });
  });
  describe("a link row's icon keeps the caching its route declared", () => {
    const ICON = `${FAVICON_PATH}?domain=example.com`;
    const DECLARED = [FAVICON_FETCHED_CACHE_CONTROL, FAVICON_DEFAULT_CACHE_CONTROL];
    const answer = (
      status: number,
      declared: string = FAVICON_FETCHED_CACHE_CONTROL,
      extra: Record<string, string> = { Vary: "Cookie" },
    ) =>
      new Response(status === 200 ? "icon" : null, {
        status,
        headers: { "Cache-Control": declared, ...extra },
      });

    it.each(DECLARED)(
      "a successful GET declaring %j keeps it, out of the index",
      async (declared) => {
        const response = await indexingPolicy(request(ICON), async () => answer(200, declared));
        expect(response.headers.get("Cache-Control")).toBe(declared);
        expect(response.headers.get("Vary")).toBe("Cookie");
        expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
      },
    );

    it.each(["Accept-Encoding, cookie", "Cookie,Accept-Encoding"])(
      "Vary naming Cookie among others (%j) is enough",
      async (vary) => {
        const response = await indexingPolicy(request(ICON), async () =>
          answer(200, FAVICON_DEFAULT_CACHE_CONTROL, { Vary: vary }),
        );
        expect(response.headers.get("Cache-Control")).toBe(FAVICON_DEFAULT_CACHE_CONTROL);
      },
    );

    it.each([undefined, "", "Accept-Encoding", "*", "Cookies", "X-Cookie"])(
      "an answer whose Vary (%j) does not name Cookie is private",
      async (vary) => {
        for (const declared of DECLARED) {
          const response = await indexingPolicy(request(ICON), async () =>
            answer(200, declared, vary === undefined ? {} : { Vary: vary }),
          );
          expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        }
      },
    );

    it.each([401, 400, 405, 500, 302])("a %s at that path is private", async (status) => {
      const response = await indexingPolicy(request(ICON), async () => answer(status));
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    });

    it.each(["POST", "HEAD"])("a %s to that path is private", async (method) => {
      const response = await indexingPolicy(
        { request: new Request(`https://app.test${ICON}`, { method }) },
        async () => answer(200),
      );
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });

    it("an answer that carries a cookie is private", async () => {
      const response = await indexingPolicy(request(ICON), async () =>
        answer(200, FAVICON_FETCHED_CACHE_CONTROL, { Vary: "Cookie", "Set-Cookie": "a=1" }),
      );
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });

    it.each([
      REST_CATALOG_CACHE_CONTROL,
      "private, max-age=86400",
      "public, max-age=3600",
      "max-age=3600, private",
      "no-cache",
      "",
    ])(
      "an answer that does not carry the route's own declaration (%j) is private",
      async (declared) => {
        const response = await indexingPolicy(
          request(ICON),
          async () =>
            new Response("icon", {
              status: 200,
              headers:
                declared === ""
                  ? { Vary: "Cookie" }
                  : { "Cache-Control": declared, Vary: "Cookie" },
            }),
        );
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      },
    );

    it.each(DECLARED)("the rest catalog's path does not keep the icon's %j", async (declared) => {
      const response = await indexingPolicy(request("/api/i18n/ja/0123456789abcdef"), async () =>
        answer(200, declared),
      );
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    });

    it.each([
      `${FAVICON_PATH}.data`,
      `${FAVICON_PATH}/`,
      `${FAVICON_PATH}/x`,
      `/x${FAVICON_PATH}`,
      `${FAVICON_PATH}-x`,
      "/api/Favicon",
      "/api/settings-account",
      "/profile",
    ])("no other path is let through: %s", async (path) => {
      for (const declared of DECLARED) {
        const response = await indexingPolicy(request(`${path}?domain=example.com`), async () =>
          answer(200, declared),
        );
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      }
    });
  });
  it("accepts immutable redirect headers and does not consume a streaming body", async () => {
    const redirect = await indexingPolicy(request("/settings"), async () =>
      Response.redirect("https://app.test/signin"),
    );
    expect(redirect.headers.get("Location")).toBe("https://app.test/signin");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("stream"));
        controller.close();
      },
    });
    const response = await indexingPolicy(
      request("/profile.data"),
      async () => new Response(stream),
    );
    expect(response.body).toBe(stream);
    expect(response.bodyUsed).toBe(false);
  });
  it.each(["/public/jobs", "/public/jobs/id", "/sitemap-jobs.xml"])(
    "preserves public response at %s, but excludes its data and errors",
    async (path) => {
      const publicResponse = new Response("public", {
        headers: { "Cache-Control": "no-store", "Content-Type": "text/html" },
      });
      expect(await indexingPolicy(request(path), async () => publicResponse)).toBe(publicResponse);
      for (const status of [404, 410, 500]) {
        const error = await indexingPolicy(
          request(path),
          async () => new Response("error", { status }),
        );
        expect(error.status).toBe(status);
        expect(error.headers.get("X-Robots-Tag")).toContain("noindex");
        expect(error.headers.get("Cache-Control")).toBe("no-store");
      }
      const data = await indexingPolicy(request(`${path}.data`), async () => publicResponse);
      expect(data.headers.get("Cache-Control")).toBe("private, no-store");
      expect(data.headers.get("X-Robots-Tag")).toContain("noindex");
    },
  );
  it.each(["return", "redirect", "throw", "error", "content-type", "preview", "public-preview"])(
    "wraps the actual framework chain: %s",
    async (mode) => {
      if (mode.includes("preview")) vi.stubEnv("MW_BASIC_AUTH", "preview:secret");
      const handler = createStaticHandler([
        {
          id: "root",
          path: mode === "public-preview" ? "/public/jobs" : "/profile",
          middleware: [indexingPolicy, previewGate, formContentTypeGate].map(
            (middleware) => (args, next) =>
              middleware(args, async () => {
                const result = await next();
                if (!(result instanceof Response)) throw new Error("Expected server Response");
                return result;
              }),
          ),
          loader() {
            if (mode === "throw") throw new Response("refused", { status: 403 });
            if (mode === "error") throw new Error("expected");
            if (mode === "redirect") throw Response.redirect("https://app.test/signin");
            return "ok";
          },
        },
      ]);
      const response = await handler.query(
        new Request(
          `https://app.test/${mode === "public-preview" ? "public/jobs" : "profile"}`,
          mode === "content-type"
            ? { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } }
            : undefined,
        ),
        {
          generateMiddlewareResponse: async (query) => {
            const result = await query(new Request("https://app.test/profile"));
            return result instanceof Response
              ? result
              : new Response("rendered", { status: result.statusCode });
          },
        },
      );
      expect(response).toBeInstanceOf(Response);
      const result = response as Response;
      expect(result.status).toBe(
        {
          return: 200,
          redirect: 302,
          throw: 403,
          error: 500,
          "content-type": 415,
          preview: 401,
          "public-preview": 401,
        }[mode],
      );
      expect(result.headers.get("X-Robots-Tag")).toContain("noindex");
      if (mode.includes("preview"))
        expect(result.headers.get("X-Robots-Tag")).toContain("nofollow");
      expect(result.headers.get("Cache-Control")).toBe(
        mode === "public-preview" ? "no-store" : "private, no-store",
      );
    },
  );
});

it.each([
  "/public/jobs",
  "/public/jobs/id",
  "/sitemap-jobs.xml",
  "/public/jobs.data",
  "/api/auth/oauth2/token",
])("excludes nonproduction %s without authentication or authority inference", async (path) => {
  vi.stubEnv("MW_DEPLOYMENT_ENV", "development");
  for (const method of ["GET", "HEAD"])
    for (const status of [200, 302, 401, 404, 500]) {
      const response = await indexingPolicy(
        {
          request: new Request(`https://production.invalid${path}?env=production`, {
            method,
            headers: { "X-Forwarded-Host": "production.invalid", Authorization: "Bearer test" },
          }),
        },
        async () => new Response(null, { status, headers: { "Cache-Control": "no-store" } }),
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("X-Robots-Tag")).toContain("noindex");
      expect(response.headers.get("WWW-Authenticate")).toBeNull();
      expect(response.headers.get("Cache-Control")).toBe(
        path.endsWith(".data") || path.includes("/api/") ? "private, no-store" : "no-store",
      );
    }
});
