import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as Sentry from "@sentry/node";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { CORE_ROUTE_PATHS, createApp } from "./app";
import { topLayers } from "./testing/express-top-layers";

/**
 * A body that names a content-encoding and does not decompress is the
 * sender's mistake, not an outage, so it never reaches Sentry. Asked of the
 * real SDK: an initialized client, the error handler `createApp` really
 * installs, and `beforeSend` as the last stop before the transport. Sentry's
 * handler decides by itself which errors to capture, so only the SDK can say
 * it skipped one.
 *
 * The parser marks the error `status: 400`, and Sentry's handler reads that,
 * not the answer, so this file pins that the answer and the capture agree.
 *
 * Nothing leaves the process: `beforeSend` drops every event, client reports
 * are off, and the transport sends nothing.
 */

/**
 * The two MCP entrances read a body only for a credential that resolved, so
 * every request here carries one; the other paths do not read it.
 */
const SECRET = "unit-secret-valid";
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));
vi.mock("@matchwire/mcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/mcp")>()),
  resolveViewerContext: vi.fn(async (_db: unknown, secret: string) =>
    secret === SECRET
      ? {
          viewer: {
            organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          },
          scopes: ["*"],
          personId: null,
          realm: "employer",
        }
      : null,
  ),
}));

/** Every event the client was about to send. */
const events: Sentry.ErrorEvent[] = [];
let server: Server | undefined;

beforeAll(() => {
  Sentry.init({
    dsn: "https://public@sentry.invalid/1",
    defaultIntegrations: false,
    skipOpenTelemetrySetup: true,
    sendClientReports: false,
    transport: () => ({ send: async () => ({}), flush: async () => true }),
    beforeSend: (event) => {
      events.push(event);
      return null;
    },
  });
});

beforeEach(() => {
  events.length = 0;
});

afterEach(async () => {
  await new Promise<void>((resolve) =>
    server === undefined ? resolve() : server.close(() => resolve()),
  );
  server = undefined;
});

afterAll(async () => {
  await Sentry.close();
});

async function listen(app: express.Express): Promise<string> {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server?.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * The core paths whose route reads a body: the two webhook receivers, each
 * with a raw parser, and the two entrances, each with a JSON parser behind
 * its guard.
 */
const READS_A_BODY = ["/webhooks/resend", "/webhooks/twilio/sms-status", "/mcp", "/mcp/org"];

it("sends nothing to Sentry for an empty body that claims gzip, on any core path", async () => {
  const app = createApp();
  // The list above is every route of the app that holds a parser, read off
  // the router, so a route that starts to read a body is asked here too.
  expect(
    topLayers(app).flatMap((layer) =>
      layer.route !== undefined && layer.routeHandlers.some((name) => /Parser$/.test(name))
        ? [layer.route]
        : [],
    ),
  ).toEqual(READS_A_BODY);
  const base = await listen(app);
  const statuses: Record<string, number> = {};
  // Every core path. The four above meet their own parser, which fails on the
  // body. On every other path a POST matches no route: nothing reads the body
  // and express answers its own 404.
  for (const path of CORE_ROUTE_PATHS) {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        authorization: `Bearer ${SECRET}`,
      },
      body: "",
    });
    statuses[path] = res.status;
  }
  await Sentry.flush(1000);
  // The requests to a route that reads a body did fail in its parser — a
  // route that answered anything else would leave this test asserting
  // nothing.
  expect(CORE_ROUTE_PATHS.length).toBeGreaterThan(READS_A_BODY.length);
  expect(statuses).toEqual(
    Object.fromEntries(
      CORE_ROUTE_PATHS.map((path) => [path, READS_A_BODY.includes(path) ? 400 : 404]),
    ),
  );
  expect(events).toEqual([]);
});

it("does send a 500 through the same handler, so the empty list above is a measurement", async () => {
  const app = express();
  app.post("/boom", () => {
    throw new Error("a route's own failure");
  });
  Sentry.setupExpressErrorHandler(app);
  const base = await listen(app);
  await fetch(`${base}/boom`, { method: "POST" });
  await Sentry.flush(1000);
  expect(events.map((event) => event.exception?.values?.[0]?.value)).toEqual([
    "a route's own failure",
  ]);
});
