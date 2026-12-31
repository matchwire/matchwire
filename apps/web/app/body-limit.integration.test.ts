import { closeDb } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RAISED_BODY_LIMITS } from "../server-body-limit";
import { i18nextMiddleware } from "./i18n/i18next.server";
import { appendImportFiles } from "./lib/import-documents";
import { action as orgSettingsAccountAction } from "./routes/api-org-settings-account";
import { action as settingsAccountAction } from "./routes/api-settings-account";
import { action as companyAction } from "./routes/company";
import { action as decisionsAction } from "./routes/decisions";
import { action as jobBriefAction } from "./routes/job-brief";
import { action as jobNewAction } from "./routes/job-new";
import { action as profileAction } from "./routes/profile";

/**
 * Every route the production server lets a larger body than a plain form
 * (`server-body-limit.ts`) checks the session before it reads that body, with
 * the real session lookup and a real database (ADR-0056): a caller who is not
 * signed in is sent to sign-in with the body untouched, so what such a caller
 * can have read into memory is the default ceiling on every route.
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
});

type Action = (args: never) => Promise<unknown>;

/** Each raised route's action, the URL it is registered at, and the sign-in its realm sends to. */
const ROUTES: Record<string, { action: Action; url: string; signIn: string }> = {
  "routes/api-settings-account": {
    action: settingsAccountAction as Action,
    url: "/api/settings-account",
    signIn: "/signin",
  },
  "routes/api-org-settings-account": {
    action: orgSettingsAccountAction as Action,
    url: "/api/org-settings-account",
    signIn: "/org/signin",
  },
  "routes/decisions": { action: decisionsAction as Action, url: "/decisions", signIn: "/signin" },
  "routes/profile": { action: profileAction as Action, url: "/profile", signIn: "/signin" },
  "routes/company": { action: companyAction as Action, url: "/company", signIn: "/org/signin" },
  "routes/job-new": { action: jobNewAction as Action, url: "/jobs/new", signIn: "/org/signin" },
  "routes/job-brief": {
    action: jobBriefAction as Action,
    url: "/jobs/00000000-0000-4000-8000-000000000001/brief",
    signIn: "/org/signin",
  },
};

/** A multipart POST carrying a file, as a body nothing has read yet. */
function upload(url: string): Request {
  const form = new FormData();
  form.set("_action", "decide");
  form.set("intent", "register-imports");
  appendImportFiles(form, [new File([new Uint8Array(64 * 1024)], "resume.pdf")]);
  form.append("avatar", new File([new Uint8Array(64 * 1024)], "avatar.jpg"));
  return new Request(`http://localhost${url}`, { method: "POST", body: form });
}

describe("the routes with a raised body ceiling", () => {
  it("are the ones walked here", () => {
    expect(Object.keys(ROUTES).sort()).toEqual(Object.keys(RAISED_BODY_LIMITS).sort());
  });

  it.each(Object.entries(ROUTES))(
    "%s sends a caller who is not signed in to sign-in without reading the body",
    async (_id, { action, url, signIn }) => {
      const request = upload(url);
      const args = {
        request,
        params: { jobId: "00000000-0000-4000-8000-000000000001" },
        context: new RouterContextProvider(),
      };
      // Under the locale middleware, as every action runs in the app.
      let outcome: { returned: unknown } | { thrown: unknown } | undefined;
      await i18nextMiddleware(args as never, async () => {
        outcome = await action(args as never).then(
          (returned) => ({ returned }),
          (thrown: unknown) => ({ thrown }),
        );
        return new Response(null);
      });

      expect(outcome).toHaveProperty("thrown");
      const response = (outcome as { thrown: unknown }).thrown;
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);
      const location = new URL((response as Response).headers.get("Location") ?? "", request.url);
      expect(location.pathname).toBe(signIn);
      expect(request.bodyUsed).toBe(false);
    },
  );
});
