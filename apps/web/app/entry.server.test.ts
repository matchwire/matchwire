import { beforeEach, describe, expect, it, vi } from "vitest";

// entry.server imports the whole Sentry server surface at module load; stub the
// pieces it touches so the module can be imported without a DSN or a DOM.
vi.mock("@sentry/react-router", () => ({
  wrapSentryHandleRequest: vi.fn(() => vi.fn()),
  captureException: vi.fn(),
}));
// The rendering has a test file of its own; here only what the entry does with it.
vi.mock("./document-response.server", () => ({
  documentRequestHandler: vi.fn(() => vi.fn()),
}));

import { closeDb as packageCloseDb } from "@matchwire/db";
import { BODY_LIMIT_CUT } from "../server-body-limit";
import * as Sentry from "@sentry/react-router";
import { documentRequestHandler } from "./document-response.server";
import handleRequest, { closeDb, handleError, streamTimeout } from "./entry.server";

describe("the request handler", () => {
  // Read before any `clearAllMocks`: the entry builds its handler once, on import.
  const built = vi.mocked(documentRequestHandler).mock;
  const wrapped = vi.mocked(Sentry.wrapSentryHandleRequest).mock;
  const calls = {
    built: [...built.calls],
    render: built.results[0]?.value,
    wrapped: [...wrapped.calls],
    handler: wrapped.results[0]?.value,
  };

  it("is this app's rendering for the stream timeout, wrapped by Sentry", () => {
    expect(calls.built).toEqual([[streamTimeout]]);
    expect(calls.wrapped).toEqual([[calls.render]]);
    expect(handleRequest).toBe(calls.handler);
  });

  it("keeps the five-second stream timeout React Router reads off the entry", () => {
    expect(streamTimeout).toBe(5_000);
  });
});

// The shape react-router's isRouteErrorResponse recognizes (ErrorResponseImpl).
function routeErrorResponse(status: number) {
  return { status, statusText: "", internal: true, data: null };
}

function args(aborted = false) {
  const controller = new AbortController();
  if (aborted) controller.abort();
  const request = new Request("https://example.test/", { signal: controller.signal });
  return { request } as Parameters<typeof handleError>[1];
}

describe("handleError", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("does not report 4xx route error responses (scanner 404/405 noise)", () => {
    handleError(routeErrorResponse(404), args());
    handleError(routeErrorResponse(405), args());
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("reports 5xx route error responses and writes their status line, never their data", () => {
    const response = {
      ...routeErrorResponse(500),
      statusText: "Internal Server Error",
      data: "probe-token-mark-4e8a1c",
    };
    handleError(response, args());
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith("500 Internal Server Error");
  });

  it("reports plain errors and keeps logging them, without their own properties", () => {
    const error = Object.assign(new Error("boom"), { token: "probe-token-mark-4e8a1c" });
    handleError(error, args());
    expect(Sentry.captureException).toHaveBeenCalledWith(error, {
      mechanism: { type: "react-router", handled: false },
    });
    expect(console.error).toHaveBeenCalledOnce();
    const [record] = vi.mocked(console.error).mock.calls[0] ?? [];
    expect(record).toMatch(/^Error: boom\n/);
    expect(record).not.toContain("probe-token-mark-4e8a1c");
  });

  it("stays silent for a body the production server cut at its route's ceiling", () => {
    // What the app's read rejects with once the server has answered 413 (server-body-limit.ts).
    const cut = new Error("request body over the route's limit");
    cut.name = BODY_LIMIT_CUT;
    handleError(cut, args());
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("stays silent for aborted requests", () => {
    handleError(new Error("boom"), args(true));
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

describe("closeDb", () => {
  // The production server reads it off the build's entry module to close the
  // pool inside the bundle (server.ts, server-close-db.ts).
  it("is the database package's own, exported for the production server", () => {
    expect(closeDb).toBe(packageCloseDb);
  });
});
