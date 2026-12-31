import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { deployedCommit } from "./deployed-commit";

const A = "0123456789abcdef0123456789abcdef01234567";
const B = "fedcba9876543210fedcba9876543210fedcba98";
// [MW_DEPLOYED_COMMIT, RAILWAY_GIT_COMMIT_SHA, answer] — one table for the three hosts.
const CASES: [string | undefined, string | undefined, string | null][] = [
  [undefined, undefined, null],
  [A, undefined, A],
  [undefined, B, B],
  [A, B, A],
  [A.toUpperCase(), undefined, null],
  [A.slice(0, 12), undefined, null],
  ["", undefined, null],
  [`${A}\n`, undefined, null],
  [` ${A}`, undefined, null],
  [`${A} `, undefined, null],
  [`${A}0`, undefined, null],
  [undefined, B.toUpperCase(), null],
  [undefined, B.slice(0, 7), null],
  [undefined, "", null],
  // A malformed or empty first variable never falls through to the second.
  ["not-a-commit", B, null],
  ["", B, null],
];

describe("deployed commit", () => {
  it.each(CASES)("%j / %j => %j", (own, railway, expected) => {
    expect(deployedCommit({ MW_DEPLOYED_COMMIT: own, RAILWAY_GIT_COMMIT_SHA: railway })).toBe(
      expected,
    );
  });
});

describe("GET /health names the deployed commit", () => {
  let server: Server | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) =>
      server === undefined ? resolve() : server.close(() => resolve()),
    );
    server = undefined;
  });

  async function health(env: Record<string, string | undefined>, headers?: Record<string, string>) {
    for (const name of ["MW_DEPLOYED_COMMIT", "RAILWAY_GIT_COMMIT_SHA"])
      vi.stubEnv(name, env[name]);
    server = createApp().listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    return await fetch(`http://127.0.0.1:${port}/health?commit=${B}`, { headers });
  }

  it("answers status and commit, kept out of caches and indexes", async () => {
    const res = await health({ RAILWAY_GIT_COMMIT_SHA: A });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", commit: A, edition: "community" });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("answers null when the deployment does not say, with the same headers", async () => {
    const res = await health({});
    expect(await res.json()).toEqual({ status: "ok", commit: null, edition: "community" });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("does not let the request choose the value", async () => {
    const res = await health({ MW_DEPLOYED_COMMIT: A }, { host: "other.test", "x-commit": B });
    expect(await res.json()).toEqual({ status: "ok", commit: A, edition: "community" });
  });
});
