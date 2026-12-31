import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkRobots, checkXml, tokens, verifyDelivery } from "./verify-crawler-policy.ts";

const xml =
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.test/page</loc></url></urlset>';
const sitemap = "https://example.test/sitemap.xml";
test("real docs robots and all explicit control tokens preserve crawl defaults", () => {
  assert.equal(tokens.length, 9);
  checkRobots(
    readFileSync(new URL("../apps/docs/app/robots.txt", import.meta.url), "utf8"),
    "https://matchwire.dev",
    "https://matchwire.dev/sitemap.xml",
    ["/docs", "/_next/static/test.js", "/signin"],
  );
  for (const rules of ["", "User-agent: *\nAllow: /\n", "User-agent: GPTBot\nAllow: /\n"]) {
    checkRobots(`${rules}Sitemap: ${sitemap}\n`, "https://example.test", sitemap, [
      "/page",
      "/asset.js",
      "/private",
    ]);
  }
  for (const token of ["*", ...tokens]) {
    assert.throws(
      () =>
        checkRobots(
          `User-agent: ${token}\nDisallow: /asset.js\nSitemap: ${sitemap}\n`,
          "https://example.test",
          sitemap,
          ["/page", "/asset.js"],
        ),
      /robots:blocked/,
    );
  }
  assert.throws(
    () =>
      checkRobots(`Sitemap: ${sitemap}\nSitemap: ${sitemap}`, "https://example.test", sitemap, []),
    /identity/,
  );
  assert.throws(
    () => checkRobots("<html>error</html>", "https://example.test", sitemap, []),
    /identity/,
  );
});
test("XML parser rejects malformed, wrong-root and other-origin feeds", () => {
  checkXml(xml, "https://example.test");
  for (const body of [
    "<urlset>",
    "<html/>",
    xml.replace("https://example.test/page", "https://other.test/page"),
  ])
    assert.throws(() => checkXml(body, "https://example.test"), /sitemap:/);
});
type Mutation = (
  path: string,
  response: { status: number; body: string; headers: Record<string, string> },
) => void;
function fixture(
  kind: "site" | "docs" | "app",
  nonproduction: boolean,
  mutate?: Mutation,
): typeof fetch {
  return async (input, init) => {
    const path = new URL(String(input)).pathname;
    const privateResponse =
      kind === "app" &&
      ["/robots.txt", "/signin", "/settings", "/crawler-policy-missing"].includes(path);
    const headers: Record<string, string> = { "content-type": "text/html" };
    if ((nonproduction && !(kind === "app" && path === "/asset.css")) || privateResponse)
      headers["x-robots-tag"] = "noindex";
    if (privateResponse) headers["cache-control"] = "private, no-store";
    let body =
      '<html><head><link rel="stylesheet" href="/asset.css"></head><body>Public</body></html>';
    let status = 200;
    if (path === "/robots.txt") {
      body = `Sitemap: https://example.test/${kind === "app" ? "sitemap-jobs" : "sitemap"}.xml\n`;
      headers["content-type"] = "text/plain; charset=utf-8";
    }
    if (path.endsWith(".xml")) {
      body = xml;
      headers["content-type"] = "application/xml";
    }
    if (path === "/asset.css") {
      body = "body{}";
      headers["content-type"] = "text/css";
    }
    if (path === "/crawler-policy-missing") status = 404;
    if (path === "/settings") {
      status = 302;
      headers.location = "/signin";
    }
    const value = { status, body, headers };
    mutate?.(path, value);
    return new Response(init?.method === "HEAD" ? null : value.body, {
      status: value.status,
      headers: value.headers,
    });
  };
}
const options = {
  kind: "app" as const,
  origin: "https://example.test",
  environment: "production" as const,
  publicOrigin: "https://example.test",
};
test("site/docs/app GET+HEAD, public assets and private/redirect/error boundaries", async () => {
  for (const kind of ["site", "docs", "app"] as const)
    for (const nonproduction of [false, true]) {
      const evidence = await verifyDelivery(
        { ...options, kind, environment: nonproduction ? "nonproduction" : "production" },
        fixture(kind, nonproduction),
      );
      assert.equal(evidence.observations.length, kind === "app" ? 56 : 40);
      assert.equal(
        evidence.observations.some((r) => r.ua === "Google-Extended"),
        false,
      );
      assert.match(evidence.evidence, /simulation/);
    }
});
test("delivery failures are distinct and authenticated content is required", async () => {
  const cases: [string, string, Partial<Parameters<Mutation>[1]>][] = [
    ["http:status", "/robots.txt", { status: 404 }],
    ["http:status", "/sitemap-jobs.xml", { status: 302 }],
    ["http:mime", "/robots.txt", { headers: { "content-type": "text/html" } }],
    ["http:mime", "/asset.css", { headers: { "content-type": "text/html" } }],
    ["http:redirect-target", "/settings", { headers: { location: "https://other.test/signin" } }],
    [
      "robots:sitemap-identity",
      "/robots.txt",
      { body: "Sitemap: https://other.test/sitemap-jobs.xml" },
    ],
    [
      "robots:blocked",
      "/robots.txt",
      {
        body: "User-agent: *\nDisallow: /asset.css\nSitemap: https://example.test/sitemap-jobs.xml",
      },
    ],
    ["sitemap:origin", "/sitemap-jobs.xml", { body: xml.replace("example.test", "other.test") }],
    ["indexing", "/signin", { headers: { "content-type": "text/html" } }],
    [
      "indexing",
      "/public/jobs",
      { headers: { "content-type": "text/html", "x-robots-tag": "none" } },
    ],
    [
      "html:public-noindex",
      "/public/jobs",
      { body: '<meta name="robots" content="none"><link rel="stylesheet" href="/asset.css">' },
    ],
    ["cache", "/signin", { headers: { "content-type": "text/html", "x-robots-tag": "noindex" } }],
    ["html:no-same-origin-asset", "/public/jobs", { body: "not html" }],
    ["auth:401-only", "/robots.txt", { status: 401 }],
  ];
  for (const [failure, path, patch] of cases)
    await assert.rejects(
      verifyDelivery(
        options,
        fixture("app", false, (p, r) => {
          if (p === path) Object.assign(r, patch);
        }),
      ),
      new RegExp(failure),
    );
  await assert.rejects(
    verifyDelivery({ ...options, environment: "nonproduction" }, fixture("app", false)),
    /indexing/,
  );
  await assert.rejects(
    verifyDelivery(options, async () => {
      throw Error("secret must not escape");
    }),
    /^Error: network:/,
  );
  const transport = fixture("app", true);
  const evidence = await verifyDelivery(
    { ...options, environment: "nonproduction", authorization: "Basic synthetic-secret" },
    async (input, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), "Basic synthetic-secret");
      assert.equal(new URL(String(input)).origin, options.origin);
      return transport(input, init);
    },
  );
  assert.equal(JSON.stringify(evidence).includes("synthetic-secret"), false);
});

test("prefixed sitemap identity, loc shape and failed body streams", async () => {
  const prefixed =
    '<s:urlset xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.9"><s:url><s:loc>https://example.test/page</s:loc></s:url></s:urlset>';
  checkXml(prefixed, "https://example.test");
  for (const body of [
    prefixed.replace("example.test", "other.test"),
    xml.replace("<loc>https://example.test/page</loc>", ""),
    xml.replace("<loc>", "<extra><loc>").replace("</loc>", "</loc></extra>"),
  ])
    assert.throws(() => checkXml(body, "https://example.test"), /sitemap:/);
  await assert.rejects(
    verifyDelivery(
      options,
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(Error("secret-body-detail"));
            },
          }),
          {
            headers: {
              "content-type": "text/plain",
              "x-robots-tag": "noindex",
              "cache-control": "no-store",
            },
          },
        ),
    ),
    /^Error: network:body:GET:\/robots.txt$/,
  );
});

test("none is an independent directive, not an image preview value", async () => {
  for (const directive of [
    "max-image-preview: none",
    "max-image-preview:none",
    "index, max-image-preview: none",
  ]) {
    await verifyDelivery(
      options,
      fixture("app", false, (path, response) => {
        if (path === "/public/jobs") {
          response.headers["x-robots-tag"] = directive;
          response.body = `<meta name="robots" content="${directive}">${response.body}`;
        }
      }),
    );
  }
});

test("UA-qualified headers retain the listed crawlers' noindex restrictions", async () => {
  for (const token of tokens.slice(0, 4))
    for (const directive of ["noindex", "none"]) {
      await assert.rejects(
        verifyDelivery(
          options,
          fixture("app", false, (path, response) => {
            if (path === "/public/jobs")
              response.headers["x-robots-tag"] = `${token.toLowerCase()}: ${directive}`;
          }),
        ),
        /indexing:/,
      );
    }
});

test("UA qualifications do not turn another crawler's directive into this crawler's policy", async () => {
  await verifyDelivery(
    options,
    fixture("app", false, (path, response) => {
      if (path === "/public/jobs") response.headers["x-robots-tag"] = "otherbot: noindex, none";
    }),
  );
  for (const qualified of [
    "googlebot: noindex",
    "googlebot: max-image-preview:none, noindex",
    "otherbot: none, googlebot: noindex",
  ]) {
    await assert.rejects(
      verifyDelivery(
        options,
        fixture("app", false, (path, response) => {
          if (path === "/public/jobs") response.headers["x-robots-tag"] = qualified;
        }),
      ),
      /indexing:/,
    );
  }
});

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OTHER_COMMIT = "fedcba9876543210fedcba9876543210fedcba98";
type Health = { status?: number; body?: string; headers?: Record<string, string> } | Error;
/** The delivery fixture plus a health endpoint answering `answers` in order. */
function withHealth(kind: "site" | "docs" | "app", answers: Health[]): typeof fetch {
  const delivery = fixture(kind, false);
  let reads = 0;
  return async (input, init) => {
    if (new URL(String(input)).pathname !== "/api/health") return delivery(input, init);
    assert.equal(init?.method, "GET");
    const answer = answers[reads++];
    assert.ok(answer, "the endpoint is read exactly once before and once after");
    if (answer instanceof Error) throw answer;
    return new Response(answer.body ?? JSON.stringify({ status: "ok", commit: COMMIT }), {
      status: answer.status ?? 200,
      headers: answer.headers ?? {
        "content-type": "application/json; charset=utf-8",
        "x-robots-tag": "noindex",
        "cache-control": "private, no-store",
      },
    });
  };
}
const json = (commit: unknown): Health => ({ body: JSON.stringify({ status: "ok", commit }) });

test("a commit read before and after the observations is the reported revision", async () => {
  for (const kind of ["site", "docs", "app"] as const) {
    const evidence = await verifyDelivery({ ...options, kind }, withHealth(kind, [{}, {}]));
    assert.equal(evidence.revision, COMMIT);
    assert.equal(evidence.revisionSource, "response");
    const health = evidence.observations.filter((r) => r.url.endsWith("/api/health"));
    assert.equal(health.length, 2);
    assert.equal(evidence.observations.length, (kind === "app" ? 56 : 40) + 2);
    assert.equal(evidence.observations[0], health[0]);
    assert.equal(evidence.observations.at(-1), health[1]);
  }
  const confirmed = await verifyDelivery(
    { ...options, revision: COMMIT },
    withHealth("app", [{}, {}]),
  );
  assert.equal(confirmed.revision, COMMIT);
  assert.equal(confirmed.revisionSource, "response");
});

test("a deployment that changes during the probe fails it", async () => {
  await assert.rejects(
    verifyDelivery(options, withHealth("app", [{}, json(OTHER_COMMIT)])),
    new RegExp(`^Error: revision:changed-during-probe:${COMMIT}\\.\\.${OTHER_COMMIT}$`),
  );
});

test("an unreadable endpoint leaves the revision to the operator, never failing", async () => {
  const unreadable: Health[] = [
    { status: 404 },
    { status: 401 },
    { status: 302, headers: { location: "/ja/api/health" } },
    { status: 503, body: JSON.stringify({ status: "error", commit: COMMIT }) },
    json(null),
    json(COMMIT.slice(0, 12)),
    json(COMMIT.toUpperCase()),
    json(123),
    { body: JSON.stringify({ status: "ok" }) },
    { body: "null" },
    { body: "<html>not json</html>" },
    { body: "<html>fallback page</html>", headers: { "content-type": "text/html" } },
    Error("secret must not escape"),
  ];
  for (const answer of unreadable)
    for (const answers of [
      [answer, answer],
      [answer, {}],
      [{}, answer],
    ]) {
      const label = JSON.stringify(answers);
      const none = await verifyDelivery(options, withHealth("app", answers));
      assert.equal(none.revision, "unverified", label);
      assert.equal(none.revisionSource, "none", label);
      const operator = await verifyDelivery(
        { ...options, revision: "operator-read" },
        withHealth("app", answers),
      );
      assert.equal(operator.revision, "operator-read", label);
      assert.equal(operator.revisionSource, "operator", label);
    }
});

test("an operator revision that disagrees with the response fails", async () => {
  await assert.rejects(
    verifyDelivery({ ...options, revision: OTHER_COMMIT }, withHealth("app", [{}, {}])),
    new RegExp(`^Error: revision:mismatch:${OTHER_COMMIT}:${COMMIT}$`),
  );
});

test("an answering health endpoint must itself stay private and unindexed", async () => {
  const body = JSON.stringify({ status: "ok", commit: COMMIT });
  const type = { "content-type": "application/json" };
  const cases: [RegExp, Record<string, string>][] = [
    [/^Error: indexing:\/api\/health$/, { ...type, "cache-control": "private, no-store" }],
    [/^Error: cache:\/api\/health$/, { ...type, "x-robots-tag": "noindex" }],
    [
      /^Error: cache:\/api\/health$/,
      { ...type, "x-robots-tag": "noindex", "cache-control": "public, max-age=60" },
    ],
  ];
  for (const [failure, headers] of cases)
    for (const kind of ["docs", "app"] as const) {
      await assert.rejects(
        verifyDelivery({ ...options, kind }, withHealth(kind, [{ body, headers }, {}])),
        failure,
      );
      await assert.rejects(
        verifyDelivery({ ...options, kind }, withHealth(kind, [{}, { body, headers }])),
        failure,
      );
    }
  // A null commit does not excuse the policy: the endpoint still answered.
  await assert.rejects(
    verifyDelivery(
      options,
      withHealth("app", [{ body: JSON.stringify({ status: "ok", commit: null }), headers: type }]),
    ),
    /^Error: indexing:\/api\/health$/,
  );
});

test("the authorization reaches the health read and never the report", async () => {
  const transport = withHealth("app", [{}, {}]);
  const evidence = await verifyDelivery(
    { ...options, authorization: "Basic synthetic-secret" },
    async (input, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), "Basic synthetic-secret");
      assert.equal(new URL(String(input)).origin, options.origin);
      return transport(input, init);
    },
  );
  assert.equal(evidence.revisionSource, "response");
  assert.equal(JSON.stringify(evidence).includes("synthetic-secret"), false);
});
