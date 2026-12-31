import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type EditionRegistry,
  editionMetadataSlot,
  type HttpRouteContribution,
  httpRouteBundleSlot,
  loadEdition,
} from "@matchwire/edition";
import { loadInlineEdition, oneHttpRoute, resetEditionState } from "@matchwire/edition/testing";
import * as Sentry from "@sentry/node";
import express, { type ErrorRequestHandler } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";

/**
 * "A handler's failure is reported to Sentry", asked of the real SDK: an
 * initialized client, the error handler `createApp` really installs, the
 * integration that walks an error's `cause` chain, and `beforeSend` as the
 * last stop before the transport. Sentry's handler decides by itself which
 * errors to capture, so a recorder standing in for it (as in
 * app-edition-routes.test.ts) cannot see an error it would have skipped.
 *
 * Nothing leaves the process and nothing is resolved: `beforeSend` drops
 * every event, client reports (which the SDK would otherwise send for each
 * dropped event) are off, and the transport sends nothing.
 */

const METADATA = { name: "@matchwire/app-edition-routes-reported-test", version: "0.0.1" };

/** Every event the client was about to send. */
const events: Sentry.ErrorEvent[] = [];
let server: Server | undefined;

beforeAll(() => {
  Sentry.init({
    dsn: "https://public@sentry.invalid/1",
    defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration()],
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
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) =>
    server === undefined ? resolve() : server.close(() => resolve()),
  );
  server = undefined;
  resetEditionState();
  await loadEdition({ env: {} });
});

afterAll(async () => {
  await Sentry.close();
});

/** Boot a module whose one route fails with `thrown`, request it, and answer what came back. */
async function failWith(thrown: unknown): Promise<{ status: number; body: string }> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    registry.register(httpRouteBundleSlot, [
      {
        ...oneHttpRoute(),
        handler: async () => {
          throw thrown;
        },
      },
    ] as readonly HttpRouteContribution[]);
  });
  server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server?.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/test-ee-route`, { method: "POST" });
  await Sentry.flush();
  return { status: res.status, body: await res.text() };
}

describe("with an initialized SDK, every failure of a bundle route is one event and one 500", () => {
  it.each([
    ["an Error", new Error("plain")],
    // Sentry's handler skips an error that carries a status below 500.
    ["an Error carrying status 400", Object.assign(new Error("bad request"), { status: 400 })],
    ["an Error carrying statusCode 402", Object.assign(new Error("pay"), { statusCode: 402 })],
    ["an Error carrying status 503", Object.assign(new Error("down"), { status: 503 })],
    // The terminal handler answers a body-parser `type` with that type's status.
    ["an object carrying a body-parser type", { type: "entity.too.large" }],
    ["undefined", undefined],
    ['"route"', "route"],
  ])("%s", async (_label, thrown) => {
    const { status, body } = await failWith(thrown);
    expect(status).toBe(500);
    expect(body).toBe('{"error":{"code":"internal"}}');
    expect(events).toHaveLength(1);
    // The event names the route by itself.
    expect(events[0]?.exception?.values?.at(-1)?.value).toBe(
      "A route the EE module added failed: post /test-ee-route",
    );
  });

  it("is not vacuous: an error the core's own chain hands on as thrown is skipped by the same SDK", async () => {
    // The filter under test, seen directly: the same SDK, the same handler,
    // an error with a 4xx status passed straight to `next`.
    const app = express();
    app.post("/direct", (_req, _res, next) => {
      next(Object.assign(new Error("bad request"), { status: 400 }));
    });
    Sentry.setupExpressErrorHandler(app);
    app.use(((_error, _req, res, _next) => {
      res.status(500).end();
    }) as ErrorRequestHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    await fetch(`http://127.0.0.1:${port}/direct`, { method: "POST" });
    await Sentry.flush();
    expect(events).toEqual([]);
  });
});
