import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ensureServerBundle,
  productionEnv,
  serverBundle,
  spawnProductionServer,
  waitForReady,
} from "./testing/production-server";

/**
 * The built production server must accept a UI-route action whose Origin
 * header carries one of the deployment's public https hosts while the request
 * itself arrives on plain http — the shape every deployed environment has
 * behind Railway's TLS-terminating proxy. React Router refuses an Origin that
 * does not match `request.url`'s origin as a forged submission unless its
 * host is allowed; the allowlist is baked into the bundle at build time from
 * the origin pins (action-origin-hosts.ts), so this test reads the hosts the
 * bundle under test actually carries and asserts each one is honored — and
 * that a host outside the list is still refused, whatever the list holds.
 * The refusal is sanitized to "Unexpected Server Error" in production, so the
 * body is what tells a refused action from an action that ran.
 *
 * An empty list would let the https-Origin test pass over nothing, so in CI
 * (`process.env.CI`) it fails instead: ci.yml's db-int build step pins one
 * public origin for exactly this read. A local build without a pin
 * reports that test as skipped.
 */

let t: TestDb;
let child: ChildProcess | undefined;
let baseUrl: string;

const REFUSED_MARKER = "Unexpected Server Error";

/** The `allowedActionOrigins` literal the server bundle exports. */
function bundledActionOriginHosts(): string[] {
  const source = readFileSync(serverBundle, "utf8");
  const match = /allowedActionOrigins = (\[[^\]]*\])/.exec(source);
  if (match?.[1] === undefined) throw new Error("server bundle exports no allowedActionOrigins");
  return JSON.parse(match[1]) as string[];
}

async function postSignIn(origin: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${baseUrl}/signin.data`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ intent: "login", email: "", password: "" }),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, body: await response.text() };
}

beforeAll(async () => {
  ensureServerBundle();
  t = await createTestDb();
  child = spawnProductionServer(productionEnv(t.url));
  baseUrl = await waitForReady(child, 60_000);
}, 300_000);

afterAll(async () => {
  if (child !== undefined && child.exitCode === null) {
    const gone = new Promise((resolvePromise) => child?.once("exit", resolvePromise));
    child.kill("SIGTERM");
    await gone;
  }
  await t?.drop();
});

describe("production action origin behind a TLS-terminating proxy", () => {
  it("runs the sign-in action for the same-origin baseline", async () => {
    const { body } = await postSignIn(baseUrl);
    expect(body).not.toContain(REFUSED_MARKER);
  });

  it("carries only exact hosts in its allowlist — never a wildcard", () => {
    for (const host of bundledActionOriginHosts()) {
      expect(host).toMatch(/^[a-z0-9.-]+(?::\d+)?$/);
    }
  });

  it("runs the sign-in action for an https Origin on every host the bundle allows", async (ctx) => {
    const hosts = bundledActionOriginHosts();
    if (hosts.length === 0) {
      if (process.env.CI) {
        throw new Error(
          "the server bundle allows no host: the build carries no public origin pin (BETTER_AUTH_URL, MW_PUBLIC_WEB_URL or RAILWAY_PUBLIC_DOMAIN), so this test would pass over nothing",
        );
      }
      ctx.skip("the build carries no public origin pin, so the bundle allows no host to test");
    }
    for (const host of hosts) {
      const { body } = await postSignIn(`https://${host}`);
      expect(body, host).not.toContain(REFUSED_MARKER);
    }
  });

  it("still refuses an https Origin whose host is not allowed", async () => {
    const { status, body } = await postSignIn("https://evil.example");
    expect(status).toBe(400);
    expect(body).toContain(REFUSED_MARKER);
  });
});
