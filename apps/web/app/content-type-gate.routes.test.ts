import type { RouteConfigEntry } from "@react-router/dev/routes";
import {
  createStaticHandler,
  matchRoutes,
  RouterContextProvider,
  type RouteObject,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formContentTypeGate } from "./content-type-gate.server";
import { coreRoutes } from "./routes";
import { action as tunnelAction } from "./routes/api-tunnel";

// Calling an action directly skips the content type check that can reject a registered route.

/** Every core route that reads its own request body, by route file, and why the gate must not answer for it. */
const READS_OWN_BODY: Record<string, string> = {
  "routes/api-auth.tsx":
    "the candidate realm's auth library takes the whole request (JSON or form)",
  "routes/api-org-auth.tsx":
    "the staff realm's auth library takes the whole request (JSON or form)",
  "routes/api-job-frame-count.tsx": "one JSON document parsed by the job frame schema",
  "routes/api-tunnel.tsx":
    "the Sentry SDK's envelope, read as text and refused unless the DSN matches",
};

/** Every core route that answers route absence itself and reads no body, by route file, and why. */
const ANSWERS_ABSENCE: Record<string, string> = {
  "routes/indexnow-key.tsx":
    "takes every root <name>.txt nothing else answers; its action is 404 for all but the key's own file, where it is 405",
};

/** The route file of the root catch-all: no registered route matched, and its action answers 404. */
const CATCH_ALL = "routes/not-found.tsx";

interface Walked {
  file: string;
  /** The full path, nesting resolved, as the table spells it. */
  path: string;
}

/** Every route of the table that has a path, layouts with a path included. */
function walk(entries: RouteConfigEntry[], parent = ""): Walked[] {
  return entries.flatMap((entry) => {
    const path = [parent, entry.path].filter(Boolean).join("/");
    return [
      ...(entry.path ? [{ file: entry.file, path }] : []),
      ...walk(entry.children ?? [], path),
    ];
  });
}

/** The table as the router matches it, each route carrying its file as its id. */
function routeObjects(
  entries: RouteConfigEntry[],
  seen = new Map<string, number>(),
): RouteObject[] {
  return entries.map((entry) => {
    // A file may be registered at more than one path; ids must stay unique.
    const count = seen.get(entry.file) ?? 0;
    seen.set(entry.file, count + 1);
    return {
      id: count === 0 ? entry.file : `${entry.file}#${count}`,
      path: entry.path,
      index: entry.index,
      caseSensitive: entry.caseSensitive,
      children: entry.children ? routeObjects(entry.children, seen) : undefined,
    } as RouteObject;
  });
}

/** A URL path a route's pattern answers: every value filled in, a splat given two segments. */
const sampleOf = (pattern: string) =>
  `/${pattern.replace(/:[\w-]+\??/g, "probe-value").replace(/\*$/, "probe-rest/more")}`;

const walked = walk(coreRoutes);
const matchable = routeObjects(coreRoutes);

/** What the production gate answers a JSON POST to a URL, given the router's own match for it. */
function gateAnswer(url: string): { status: number | undefined; files: string[] } {
  const matches = matchRoutes(matchable, url) ?? [];
  const leaf = matches.at(-1);
  const response = formContentTypeGate(
    {
      request: new Request(`https://example.test${url}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      params: leaf?.params ?? {},
      pattern: matches.flatMap((match) => (match.route.path ? [match.route.path] : [])).join("/"),
    },
    () => Promise.resolve(new Response(null, { status: 200 })),
  );
  return {
    status: response?.status,
    files: matches.map((match) => (match.route.id ?? "").replace(/#\d+$/, "")),
  };
}

describe("the gate over the core route table", () => {
  it("lets a non-form body through to the routes that read their own body and to the catch-all, and to no other", () => {
    // Not vacuous: the walk reaches the table, down to nested routes.
    expect(walked.length).toBeGreaterThan(100);
    expect(walked.map(({ path }) => path)).toContain("org/members/invitations/:invitationId/url");

    const passed: string[] = [];
    let refused = 0;
    for (const { file, path } of walked) {
      const url = sampleOf(path);
      const { status, files } = gateAnswer(url);
      // The sample addresses the route it was made from, not a neighbour.
      expect(files, `${url} is answered by ${path}`).toContain(file);
      // Held per registration, not per file: a listed file registered again at a path the gate
      // refuses is red, and so is any other route the gate lets through.
      const readsOwnBody =
        file in READS_OWN_BODY || file in ANSWERS_ABSENCE || (file === CATCH_ALL && path === "*");
      expect(status, `${url} (${file})`).toBe(readsOwnBody ? undefined : 415);
      if (status === undefined) passed.push(file);
      else refused += 1;
    }

    // Each of the four, the key file's route and the catch-all was reached exactly once, and the rest of the table was refused.
    expect(passed.sort()).toEqual(
      [...Object.keys(READS_OWN_BODY), ...Object.keys(ANSWERS_ABSENCE), CATCH_ALL].sort(),
    );
    expect(Object.keys(READS_OWN_BODY)).toHaveLength(4);
    expect(Object.keys(ANSWERS_ABSENCE)).toEqual(["routes/indexnow-key.tsx"]);
    expect(refused).toBe(walked.length - 6);
    expect(refused).toBeGreaterThan(100);
  });

  it("names only routes the table registers", () => {
    const files = new Set(walked.map(({ file }) => file));
    for (const file of [
      ...Object.keys(READS_OWN_BODY),
      ...Object.keys(ANSWERS_ABSENCE),
      CATCH_ALL,
    ]) {
      expect(files, file).toContain(file);
    }
  });
});

describe("the gate in front of the Sentry tunnel", () => {
  const DSN = "https://public@o0.ingest.example.invalid/1";
  const envelope = `${JSON.stringify({ dsn: DSN })}\n{"type":"transaction"}\n{}`;

  /** The tunnel's path as the table registers it. */
  const tunnelPath = walked.find(({ file }) => file === "routes/api-tunnel.tsx")?.path;

  /** The production gate as root middleware, the real action under it, on the table's path. */
  function handler() {
    return createStaticHandler([
      {
        id: "root",
        path: "/",
        middleware: [formContentTypeGate as never],
        children: [{ id: "tunnel", path: tunnelPath, action: tunnelAction as never }],
      },
    ]);
  }

  async function post(body: BodyInit, init: RequestInit = {}): Promise<Response> {
    const request = new Request(`https://example.test/${tunnelPath}`, {
      method: "POST",
      body,
      ...init,
    });
    return handler().queryRoute(request, {
      requestContext: new RouterContextProvider(),
      generateMiddlewareResponse: (queryRoute) => queryRoute(request),
    });
  }

  /** The two shapes the browser SDK sends: a string the browser labels, and bytes it does not. */
  const BROWSER_SHAPES: [string, () => BodyInit, string | null][] = [
    ["a string envelope", () => envelope, "text/plain;charset=UTF-8"],
    ["a binary envelope", () => new TextEncoder().encode(envelope), null],
  ];

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reads the tunnel's path from the route table", () => {
    expect(tunnelPath).toBe("api/tunnel");
  });

  it.each(BROWSER_SHAPES)(
    "forwards %s whose DSN is this deployment's and answers the upstream status",
    async (_name, body, contentType) => {
      vi.stubEnv("VITE_SENTRY_DSN", DSN);
      const upstream = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      vi.stubGlobal("fetch", upstream);
      const request = new Request("https://example.test/", { method: "POST", body: body() });
      // The platform labels the body the way the browser does; nothing here writes the header.
      expect(request.headers.get("Content-Type")).toBe(contentType);

      const response = await post(body());

      expect(response.status).toBe(200);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(upstream).toHaveBeenCalledWith(
        "https://o0.ingest.example.invalid/api/1/envelope/",
        expect.objectContaining({ method: "POST", body: envelope }),
      );
    },
  );

  it.each(BROWSER_SHAPES)(
    "lets the action refuse %s: 400 for another DSN, 404 with none configured",
    async (_name, body) => {
      const upstream = vi.fn();
      vi.stubGlobal("fetch", upstream);
      vi.stubEnv("VITE_SENTRY_DSN", "");
      vi.stubEnv("SENTRY_DSN", "");
      expect((await post(body())).status).toBe(404);

      vi.stubEnv("VITE_SENTRY_DSN", "https://other@o0.ingest.example.invalid/2");
      expect((await post(body())).status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it("still answers 415 on the same handler for a route the gate does not exempt", async () => {
    // The middleware is live in this handler: a sibling under the same root is refused.
    const reached = vi.fn(() => new Response(null, { status: 200 }));
    const request = new Request("https://example.test/api/locale", { method: "POST", body: "{}" });
    const response: Response = await createStaticHandler([
      {
        id: "root",
        path: "/",
        middleware: [formContentTypeGate as never],
        children: [{ id: "locale", path: "api/locale", action: reached }],
      },
    ]).queryRoute(request, {
      requestContext: new RouterContextProvider(),
      generateMiddlewareResponse: (queryRoute) => queryRoute(request),
    });
    expect(response.status).toBe(415);
    expect(reached).not.toHaveBeenCalled();
  });
});
