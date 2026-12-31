import { describe, expect, it, vi } from "vitest";
import { formContentTypeGate } from "./content-type-gate.server";

/**
 * Body methods reject non-form media types before running route handlers.
 * Form media types, bodyless methods, explicitly JSON-native handlers, and
 * catch-all 404s pass through the middleware chain.
 */

function request(
  method: string,
  path: string,
  contentType?: string,
  params: { readonly [key: string]: string | undefined } = {},
): { request: Request; params: { readonly [key: string]: string | undefined } } {
  return {
    request: new Request(`https://example.test${path}`, {
      method,
      headers: contentType === undefined ? {} : { "Content-Type": contentType },
      // GET/HEAD cannot carry a body here; the header alone is sufficient because the gate never reads it.
      body: undefined,
    }),
    params,
  };
}

const next = vi.fn(() => Promise.resolve(new Response("ok", { status: 200 })));

describe("formContentTypeGate", () => {
  it.each([
    ["JSON POST", "POST", "application/json"],
    ["text POST", "POST", "text/plain"],
    ["JSON with charset", "POST", "application/json; charset=utf-8"],
    ["JSON PUT", "PUT", "application/json"],
    ["JSON PATCH", "PATCH", "application/json"],
    ["JSON DELETE", "DELETE", "application/json"],
  ])("answers 415 without running the chain: %s", async (_name, method, contentType) => {
    const response = formContentTypeGate(request(method, "/api/locale", contentType), next);
    expect(response).toBeInstanceOf(Response);
    expect(response?.status).toBe(415);
    expect(await response?.json()).toEqual({ error: "unsupported content type" });
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a body method with no Content-Type", async () => {
    const response = formContentTypeGate(request("POST", "/api/locale"), next);
    expect(response?.status).toBe(415);
    expect(await response?.json()).toEqual({ error: "unsupported content type" });
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ["urlencoded POST", "POST", "/api/locale", "application/x-www-form-urlencoded"],
    [
      "urlencoded with charset",
      "POST",
      "/api/locale",
      "application/x-www-form-urlencoded; charset=UTF-8",
    ],
    [
      "multipart with boundary",
      "POST",
      "/profile/import",
      "multipart/form-data; boundary=----WebKitFormBoundary",
    ],
    ["uppercase media type", "POST", "/api/locale", "Application/X-WWW-Form-URLencoded"],
  ])("passes form media types through: %s", (_name, method, path, contentType) => {
    expect(formContentTypeGate(request(method, path, contentType), next)).toBeUndefined();
  });

  it.each([
    ["GET with JSON Content-Type", "GET", "application/json"],
    ["GET without Content-Type", "GET", undefined],
    ["HEAD", "HEAD", "application/json"],
    ["OPTIONS", "OPTIONS", "application/json"],
  ])("never inspects body-less methods: %s", (_name, method, contentType) => {
    expect(formContentTypeGate(request(method, "/jobs", contentType), next)).toBeUndefined();
  });

  it.each([
    ["candidate realm", "/api/auth/sign-in/email"],
    ["staff realm", "/api/org-auth/sign-in/email"],
    ["job-frame-count JSON resource", "/api/job-frame-count"],
  ])("exempts JSON-native handlers: %s", (_name, path) => {
    expect(formContentTypeGate(request("POST", path, "application/json"), next)).toBeUndefined();
  });

  it.each([
    ["a string envelope, as the browser labels it", "text/plain;charset=UTF-8"],
    ["a binary envelope, which the browser leaves unlabelled", undefined],
  ])("exempts the Sentry tunnel, which reads its own body: %s", (_name, contentType) => {
    expect(formContentTypeGate(request("POST", "/api/tunnel", contentType), next)).toBeUndefined();
  });

  it("does not exempt look-alike paths outside the allowlist", () => {
    const response = formContentTypeGate(
      request("POST", "/api/authx/thing", "application/json"),
      next,
    );
    expect(response?.status).toBe(415);
  });

  it("passes a root catch-all match through so the not-found action answers 404", () => {
    // The whole pathname consumed by the splat = no registered route; the 404 must answer any body.
    const args = request("POST", "/api/no-such-surface", "application/json", {
      "*": "api/no-such-surface",
    });
    expect(formContentTypeGate(args, next)).toBeUndefined();
  });

  it("keeps 415 for a splat inside a registered route (suffix-only consumption)", () => {
    // A nested splat leaves a registered prefix; only the allowlist may exempt it.
    const args = request("POST", "/api/authx/sign-in", "application/json", { "*": "sign-in" });
    expect(formContentTypeGate(args, next)?.status).toBe(415);
  });
});
