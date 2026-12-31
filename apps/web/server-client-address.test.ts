import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { oneClientAddress } from "./server-client-address.ts";

/**
 * What the door leaves of `X-Forwarded-For`. Which address each setting finds
 * is `packages/cache/src/client-address.test.ts`'s; the header the app then
 * reads over a real connection is `production-client-address.integration.test.ts`'s.
 */

function through(env: Record<string, string>, headers: Record<string, string>) {
  const req = { headers, socket: { remoteAddress: "127.0.0.1" } } as unknown as Request;
  const next = vi.fn();
  oneClientAddress(env as unknown as NodeJS.ProcessEnv)(req, {} as Response, next);
  expect(next).toHaveBeenCalledExactlyOnceWith();
  return req.headers;
}

describe("oneClientAddress", () => {
  it("replaces the whole of X-Forwarded-For with the one address, and touches nothing else", () => {
    const headers = {
      host: "app.example",
      "x-forwarded-for": "203.0.113.66, 198.51.100.7, 192.0.2.200",
      "x-forwarded-host": "app.example",
      "x-real-ip": "198.51.100.7",
    };
    expect(through({ MW_TRUST_PROXY: "x-real-ip" }, { ...headers })).toEqual({
      ...headers,
      "x-forwarded-for": "198.51.100.7",
    });
  });

  it("writes the connection's address when no proxy sent the header", () => {
    expect(through({}, {})).toEqual({ "x-forwarded-for": "127.0.0.1" });
  });

  it("removes the header when the request has no known address", () => {
    const written = { "x-forwarded-for": "203.0.113.66" };
    expect(through({ MW_TRUST_PROXY: "x-real-ip" }, written)).toEqual({});
  });

  it("is not made on a setting nobody can read", () => {
    const env = { MW_TRUST_PROXY: "yes" } as unknown as NodeJS.ProcessEnv;
    expect(() => oneClientAddress(env)).toThrow("MW_TRUST_PROXY");
  });
});
