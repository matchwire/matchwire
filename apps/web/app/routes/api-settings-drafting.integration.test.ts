import { randomUUID } from "node:crypto";
import { closeDb, draftingInstructions, organizations, persons } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { DEFAULT_DRAFTING_INSTRUCTIONS, DRAFTING_INSTRUCTION_MAX_LENGTH } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./api-settings-drafting";

let t: TestDb;
let previousDbUrl: string | undefined;

beforeAll(async () => {
  t = await createTestDb();
  previousDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDbUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // Candidate sign-up requires a seeded organization.
  await t.db.insert(organizations).values({ name: "organization A" });
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie?: string, acceptLanguage = "en"): Promise<LoaderData> {
  const request = new Request("http://localhost/api/settings-drafting", {
    headers: cookie === undefined ? {} : { cookie, "accept-language": acceptLanguage },
  });
  const context = new RouterContextProvider();
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

async function runAction(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/api/settings-drafting", {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await action({ request, context, params: {} } as unknown as Parameters<
      typeof action
    >[0]);
    return new Response(null);
  });
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data ?? result;

const rowsOf = async (personId: string) =>
  await t.db
    .select({ moment: draftingInstructions.moment, instruction: draftingInstructions.instruction })
    .from(draftingInstructions)
    .where(eq(draftingInstructions.personId, personId));

describe("/api/settings-drafting", () => {
  it("redirects an unauthenticated visitor to /signin", async () => {
    const thrown = await runLoader().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
    expect((thrown as Response).headers.get("location")).toBe("/signin");
  });

  it("reads the defaults of the request's locale for both moments when nothing is saved, and the defaults beside them", async () => {
    const { cookie } = await candidateSession();
    const ja = await runLoader(cookie, "ja");
    expect(ja).toEqual({
      instructions: {
        match: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja, isDefault: true },
        outreach: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja, isDefault: true },
      },
      defaults: {
        match: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja,
        outreach: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja,
      },
    });
    const en = await runLoader(cookie, "en");
    expect(en.instructions.match.instruction).toBe(DEFAULT_DRAFTING_INSTRUCTIONS.match.en);
    expect(en.defaults.outreach).toBe(DEFAULT_DRAFTING_INSTRUCTIONS.outreach.en);
  });

  it("save stores one moment's text, a reload keeps it, and the other moment stays at the default (AC10)", async () => {
    const { cookie, personId } = await candidateSession();
    const saved = await runAction(cookie, {
      _action: "save",
      moment: "match",
      instruction: "  Use a polite tone and mention one goal after joining. ",
    });
    expect(statusOf(saved)).toBeUndefined();
    expect(dataOf(saved)).toEqual({ ok: true, moment: "match" });
    expect(await rowsOf(personId)).toEqual([
      { moment: "match", instruction: "Use a polite tone and mention one goal after joining." },
    ]);
    const reloaded = await runLoader(cookie);
    expect(reloaded.instructions.match).toEqual({
      instruction: "Use a polite tone and mention one goal after joining.",
      isDefault: false,
    });
    expect(reloaded.instructions.outreach.isDefault).toBe(true);
    // The defaults ride along unchanged — “Restore default” reads them, not the row.
    expect(reloaded.defaults.match).toBe(DEFAULT_DRAFTING_INSTRUCTIONS.match.en);
  });

  it("deletes the locale override and restores isDefault when saving default text (AC11)", async () => {
    const { cookie, personId } = await candidateSession();
    await runAction(cookie, { _action: "save", moment: "outreach", instruction: "Keep it short." });
    expect(await rowsOf(personId)).toHaveLength(1);
    const back = await runAction(cookie, {
      _action: "save",
      moment: "outreach",
      instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.en,
    });
    expect(dataOf(back)).toEqual({ ok: true, moment: "outreach" });
    expect(await rowsOf(personId)).toEqual([]);
    expect((await runLoader(cookie)).instructions.outreach.isDefault).toBe(true);
  });

  it("refuses an empty, whitespace-only or over-length text, a moment outside the vocabulary and an unknown action with 400 and zero writes (AC10)", async () => {
    const { cookie, personId } = await candidateSession();
    const refusals: Record<string, string>[] = [
      { _action: "save", moment: "match", instruction: "" },
      { _action: "save", moment: "match", instruction: "   \n" },
      {
        _action: "save",
        moment: "match",
        instruction: "a".repeat(DRAFTING_INSTRUCTION_MAX_LENGTH + 1),
      },
      { _action: "save", moment: "reply", instruction: "x" },
      { _action: "save", moment: "match" },
      { _action: "reset", moment: "match", instruction: "x" },
    ];
    for (const fields of refusals) {
      const refused = await runAction(cookie, fields);
      expect(statusOf(refused), JSON.stringify(fields)).toBe(400);
      expect(dataOf(refused)).toEqual({
        error: "The instruction could not be saved. Use 1 to 1000 characters.",
      });
    }
    expect(await rowsOf(personId)).toEqual([]);
    // The ceiling itself is accepted.
    const atCap = await runAction(cookie, {
      _action: "save",
      moment: "match",
      instruction: "a".repeat(DRAFTING_INSTRUCTION_MAX_LENGTH),
    });
    expect(statusOf(atCap)).toBeUndefined();
    expect((await rowsOf(personId))[0]?.instruction).toHaveLength(DRAFTING_INSTRUCTION_MAX_LENGTH);
  });
});
