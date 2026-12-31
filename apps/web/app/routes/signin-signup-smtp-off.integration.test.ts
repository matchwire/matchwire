import { observeAuth } from "../testing/auth-attempts";
import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action } from "./signin";

/**
 * The mailer-UNCONFIGURED sign-up leg: without SMTP there is no
 * verification gate, so sign-up signs in immediately and the action's own
 * redirect is the whole landing story — a carried returnTo must be restored
 * exactly like the sign-in leg's, and garbage falls to the home (`/`).
 *
 * A separate file on purpose: the module-cached candidate auth instance
 * bakes its mailer posture in at first touch, so the SMTP-on files cannot
 * exercise this branch.
 */

let t: TestDb;
let previousUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "Receiving Organization" });
  // Pin the pair EMPTY (ADR-0125): a dev machine's .env must not flip this
  // file onto the SMTP-gated path.
  vi.stubEnv("MW_SMTP_URL", "");
  vi.stubEnv("MW_SMTP_FROM", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function runAction(fields: Record<string, string>): Promise<Response> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/signin", {
    method: "POST",
    body: form,
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  if (!(result instanceof Response)) {
    throw new Error(`expected a redirect Response, got ${JSON.stringify(result)}`);
  }
  return result;
}

describe("returnTo propagation through signup with SMTP off", () => {
  it("signup with returnTo signs in immediately and redirects to the validated destination", async () => {
    const { starts, calls } = await observeAuth("fail");
    const response = await runAction({
      intent: "signup",
      email: "instant@example.com",
      password: "long-enough-password-1",
      returnTo: "/decisions?tab=log",
    });
    expect(response.status).toBe(302);
    expect(starts).toEqual([
      {
        operation: expect.any(Object),
        entry: "candidate",
        realm: "candidate",
        startedAt: expect.any(String),
      },
    ]);
    expect(calls.map((c) => c.event)).toEqual(["candidate_created"]);
    expect(calls[0]?.operation).toBe(starts[0]?.operation);
    expect(response.headers.get("location")).toBe("/decisions?tab=log");
    // Signed in on the spot — the session cookie rides the redirect.
    expect(response.headers.get("set-cookie") ?? "").toContain("mw-cand.session_token=");
  });

  it("an invalid external returnTo falls back to home (/)", async () => {
    const response = await runAction({
      intent: "signup",
      email: "instant-evil@example.com",
      password: "long-enough-password-1",
      returnTo: "https://evil.example/steal",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
  });
});
