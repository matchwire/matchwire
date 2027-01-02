import { type IncomingHttpHeaders, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import {
  type EditionRegistry,
  editionMetadataSlot,
  type HttpRouteContribution,
  httpRouteBundleSlot,
  loadEdition,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  type OneHttpRouteCall,
  oneHttpRoute,
  resetEditionState,
} from "@matchwire/edition/testing";
import { type ResolvedViewer, resolveViewerContext } from "@matchwire/mcp";
import * as Sentry from "@sentry/node";
import express, { type ErrorRequestHandler, type Request } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { createMemoryRateLimiter, type RateLimitGate } from "@matchwire/cache";
import { bodyParserErrorHandler, CORE_ROUTE_PATHS, type CreateAppOptions, createApp } from "./app";
import { EDITION_RAW_BODY_MAX_BYTES, REST_JSON_BODY_LIMIT_BYTES } from "./body-limits";
import { EDITION_ROUTE_PATH_FORM } from "./edition-routes";
import { credentialRateLimitKey } from "./ratelimit";
import { type TopLayer, topLayers } from "./testing/express-top-layers";

/**
 * The HTTP app with an EE module's route bundle plugged in, asked over real
 * HTTP: a plugged route answers, and with nothing plugged the path is one that
 * never existed.
 */

// The real SDK by default; one describe swaps the error handler it installs
// for a recorder through this seam.
vi.mock("@sentry/node", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sentry/node")>();
  return { ...actual, setupExpressErrorHandler: vi.fn(actual.setupExpressErrorHandler) };
});

// Credential resolution is faked at the seam the core's own routes resolve
// through, as in app.test.ts; the same paths over real credentials and a real
// database are app.integration.test.ts's.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));
const VIEWER = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
/** What each secret resolves to — the very objects, so a test can ask for identity. */
const CALLERS: Record<string, ResolvedViewer> = {
  "unit-scoped": { viewer: VIEWER, scopes: ["search:read"], personId: null, realm: "employer" },
  "unit-wildcard": { viewer: VIEWER, scopes: ["*"], personId: null, realm: "employer" },
  "unit-other-scope": { viewer: VIEWER, scopes: ["jobs:read"], personId: null, realm: "employer" },
  "unit-no-scope": { viewer: VIEWER, scopes: [], personId: null, realm: "employer" },
  // Bound to a staff member: the guard reads that person's seat, and the
  // database this file hands it cannot answer.
  "unit-bound": {
    viewer: VIEWER,
    scopes: ["*"],
    personId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    realm: "employer",
  },
};
vi.mock("@matchwire/mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/mcp")>()),
  resolveViewerContext: vi.fn(async (_db: unknown, secret: string) => {
    if (secret === "unit-unreachable") throw new Error("db unreachable");
    return CALLERS[secret] ?? null;
  }),
}));

const METADATA = { name: "@matchwire/app-edition-routes-test", version: "0.0.1" };

async function bootWithRoutes(bundle: readonly unknown[]): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(httpRouteBundleSlot, bundle as readonly HttpRouteContribution[]);
  });
}

const servers: Server[] = [];

/** Assemble the app for the booted edition and serve it; the base URL. */
async function serve(options?: CreateAppOptions): Promise<string> {
  const server = createApp(options).listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function send(base: string, method: string, path: string, body?: unknown) {
  return await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** The host's answer to a declared body that the route's JSON parser would not read. */
const UNREAD_BODY = { error: { code: "refused", reason: "unsupported_media_type" } };

/**
 * One request to `/test-ee-route` written with `node:http`, so that it
 * carries the headers given here and no other that describes a body: `fetch`
 * adds a `Content-Type` to a string body and always sends a length. A body is
 * sent under its `Content-Length`, or with `chunked` under
 * `Transfer-Encoding: chunked` and no length; no body is `Content-Length: 0`.
 */
async function sendExact(
  base: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    chunked?: boolean;
  } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  const { method = "POST", headers = {}, body, chunked = false } = options;
  const framing: Record<string, string> = chunked
    ? { "transfer-encoding": "chunked" }
    : { "content-length": String(Buffer.byteLength(body ?? "")) };
  return await new Promise((resolve, reject) => {
    const req = request(
      `${base}/test-ee-route`,
      { method, headers: { ...framing, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString(),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The headers the handler saw on the request of one recorded call. */
function receivedHeaders(call: OneHttpRouteCall | undefined): IncomingHttpHeaders | undefined {
  return (call?.req as Request | undefined)?.headers;
}

/**
 * Swap Sentry's error handler, for the next app assembled, for one that
 * records what reaches it and passes it on. The returned list is every error
 * the app would have handed Sentry.
 */
function recordReported(): unknown[] {
  const reported: unknown[] = [];
  const recorder: ErrorRequestHandler = (error, _req, _res, next) => {
    reported.push(error);
    next(error);
  };
  vi.mocked(Sentry.setupExpressErrorHandler).mockImplementationOnce((app) => {
    app.use(recorder);
  });
  return reported;
}

/** The body the handler saw on the request of one recorded call. */
function receivedBody(call: OneHttpRouteCall | undefined): unknown {
  return (call?.req as Request | undefined)?.body;
}

beforeEach(() => {
  // The mounted bundle's log line is edition-routes.test.ts's subject.
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
  // Restore the lane's community pin for any later test in this file.
  resetEditionState();
  await loadEdition({ env: {} });
});

describe("plugged in: a bundle route answers", () => {
  it("POST /test-ee-route reaches the handler with the parsed JSON body and no caller", async () => {
    const fake = oneHttpRoute();
    await bootWithRoutes([fake]);
    const res = await send(await serve(), "POST", "/test-ee-route", { hello: "ee" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fake.calls).toHaveLength(1);
    expect(receivedBody(fake.calls[0])).toEqual({ hello: "ee" });
    expect(fake.calls[0]?.caller).toBeUndefined();
  });

  it("a public route refuses malformed JSON before the handler, and resolves no credential", async () => {
    vi.mocked(resolveViewerContext).mockClear();
    const fake = oneHttpRoute();
    await bootWithRoutes([fake]);
    const res = await fetch(`${await serve()}/test-ee-route`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer unit-scoped" },
      body: '{"broken":',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "refused", reason: "malformed_json" } });
    expect(fake.calls).toEqual([]);
    expect(resolveViewerContext).not.toHaveBeenCalled();
  });

  it("the declared method is the one mounted", async () => {
    const fake = { ...oneHttpRoute(), method: "get" as const };
    await bootWithRoutes([fake]);
    const base = await serve();
    expect((await send(base, "GET", "/test-ee-route")).status).toBe(200);
    expect((await send(base, "POST", "/test-ee-route", {})).status).toBe(404);
    expect(fake.calls).toHaveLength(1);
  });

  it("a handler whose promise rejects is answered with the internal envelope", async () => {
    await bootWithRoutes([
      {
        ...oneHttpRoute(),
        handler: async () => {
          throw new Error("the module's own failure");
        },
      },
    ]);
    const res = await send(await serve(), "POST", "/test-ee-route", {});
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: "internal" } });
  });
});

describe("not plugged in: the path is one that never existed", () => {
  /** A response with the request path's spelling taken out. */
  async function shape(base: string, path: string) {
    const res = await send(base, "POST", path, {});
    return {
      status: res.status,
      contentType: res.headers.get("content-type"),
      body: (await res.text()).replaceAll(path, "<path>"),
    };
  }

  it.each([
    ["community", async () => {}],
    [
      "a fake EE that registers metadata only",
      async () =>
        await loadInlineEdition((registry: EditionRegistry) => {
          registry.register(editionMetadataSlot, METADATA);
        }),
    ],
    ["a fake EE that registers the empty bundle", async () => await bootWithRoutes([])],
  ])("%s", async (_label, boot) => {
    await boot();
    const base = await serve();
    const unplugged = await shape(base, "/test-ee-route");
    expect(unplugged.status).toBe(404);
    // Not vacuous: the path's spelling was in the body and has been taken out.
    expect(unplugged.body).toContain("<path>");
    expect(unplugged).toEqual(await shape(base, "/test-ee-never-existed"));
  });

  it.each([
    ["community", async () => {}],
    ["a fake EE with a JSON route", async () => await bootWithRoutes([oneHttpRoute()])],
  ])(
    "%s: a broken body on a path or a method that no route serves gets the 404 of a valid one",
    async (_label, boot) => {
      await boot();
      const base = await serve();
      // A path nobody mounted, and a method that a mounted path does not take.
      for (const path of ["/test-ee-never-existed", "/health"]) {
        const post = async (body: string) => {
          const res = await fetch(`${base}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          });
          return {
            status: res.status,
            contentType: res.headers.get("content-type"),
            body: await res.text(),
          };
        };
        const valid = await post("{}");
        expect(valid.status, path).toBe(404);
        expect(valid.contentType, path).toMatch(/^text\/html/);
        // Nothing parses the body, so neither a 400 nor a 413 is written.
        expect(await post('{"broken":'), path).toEqual(valid);
        expect(await post(`"${"x".repeat(REST_JSON_BODY_LIMIT_BYTES)}"`), path).toEqual(valid);
      }
    },
  );
});

describe("the search mirror's seat, POST /v1/search", () => {
  async function search(base: string, secret?: string) {
    return await fetch(`${base}/v1/search`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
      },
      body: '{"query":"typescript"}',
    });
  }

  it("not plugged in: community answers express's own 404, the same as a path nobody ever mounted", async () => {
    vi.mocked(resolveViewerContext).mockClear();
    const base = await serve();
    const mirror = await search(base, "unit-scoped");
    expect(mirror.status).toBe(404);
    expect(mirror.headers.get("content-type")).toMatch(/^text\/html/);
    const never = await fetch(`${base}/v1/never-existed`, { method: "POST" });
    expect(never.status).toBe(404);
    expect((await mirror.text()).replaceAll("/v1/search", "<path>")).toBe(
      (await never.text()).replaceAll("/v1/never-existed", "<path>"),
    );
    expect(resolveViewerContext).not.toHaveBeenCalled();
  });
});

describe("not plugged in: GET /openapi.json is a path that never existed", () => {
  it("community answers express's own text/html 404, the same as a path nobody ever mounted", async () => {
    const base = await serve();
    const document = await fetch(`${base}/openapi.json`);
    expect(document.status).toBe(404);
    expect(document.headers.get("content-type")).toMatch(/^text\/html/);
    const never = await fetch(`${base}/openapi-never-existed.json`);
    expect(never.status).toBe(404);
    expect((await document.text()).replaceAll("/openapi.json", "<path>")).toBe(
      (await never.text()).replaceAll("/openapi-never-existed.json", "<path>"),
    );
  });
});

describe("a handler's failure is reported once and answered with the internal envelope", () => {
  async function failWith(handler: () => void | Promise<void>) {
    const reported = recordReported();
    await bootWithRoutes([{ ...oneHttpRoute(), handler }]);
    const res = await send(await serve(), "POST", "/test-ee-route", {});
    return { reported, status: res.status, body: await res.text() };
  }

  // Each value is one a reader down the chain would take a cue from if it
  // were passed on as thrown: `next()` reads a falsy value as "no error" and
  // the two strings as routing signals (a 404, nothing reported); Sentry's
  // handler skips an error carrying a status below 500 (a 500 nobody hears
  // of); the terminal handler answers a `type` it knows with that type's
  // status (a 413 the module chose).
  it.each([
    ["an Error", new Error("the module's own failure, with a detail nobody outside should read")],
    ["an Error carrying status 400", Object.assign(new Error("bad request"), { status: 400 })],
    ["an Error carrying statusCode 402", Object.assign(new Error("pay"), { statusCode: 402 })],
    ["an object carrying a body-parser type", { type: "entity.too.large" }],
    ["an object carrying status 404", { status: 404 }],
    ["undefined", undefined],
    ["null", null],
    ['"route"', "route"],
    ['"router"', "router"],
    ["0", 0],
    ["false", false],
  ])("a handler that throws %s, or rejects with it", async (_label, thrown) => {
    for (const failing of [
      () => {
        throw thrown;
      },
      async () => {
        throw thrown;
      },
    ]) {
      const { reported, status, body } = await failWith(failing);
      expect(reported).toHaveLength(1);
      const [error] = reported;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        "A route the EE module added failed: post /test-ee-route",
      );
      // What was thrown is kept, as the cause — and only there.
      expect((error as Error).cause).toBe(thrown);
      for (const cue of ["status", "statusCode", "status_code", "output", "type"]) {
        expect(cue in (error as Error), `the reported error carries \`${cue}\``).toBe(false);
      }
      expect(status).toBe(500);
      // Identity: the whole body is the envelope, so no message and no stack is in it.
      expect(body).toBe('{"error":{"code":"internal"}}');
    }
  });

  it("with the real SDK, a bundle route sits ahead of Sentry's error middleware and the terminal handler stays last", async () => {
    // Registration order IS the behavior for express error middleware: the
    // terminal handler ends the chain (it only `next(err)`s on headersSent),
    // so a Sentry handler appended after `createApp` returned would never run,
    // and the unknown-error 500s would leave no server-side trace.
    await bootWithRoutes([oneHttpRoute()]);
    const layers = topLayers(createApp());
    const route = layers.findIndex((layer) => layer.route === "/test-ee-route");
    const sentry = layers.findIndex((layer) => layer.name === "sentryErrorMiddleware");
    expect(route).toBeGreaterThan(-1);
    expect(sentry).toBeGreaterThan(route);
    expect(layers.at(-1)?.handle).toBe(bodyParserErrorHandler);
    // Every route of the app, core and bundle, is ahead of it too.
    expect(layers.slice(sentry).filter((layer) => layer.route !== undefined)).toEqual([]);
  });
});

describe("a route that declares rawBody reads the body unparsed", () => {
  const TOO_LARGE = '{"error":{"code":"refused","reason":"payload_too_large"}}';

  async function postBytes(base: string, body: Buffer | string, contentType: string) {
    return await fetch(`${base}/test-ee-route`, {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    });
  }

  it.each(["application/json", "application/x-www-form-urlencoded", "text/plain"])(
    "the handler gets the bytes that were sent, whatever the Content-Type (%s)",
    async (contentType) => {
      const fake = { ...oneHttpRoute(), rawBody: { limit: 64 } };
      await bootWithRoutes([fake]);
      const sent = Buffer.from('{ "spacing" :  "kept", "n": 1 }');
      const res = await postBytes(await serve(), sent, contentType);
      expect(res.status).toBe(200);
      const received = receivedBody(fake.calls[0]);
      expect(Buffer.isBuffer(received)).toBe(true);
      expect((received as Buffer).equals(sent)).toBe(true);
    },
  );

  it("a body one byte over the declared limit is refused before the handler", async () => {
    const fake = { ...oneHttpRoute(), rawBody: { limit: 64 } };
    await bootWithRoutes([fake]);
    const base = await serve();
    expect((await postBytes(base, "x".repeat(64), "application/json")).status).toBe(200);
    expect(fake.calls).toHaveLength(1);
    const over = await postBytes(base, "x".repeat(65), "application/json");
    expect(over.status).toBe(413);
    expect(await over.text()).toBe(TOO_LARGE);
    expect(fake.calls).toHaveLength(1);
  });

  it("the ceiling a module may declare is served to the byte", async () => {
    const fake = { ...oneHttpRoute(), rawBody: { limit: EDITION_RAW_BODY_MAX_BYTES } };
    await bootWithRoutes([fake]);
    const base = await serve();
    const atCeiling = "x".repeat(EDITION_RAW_BODY_MAX_BYTES);
    expect((await postBytes(base, atCeiling, "text/plain")).status).toBe(200);
    expect((await postBytes(base, `${atCeiling}x`, "text/plain")).status).toBe(413);
    expect(fake.calls).toHaveLength(1);
  });

  it("a compressed body is inflated first, and the limit counts the inflated bytes", async () => {
    const fake = { ...oneHttpRoute(), rawBody: { limit: 64 } };
    await bootWithRoutes([fake]);
    const base = await serve();
    const gzipped = (plain: string) =>
      fetch(`${base}/test-ee-route`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "gzip" },
        body: gzipSync(plain),
      });
    expect((await gzipped('{"zipped":true}')).status).toBe(200);
    expect((receivedBody(fake.calls[0]) as Buffer).toString()).toBe('{"zipped":true}');
    // 65 bytes once inflated, far fewer on the wire.
    const over = "x".repeat(65);
    expect(gzipSync(over).byteLength).toBeLessThan(64);
    expect((await gzipped(over)).status).toBe(413);
    expect(fake.calls).toHaveLength(1);
  });

  it("a body that claims gzip and does not decompress is refused before the handler", async () => {
    const fake = { ...oneHttpRoute(), rawBody: { limit: 64 } };
    await bootWithRoutes([fake]);
    const res = await fetch(`${await serve()}/test-ee-route`, {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: "",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('{"error":{"code":"refused","reason":"malformed_body"}}');
    expect(fake.calls).toEqual([]);
  });

  it("an empty body is an empty Buffer; a request that declares no body leaves the empty object", async () => {
    const posted = { ...oneHttpRoute(), rawBody: { limit: 64 } };
    const got = { ...oneHttpRoute(), method: "get" as const, rawBody: { limit: 64 } };
    await bootWithRoutes([posted, got]);
    const base = await serve();
    // `fetch` sends a bodiless POST with `Content-Length: 0`: a body, and empty.
    expect((await send(base, "POST", "/test-ee-route")).status).toBe(200);
    const empty = receivedBody(posted.calls[0]);
    expect(Buffer.isBuffer(empty)).toBe(true);
    expect(empty).toHaveLength(0);
    // A GET carries neither `Content-Length` nor `Transfer-Encoding`: no body to read.
    expect((await send(base, "GET", "/test-ee-route")).status).toBe(200);
    expect(receivedBody(got.calls[0])).toEqual({});
  });

  it("the limit mounted is the one that was checked, read once", async () => {
    // A declaration that answers differently each time it is read: within
    // the ceiling for the check, at the ceiling ever after.
    let reads = 0;
    const rawBody = {
      get limit() {
        reads += 1;
        return reads === 1 ? 64 : EDITION_RAW_BODY_MAX_BYTES;
      },
    };
    const fake = { ...oneHttpRoute(), rawBody };
    await bootWithRoutes([fake]);
    const base = await serve();
    expect(reads).toBe(1);
    expect((await postBytes(base, "x".repeat(65), "text/plain")).status).toBe(413);
    expect(fake.calls).toEqual([]);
  });

  it("a route without rawBody reads JSON up to the limit of a JSON route", async () => {
    const fake = oneHttpRoute();
    await bootWithRoutes([fake]);
    const base = await serve();
    /** Valid JSON of exactly `bytes` bytes. */
    const jsonOf = (bytes: number) => JSON.stringify({ pad: "x".repeat(bytes - 10) });
    expect(Buffer.byteLength(jsonOf(REST_JSON_BODY_LIMIT_BYTES))).toBe(REST_JSON_BODY_LIMIT_BYTES);
    const atLimit = await postBytes(base, jsonOf(REST_JSON_BODY_LIMIT_BYTES), "application/json");
    expect(atLimit.status).toBe(200);
    expect(fake.calls).toHaveLength(1);
    const over = await postBytes(base, jsonOf(REST_JSON_BODY_LIMIT_BYTES + 1), "application/json");
    expect(over.status).toBe(413);
    expect(await over.text()).toBe(TOO_LARGE);
    expect(fake.calls).toHaveLength(1);
  });

  /** Every body-parser layer of the app in mount order: its name, and where it sits. */
  function parserSeats(layers: readonly TopLayer[]): string[] {
    return layers.flatMap((layer) => {
      if (layer.route === undefined) return /Parser$/.test(layer.name) ? [layer.name] : [];
      return layer.routeHandlers
        .filter((name) => /Parser$/.test(name))
        .map((name) => `${name} in a route`);
    });
  }

  it("every route reads its body with a parser of its own, behind its guard, and no parser stands outside a route", async () => {
    const BEARER = { kind: "bearer", scope: "search:read", oauthStores: "both" } as const;
    const core = parserSeats(topLayers(createApp()));
    // The shape the bundle's routes are read against, by name alone: the two
    // webhooks, and the two MCP entrances with their own parser behind their
    // guard. No parser is mounted outside a route.
    expect(core).toEqual([
      "rawParser in a route",
      "rawParser in a route",
      "jsonParser in a route",
      "jsonParser in a route",
    ]);
    // Registered raw and JSON by turns, so the order below is the order of
    // registration and not one seat for each kind.
    await bootWithRoutes([
      { ...oneHttpRoute(), path: "/test-ee-json" },
      { ...oneHttpRoute(), path: "/test-ee-raw", rawBody: { limit: 64 } },
      { ...oneHttpRoute(), path: "/test-ee-json-bearer", access: BEARER },
      { ...oneHttpRoute(), path: "/test-ee-raw-bearer", access: BEARER, rawBody: { limit: 64 } },
    ]);
    const layers = topLayers(createApp());
    expect(parserSeats(layers)).toEqual([
      ...core,
      "jsonParser in a route",
      "rawParser in a route",
      "jsonParser in a route",
      "rawParser in a route",
    ]);
    // No layer outside a route is a parser: nothing reads a body before a
    // route was matched and its guard has run.
    expect(
      layers.filter((layer) => layer.route === undefined).map((layer) => layer.name),
    ).not.toContainEqual(expect.stringMatching(/Parser$/));
    const handlersOf = (path: string) =>
      layers.find((layer) => layer.route === path)?.routeHandlers;
    // A route's handlers, in order. The guard and the handler are anonymous
    // functions; a bearer route has the guard in front of whatever reads the
    // body.
    expect(handlersOf("/test-ee-json")).toEqual(["refuseUnreadBody", "jsonParser", "<anonymous>"]);
    expect(handlersOf("/test-ee-json-bearer")).toEqual([
      "<anonymous>",
      "refuseUnreadBody",
      "jsonParser",
      "<anonymous>",
    ]);
    expect(handlersOf("/test-ee-raw")).toEqual(["rawParser", "<anonymous>"]);
    expect(handlersOf("/test-ee-raw-bearer")).toEqual(["<anonymous>", "rawParser", "<anonymous>"]);
    // Every bundle route, raw ones included, sits below every core route, in
    // registration order.
    const coreRoutes = layers.flatMap((layer, index) =>
      CORE_ROUTE_PATHS.includes(layer.route ?? "") ? [index] : [],
    );
    expect(coreRoutes).toHaveLength(CORE_ROUTE_PATHS.length);
    const bundleRoutes = layers.flatMap((layer, index) =>
      layer.route?.startsWith("/test-ee-") ? [index] : [],
    );
    expect(bundleRoutes.map((index) => layers[index]?.route)).toEqual([
      "/test-ee-json",
      "/test-ee-raw",
      "/test-ee-json-bearer",
      "/test-ee-raw-bearer",
    ]);
    expect(Math.min(...bundleRoutes)).toBeGreaterThan(Math.max(...coreRoutes));
    // An entrance's own parser is the second of its three handlers: behind
    // the guard, in front of the MCP server.
    for (const path of ["/mcp", "/mcp/org"]) {
      const entrance = layers.find((layer) => layer.route === path);
      expect(entrance?.routeHandlers.indexOf("jsonParser"), path).toBe(1);
      expect(entrance?.routeHandlers, path).toHaveLength(3);
    }
  });
});

describe("a route without rawBody refuses a declared body that the JSON parser did not read", () => {
  const SENT = '{"jobId":"a"}';

  it.each(["application/json", "application/json; charset=utf-8", "APPLICATION/JSON"])(
    "a body under %s reaches the handler as the object that was sent",
    async (contentType) => {
      const fake = oneHttpRoute();
      await bootWithRoutes([fake]);
      const res = await sendExact(await serve(), {
        headers: { "content-type": contentType },
        body: SENT,
      });
      expect(res.status).toBe(200);
      expect(receivedBody(fake.calls[0])).toEqual({ jobId: "a" });
    },
  );

  it.each<[string, Record<string, string>]>([
    ["no Content-Type", {}],
    ["text/plain", { "content-type": "text/plain" }],
  ])(
    "Content-Length: 0 declares no body: the handler runs with the empty object (%s)",
    async (_name, headers) => {
      const fake = oneHttpRoute();
      await bootWithRoutes([fake]);
      const res = await sendExact(await serve(), { headers });
      expect(res.status).toBe(200);
      expect(fake.calls).toHaveLength(1);
      expect(receivedBody(fake.calls[0])).toEqual({});
      // The request that arrived is the one this case is about.
      const arrived = receivedHeaders(fake.calls[0]);
      expect(arrived?.["content-length"]).toBe("0");
      expect(arrived?.["transfer-encoding"]).toBeUndefined();
      expect(arrived?.["content-type"]).toBe(headers["content-type"]);
    },
  );

  it("a chunked body declares one without a length: refused with no Content-Type, read under application/json", async () => {
    const fake = oneHttpRoute();
    await bootWithRoutes([fake]);
    const base = await serve();
    const refused = await sendExact(base, { body: SENT, chunked: true });
    expect(refused.status).toBe(415);
    expect(JSON.parse(refused.text)).toEqual(UNREAD_BODY);
    expect(fake.calls).toEqual([]);
    // The same framing under the type the parser reads: the request is well formed.
    const read = await sendExact(base, {
      headers: { "content-type": "application/json" },
      body: SENT,
      chunked: true,
    });
    expect(read.status).toBe(200);
    expect(receivedBody(fake.calls[0])).toEqual({ jobId: "a" });
    expect(receivedHeaders(fake.calls[0])?.["transfer-encoding"]).toBe("chunked");
    expect(receivedHeaders(fake.calls[0])?.["content-length"]).toBeUndefined();
  });

  it("a public GET route refuses such a body too, and resolves no credential", async () => {
    vi.mocked(resolveViewerContext).mockClear();
    const fake = { ...oneHttpRoute(), method: "get" as const };
    await bootWithRoutes([fake]);
    const base = await serve();
    const refused = await sendExact(base, {
      method: "GET",
      headers: { "content-type": "text/plain", authorization: "Bearer unit-scoped" },
      body: SENT,
    });
    expect(refused.status).toBe(415);
    expect(JSON.parse(refused.text)).toEqual(UNREAD_BODY);
    expect(fake.calls).toEqual([]);
    expect(resolveViewerContext).not.toHaveBeenCalled();
    // A JSON body on the same GET is read, and the handler runs.
    const read = await sendExact(base, {
      method: "GET",
      headers: { "content-type": "application/json" },
      body: SENT,
    });
    expect(read.status).toBe(200);
    expect(receivedBody(fake.calls[0])).toEqual({ jobId: "a" });
  });

  it("the refusal is the caller's mistake: nothing is reported", async () => {
    const fake = oneHttpRoute();
    await bootWithRoutes([fake]);
    const reported = recordReported();
    const res = await sendExact(await serve(), {
      headers: { "content-type": "text/plain" },
      body: SENT,
    });
    expect(res.status).toBe(415);
    expect(fake.calls).toEqual([]);
    expect(reported).toEqual([]);
  });
});

describe("a path has one owner", () => {
  it("CORE_ROUTE_PATHS is exactly the paths the community app's routes answer", () => {
    const mounted = topLayers(createApp()).flatMap((layer) =>
      layer.route === undefined ? [] : [layer.route],
    );
    // A walk that read nothing must fail, never agree with an empty list.
    expect(mounted.length, "the router walk found no route at all").toBeGreaterThan(0);
    expect([...mounted].sort()).toEqual([...CORE_ROUTE_PATHS].sort());
    for (const path of CORE_ROUTE_PATHS) {
      expect(path, "a core path outside the form string equality is claimed for").toMatch(
        EDITION_ROUTE_PATH_FORM,
      );
    }
  });

  it("the core mounts nothing by path prefix", () => {
    // A bundle route is refused under a core path, and nothing the core
    // mounts on a prefix could be in front of one: every core layer is either
    // a route on one exact path or middleware on every path. The entrances'
    // body parser sits inside their routes.
    const prefixed = topLayers(createApp()).filter(
      (layer) => layer.route === undefined && layer.regexp.fast_slash !== true,
    );
    expect(prefixed.map((layer) => layer.name)).toEqual([]);
  });

  it("the same path under two methods: each request reaches its own handler", async () => {
    const posted = oneHttpRoute();
    const got = { ...oneHttpRoute(), method: "get" as const };
    await bootWithRoutes([posted, got]);
    const base = await serve();
    expect((await send(base, "GET", "/test-ee-route")).status).toBe(200);
    expect(got.calls).toHaveLength(1);
    expect(posted.calls).toHaveLength(0);
    expect((await send(base, "POST", "/test-ee-route", {})).status).toBe(200);
    expect(got.calls).toHaveLength(1);
    expect(posted.calls).toHaveLength(1);
  });

  it("inside the form, a route answers a path exactly when the two are the same string", () => {
    /** Whether a real express router holding `GET route` answers `GET url`. */
    const answers = (route: string, url: string): boolean => {
      const router = express.Router();
      let hit = false;
      router.get(route, () => {
        hit = true;
      });
      router({ method: "GET", url } as never, {} as never, () => {});
      return hit;
    };
    // Not vacuous: outside the form express is looser than string equality.
    expect(answers("/test-ee-route", "/Test-EE-Route/")).toBe(true);
    expect(answers("/a/:id", "/a/b")).toBe(true);
    const path = fc.stringMatching(EDITION_ROUTE_PATH_FORM);
    fc.assert(
      fc.property(path, path, (route, other) => {
        expect(answers(route, route)).toBe(true);
        expect(answers(route, other)).toBe(route === other);
      }),
      { numRuns: 500 },
    );
    // Neighbours a random pair rarely is: one character apart, one segment apart.
    fc.assert(
      fc.property(path, fc.constantFrom(..."abz09._-"), (route, extra) => {
        expect(answers(route, `${route}${extra}`)).toBe(false);
        expect(answers(`${route}${extra}`, route)).toBe(false);
        expect(answers(route, `${route}/${extra}`)).toBe(false);
        expect(answers(`${route}/${extra}`, route)).toBe(false);
      }),
      { numRuns: 200 },
    );
    // "." is the one character of the form a regular expression reads as a pattern.
    fc.assert(
      fc.property(
        path.filter((route) => route.includes(".")),
        fc.constantFrom(..."a0_-"),
        (route, other) => {
          expect(answers(route, route.replaceAll(".", other))).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("a bearer route is guarded by the core before its handler runs", () => {
  const BEARER = { kind: "bearer", scope: "search:read", oauthStores: "both" } as const;

  async function ask(base: string, secret?: string, init: RequestInit = {}) {
    return await fetch(`${base}/test-ee-route`, {
      method: "POST",
      ...init,
      headers: {
        "content-type": "application/json",
        ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
        ...init.headers,
      },
      body: init.body ?? "{}",
    });
  }

  /** Track each key independently across all routes of this app. */
  function countingLimiter(allowed: number): RateLimitGate & { asked: string[]; read: string[] } {
    const inner = createMemoryRateLimiter({ requests: allowed, window: "60 s" });
    const asked: string[] = [];
    const read: string[] = [];
    return {
      asked,
      read,
      limit: (identifier) => {
        asked.push(identifier);
        return inner.limit(identifier);
      },
      remaining: (identifier) => {
        read.push(identifier);
        return inner.remaining(identifier);
      },
    };
  }

  beforeEach(() => {
    vi.mocked(resolveViewerContext).mockClear();
  });

  it.each([
    ["no Authorization header", {}],
    ["a secret no store resolves", { authorization: "Bearer unit-unknown" }],
    ["a header that is not a Bearer", { authorization: "Basic dW5pdC1zY29wZWQ6" }],
    ["a bare scheme", { authorization: "Bearer" }],
  ])("%s: 401 with the challenge, and the handler is not called", async (_label, headers) => {
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    const res = await ask(await serve(), undefined, { headers });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    // The entrances' envelope, without the sentence an entrance adds: the
    // module's REST document declares the envelope and no further member.
    expect(await res.json()).toEqual({ error: { code: "forbidden", reason: "unauthenticated" } });
    expect(fake.calls).toEqual([]);
  });

  it("the 401 challenge carries the resource_metadata pointer when discovery is configured, as the core's own entrances do", async () => {
    // The challenge is a fact of the route alone (a failed resolution has no
    // realm to consult): the candidate resource's document, the same pointer
    // `/mcp` sends, read at request time from the discovery env.
    vi.stubEnv("MW_PUBLIC_BACKEND_URL", "https://api.example");
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://app.example");
    try {
      const fake = { ...oneHttpRoute(), access: BEARER };
      await bootWithRoutes([fake]);
      const res = await ask(await serve());
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(
        'Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource"',
      );
      expect(fake.calls).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the seat of a bound staff member that cannot be read: 503, and the handler is not called", async () => {
    const fake = oneHttpRoute();
    await bootWithRoutes([
      { ...fake, access: { kind: "bearer", scope: "search:read", oauthStores: "both" } },
    ]);
    const res = await fetch(`${await serve()}/test-ee-route`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer unit-bound" },
      body: "{}",
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: { code: "unavailable", reason: "auth_unavailable" },
    });
    expect(fake.calls).toEqual([]);
  });

  it("credential resolution failing: 503, and the handler is not called", async () => {
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    const res = await ask(await serve(), "unit-unreachable");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: { code: "unavailable", reason: "auth_unavailable" },
    });
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["unit-no-scope", "search:read"],
    ["unit-other-scope", "jobs:read search:read"],
  ])(
    "a live credential without the scope (%s): 403 naming the scope, the step-up challenge carrying the grant plus it, and the handler is not called",
    async (secret, challenged) => {
      const fake = { ...oneHttpRoute(), access: BEARER };
      await bootWithRoutes([fake]);
      const res = await ask(await serve(), secret);
      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer error="insufficient_scope", scope="${challenged}"`,
      );
      expect(await res.json()).toEqual({
        error: {
          code: "forbidden",
          reason: "insufficient_scope",
          details: { requiredScope: "search:read" },
        },
      });
      expect(fake.calls).toEqual([]);
    },
  );

  it("the 403 challenge carries the resource_metadata pointer when discovery is configured, after the scope, the same pointer as the 401's", async () => {
    vi.stubEnv("MW_PUBLIC_BACKEND_URL", "https://api.example");
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://app.example");
    try {
      const fake = { ...oneHttpRoute(), access: BEARER };
      await bootWithRoutes([fake]);
      const res = await ask(await serve(), "unit-no-scope");
      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe(
        'Bearer error="insufficient_scope", scope="search:read", ' +
          'resource_metadata="https://api.example/.well-known/oauth-protected-resource"',
      );
      expect(fake.calls).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["unit-scoped", "unit-wildcard"])(
    "a credential that holds the scope (%s): the handler runs with the very caller it resolved to",
    async (secret) => {
      const fake = { ...oneHttpRoute(), access: BEARER };
      await bootWithRoutes([fake]);
      const res = await ask(await serve(), secret, { body: '{"hello":"ee"}' });
      expect(res.status).toBe(200);
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.caller).toBe(CALLERS[secret]);
      expect(receivedBody(fake.calls[0])).toEqual({ hello: "ee" });
    },
  );

  it.each(["candidate", "employer", "both"] as const)(
    "the route's oauthStores (%s) is what credential resolution is asked with",
    async (oauthStores) => {
      await bootWithRoutes([{ ...oneHttpRoute(), access: { ...BEARER, oauthStores } }]);
      expect((await ask(await serve(), "unit-scoped")).status).toBe(200);
      expect(vi.mocked(resolveViewerContext).mock.calls.map((call) => call.slice(1))).toEqual([
        ["unit-scoped", oauthStores],
      ]);
    },
  );

  it("a request the guard stops is answered there: nothing runs after it and nothing is reported", async () => {
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    const reported = recordReported();
    const base = await serve({ rateLimiter: countingLimiter(2) });
    expect((await ask(base)).status).toBe(401);
    expect((await ask(base, "unit-no-scope")).status).toBe(403);
    expect((await ask(base, "unit-unreachable")).status).toBe(503);
    expect((await ask(base, "unit-scoped")).status).toBe(429);
    expect(fake.calls).toEqual([]);
    expect(reported).toEqual([]);
  });

  it("the guard itself failing is reported once and answered 500, and the handler is not called", async () => {
    // A resolved caller the scope check cannot read, failing with an error
    // that carries a cue of its own: handed on as thrown, Sentry would skip it.
    const unreadable = Object.assign(new Error("bad request"), { status: 400 });
    vi.mocked(resolveViewerContext).mockResolvedValueOnce({
      ...(CALLERS["unit-scoped"] as ResolvedViewer),
      get scopes(): readonly string[] {
        throw unreadable;
      },
    });
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    const reported = recordReported();
    const res = await ask(await serve(), "unit-scoped");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('{"error":{"code":"internal"}}');
    expect(reported).toHaveLength(1);
    expect((reported[0] as Error).message).toBe(
      "A route the EE module added failed: post /test-ee-route",
    );
    expect((reported[0] as Error).cause).toBe(unreadable);
    expect("status" in (reported[0] as Error)).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  it("the access mounted is the one that was checked, read once", async () => {
    // A declaration that answers differently each time it is read: guarded
    // for the check, open ever after.
    let reads = 0;
    const access = {
      ...BEARER,
      get kind() {
        reads += 1;
        return reads === 1 ? "bearer" : "public";
      },
    };
    const fake = { ...oneHttpRoute(), access };
    await bootWithRoutes([fake]);
    const info = vi.mocked(console.info);
    const base = await serve();
    expect(reads).toBe(1);
    expect(info.mock.calls).toEqual([["edition routes: POST /test-ee-route [bearer]"]]);
    expect((await ask(base)).status).toBe(401);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["text/plain", { "content-type": "text/plain" }],
    ["a form type", { "content-type": "application/x-www-form-urlencoded" }],
    ["application/vnd.api+json", { "content-type": "application/vnd.api+json" }],
    ["text/json", { "content-type": "text/json" }],
    ["no Content-Type", {}],
  ])(
    "a body that is not under application/json is answered 415, and the handler is not called (%s)",
    async (_name, headers) => {
      const fake = { ...oneHttpRoute(), access: BEARER };
      await bootWithRoutes([fake]);
      const res = await sendExact(await serve(), {
        headers: { ...headers, authorization: "Bearer unit-scoped" },
        body: '{"jobId":"a"}',
      });
      expect(res.status).toBe(415);
      // The envelope and no further member.
      expect(JSON.parse(res.text)).toEqual(UNREAD_BODY);
      expect(fake.calls).toEqual([]);
    },
  );

  it("that 415 stands behind the guard: 401 without a credential, and with one it is counted against the credential", async () => {
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    const limiter = countingLimiter(10);
    const base = await serve({ rateLimiter: limiter });
    const unread = { headers: { "content-type": "text/plain" }, body: '{"jobId":"a"}' };
    const anonymous = await sendExact(base, unread);
    expect(anonymous.status).toBe(401);
    expect(limiter.asked).toEqual(["127.0.0.1"]);
    const refused = await sendExact(base, {
      ...unread,
      headers: { ...unread.headers, authorization: "Bearer unit-scoped" },
    });
    expect(refused.status).toBe(415);
    expect(JSON.parse(refused.text)).toEqual(UNREAD_BODY);
    expect(refused.headers["ratelimit-limit"]).toBe("10");
    expect(refused.headers["ratelimit-remaining"]).toBe("9");
    expect(refused.headers["ratelimit-reset"]).toMatch(/^\d+$/);
    // Asked once more, under the credential's key.
    expect(limiter.asked).toEqual(["127.0.0.1", credentialRateLimitKey("unit-scoped")]);
    // A credential short of the scope is stopped by the guard, not by the body.
    const short = await sendExact(base, {
      ...unread,
      headers: { ...unread.headers, authorization: "Bearer unit-no-scope" },
    });
    expect(short.status).toBe(403);
    expect(fake.calls).toEqual([]);
  });

  /** Two bodies under `application/json` that the JSON parser refuses: 400 and 413. */
  const BROKEN_BODIES: [string, string][] = [
    ["malformed JSON", '{"broken":'],
    ["a body one byte over the limit", `"${"x".repeat(REST_JSON_BODY_LIMIT_BYTES - 1)}"`],
  ];

  it("the bodies above are what the parser refuses: the second is one byte over the limit", () => {
    expect(BROKEN_BODIES.map(([, body]) => Buffer.byteLength(body))).toEqual([
      10,
      REST_JSON_BODY_LIMIT_BYTES + 1,
    ]);
  });

  it.each(BROKEN_BODIES)(
    "the body is not read without a credential: %s is the 401, counted under the address",
    async (_name, body) => {
      const fake = { ...oneHttpRoute(), access: BEARER };
      await bootWithRoutes([fake]);
      const limiter = countingLimiter(10);
      const res = await ask(await serve({ rateLimiter: limiter }), undefined, { body });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: { code: "forbidden", reason: "unauthenticated" } });
      expect(limiter.read).toEqual(["127.0.0.1"]);
      expect(limiter.asked).toEqual(["127.0.0.1"]);
      expect(fake.calls).toEqual([]);
    },
  );

  describe.each(BROKEN_BODIES)(
    "a caller whom the guard stops gets the guard's answer: %s",
    (_name, body) => {
      it.each<[string, string, number, string, (secret: string) => string[]]>([
        [
          "a credential that does not resolve",
          "unit-unknown",
          401,
          "unauthenticated",
          () => ["127.0.0.1"],
        ],
        [
          "a credential short of the scope",
          "unit-no-scope",
          403,
          "insufficient_scope",
          (secret) => [credentialRateLimitKey(secret)],
        ],
        [
          "a credential whose seat cannot be read",
          "unit-bound",
          503,
          "auth_unavailable",
          (secret) => [credentialRateLimitKey(secret)],
        ],
      ])("%s: %s is answered %i", async (_label, secret, status, reason, counted) => {
        const fake = { ...oneHttpRoute(), access: BEARER };
        await bootWithRoutes([fake]);
        const limiter = countingLimiter(10);
        const res = await ask(await serve({ rateLimiter: limiter }), secret, { body });
        expect(res.status).toBe(status);
        expect(((await res.json()) as { error: { reason: string } }).error.reason).toBe(reason);
        expect(limiter.asked).toEqual(counted(secret));
        expect(fake.calls).toEqual([]);
      });

      it("an address with nothing left: 429, and the request is not counted", async () => {
        const fake = { ...oneHttpRoute(), access: BEARER };
        await bootWithRoutes([fake]);
        const limiter = countingLimiter(0);
        const res = await ask(await serve({ rateLimiter: limiter }), "unit-scoped", { body });
        expect(res.status).toBe(429);
        expect(((await res.json()) as { error: { reason: string } }).error.reason).toBe(
          "rate_limited",
        );
        expect(limiter.asked).toEqual([]);
        expect(resolveViewerContext).not.toHaveBeenCalled();
        expect(fake.calls).toEqual([]);
      });
    },
  );

  it("a caller whom the guard admits gets the parser's answers, each counted under the credential", async () => {
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    const limiter = countingLimiter(10);
    const base = await serve({ rateLimiter: limiter });
    const refusals: [string, RequestInit, number, string][] = [
      ["malformed JSON", { body: '{"broken":' }, 400, "malformed_json"],
      [
        "one byte over the limit",
        { body: `"${"x".repeat(REST_JSON_BODY_LIMIT_BYTES - 1)}"` },
        413,
        "payload_too_large",
      ],
      [
        "a charset that is not a UTF one",
        { headers: { "content-type": "application/json; charset=shift_jis" } },
        415,
        "unsupported_media_type",
      ],
      [
        "a body that claims gzip and does not inflate",
        { headers: { "content-encoding": "gzip" }, body: "not gzip" },
        400,
        "malformed_body",
      ],
    ];
    for (const [name, init, status, reason] of refusals) {
      const res = await ask(base, "unit-scoped", init);
      expect(res.status, name).toBe(status);
      // The envelope and no further member.
      expect(await res.json(), name).toEqual({ error: { code: "refused", reason } });
      // The headers of the credential's budget: the request was counted
      // before its body was read.
      expect(res.headers.get("ratelimit-limit"), name).toBe("10");
      expect(res.headers.get("ratelimit-remaining"), name).toBe(String(10 - limiter.asked.length));
      expect(res.headers.get("ratelimit-reset"), name).toMatch(/^\d+$/);
    }
    expect(fake.calls).toEqual([]);
    // A body at the limit, to the byte, reaches the handler.
    const atLimit = JSON.stringify({ pad: "x".repeat(REST_JSON_BODY_LIMIT_BYTES - 10) });
    expect(Buffer.byteLength(atLimit)).toBe(REST_JSON_BODY_LIMIT_BYTES);
    expect((await ask(base, "unit-scoped", { body: atLimit })).status).toBe(200);
    expect(fake.calls).toHaveLength(1);
    expect(receivedBody(fake.calls[0])).toEqual(JSON.parse(atLimit));
    // Five requests, each counted once, under the credential's key.
    expect(limiter.asked).toEqual(Array(5).fill(credentialRateLimitKey("unit-scoped")));
  });

  it("HEAD on a bearer GET route is guarded like the GET", async () => {
    const fake = { ...oneHttpRoute(), method: "get" as const, access: BEARER };
    await bootWithRoutes([fake]);
    const base = await serve();
    expect((await fetch(`${base}/test-ee-route`, { method: "HEAD" })).status).toBe(401);
    expect(fake.calls).toEqual([]);
  });

  it("an address with nothing left: 429 before credential resolution, uncounted, and the handler is not called", async () => {
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    const limiter = countingLimiter(0);
    const res = await ask(await serve({ rateLimiter: limiter }), "unit-scoped");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(res.headers.get("ratelimit-remaining")).toBe("0");
    expect(await res.json()).toEqual({
      error: {
        code: "unavailable",
        reason: "rate_limited",
        details: { retryAfterSeconds: Number(res.headers.get("retry-after")) },
      },
    });
    expect(limiter.read).toEqual(["127.0.0.1"]);
    expect(limiter.asked).toEqual([]);
    expect(resolveViewerContext).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it("a credential that resolved is counted under its own key, and any other request under its address", async () => {
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    const limiter = countingLimiter(10);
    const base = await serve({ rateLimiter: limiter });
    const scoped = await ask(base, "unit-scoped");
    expect(scoped.status).toBe(200);
    expect(scoped.headers.get("ratelimit-limit")).toBe("10");
    expect((await ask(base, "unit-no-scope")).status).toBe(403);
    expect((await ask(base, "unit-unknown")).status).toBe(401);
    expect((await ask(base)).status).toBe(401);
    expect((await ask(base, "unit-unreachable")).status).toBe(503);
    const malformed = await ask(base, undefined, { headers: { authorization: "Bearer" } });
    expect(malformed.status).toBe(401);
    expect(resolveViewerContext).toHaveBeenCalledTimes(4);
    const ip = "127.0.0.1";
    expect(limiter.read).toEqual([
      ip,
      credentialRateLimitKey("unit-scoped"),
      ip,
      credentialRateLimitKey("unit-no-scope"),
      ip,
      credentialRateLimitKey("unit-unknown"),
      ip,
      ip,
      credentialRateLimitKey("unit-unreachable"),
      ip,
    ]);
    expect(limiter.asked).toEqual([
      credentialRateLimitKey("unit-scoped"),
      credentialRateLimitKey("unit-no-scope"),
      "127.0.0.1",
      "127.0.0.1",
      "127.0.0.1",
      "127.0.0.1",
    ]);
  });

  it("a public route is never rate limited and never resolves a credential", async () => {
    const fake = oneHttpRoute();
    await bootWithRoutes([fake]);
    const limiter = countingLimiter(0);
    const res = await ask(await serve({ rateLimiter: limiter }), "unit-scoped");
    expect(res.status).toBe(200);
    expect(limiter.asked).toEqual([]);
    expect(limiter.read).toEqual([]);
    expect(resolveViewerContext).not.toHaveBeenCalled();
    expect(fake.calls[0]?.caller).toBeUndefined();
  });

  it("a bearer route spends the limiter the core's bearer routes spend, once per request", async () => {
    const fake = { ...oneHttpRoute(), access: BEARER };
    await bootWithRoutes([fake]);
    // The bundle route takes the last slot: the core's MCP entrance is then over the limit.
    const first = countingLimiter(1);
    const firstBase = await serve({ rateLimiter: first });
    expect((await ask(firstBase, "unit-scoped")).status).toBe(200);
    expect(first.asked).toHaveLength(1);
    const init = { method: "PUT", headers: { authorization: "Bearer unit-scoped" } };
    expect((await fetch(`${firstBase}/mcp`, init)).status).toBe(429);
    const reads = ["127.0.0.1", credentialRateLimitKey("unit-scoped")];
    expect(first.read).toEqual([...reads, ...reads]);
    expect(first.asked).toEqual([reads[1]]);
    expect(resolveViewerContext).toHaveBeenCalledOnce();
    // And the other way round.
    const second = countingLimiter(1);
    const secondBase = await serve({ rateLimiter: second });
    expect((await fetch(`${secondBase}/mcp`, init)).status).toBe(405);
    const refused = await ask(secondBase, "unit-scoped", { body: "{broken" });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({
      error: {
        code: "unavailable",
        reason: "rate_limited",
        details: { retryAfterSeconds: Number(refused.headers.get("retry-after")) },
      },
    });
    expect(second.read).toEqual([...reads, ...reads]);
    expect(second.asked).toEqual([reads[1]]);
    expect(resolveViewerContext).toHaveBeenCalledTimes(2);
    // The address budget is also shared, independently of the credential.
    expect((await fetch(`${secondBase}/mcp`, { method: "POST" })).status).toBe(401);
    expect((await ask(secondBase, "unit-wildcard")).status).toBe(429);
    expect(second.asked).toEqual([reads[1], "127.0.0.1"]);
    expect(fake.calls).toHaveLength(1);
  });

  describe("with rawBody as well", () => {
    it("the guard comes first: without a credential nothing is buffered and the handler is not called", async () => {
      const fake = { ...oneHttpRoute(), access: BEARER, rawBody: { limit: 64 } };
      await bootWithRoutes([fake]);
      const base = await serve();
      expect((await ask(base)).status).toBe(401);
      // A body over the route's limit is still the 401: the parser never saw it.
      expect((await ask(base, undefined, { body: "x".repeat(65) })).status).toBe(401);
      expect((await ask(base, "unit-no-scope", { body: "x".repeat(65) })).status).toBe(403);
      expect(fake.calls).toEqual([]);
    });

    it("with the scope, the handler gets the bytes and the caller", async () => {
      const fake = { ...oneHttpRoute(), access: BEARER, rawBody: { limit: 64 } };
      await bootWithRoutes([fake]);
      const base = await serve();
      expect((await ask(base, "unit-scoped", { body: '{ "raw": true }' })).status).toBe(200);
      const received = receivedBody(fake.calls[0]);
      expect(Buffer.isBuffer(received)).toBe(true);
      expect((received as Buffer).toString()).toBe('{ "raw": true }');
      expect(fake.calls[0]?.caller).toBe(CALLERS["unit-scoped"]);
      expect((await ask(base, "unit-scoped", { body: "x".repeat(65) })).status).toBe(413);
      expect(fake.calls).toHaveLength(1);
    });
  });

  it("a bearer route and a public route on one path under two methods keep their own access", async () => {
    const guarded = { ...oneHttpRoute(), access: BEARER };
    const open = { ...oneHttpRoute(), method: "get" as const };
    await bootWithRoutes([open, guarded]);
    const base = await serve();
    expect((await fetch(`${base}/test-ee-route`)).status).toBe(200);
    expect((await ask(base)).status).toBe(401);
    expect(guarded.calls).toEqual([]);
    expect(open.calls).toHaveLength(1);
  });
});
