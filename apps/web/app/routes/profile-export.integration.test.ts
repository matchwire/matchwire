import { randomUUID } from "node:crypto";
import {
  closeDb,
  getCandidateProfile,
  getDb,
  occupations,
  persons,
  saveCandidateProfileSections,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  type CandidateProfile,
  fromJsonResume,
  type SupportedLocale,
  withOccupationNumbersOnly,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader } from "./profile-export";

const SRE_URI = "http://data.europa.eu/esco/occupation/test-export-sre";
const NAMES = {
  en: "site reliability engineer",
  ja: "サイト信頼性エンジニア",
  zhHans: "网站可靠性工程师",
  zhHant: "網站可靠性工程師",
} as const;
const GHOST = "00000000-0000-4000-8000-00000000ffff";

let t: TestDb;
let previousUrl: string | undefined;
let sreId: string;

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
  // Four names that differ per language, so the locale read is observable
  // (`seedOccupationRows` writes one name into all four columns).
  await upsertOccupationVocabulary(t.db, {
    entries: [
      {
        escoUri: SRE_URI,
        names: NAMES,
      },
    ],
  });
  const [row] = await t.db
    .select({ id: occupations.id })
    .from(occupations)
    .where(eq(occupations.escoUri, SRE_URI));
  if (row === undefined) throw new Error("the seeded occupation is missing");
  sreId = row.id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; email: string; personId: string }> {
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
  return { cookie: cookieOf(result.headers), email, personId: person.id };
}

/** The stored shape comes from the save choke itself, never from a hand-built document. */
async function saveDesiredOccupations(personId: string, ids: readonly string[]): Promise<void> {
  const record = await getCandidateProfile(getDb(), personId);
  if (record === null) throw new Error("profile missing");
  await saveCandidateProfileSections(getDb(), {
    personId,
    sections: { desiredOccupations: ids.map((id) => ({ id })) },
    expectedVersion: record.version,
  });
}

async function setLocale(personId: string, locale: SupportedLocale): Promise<void> {
  await t.db.update(persons).set({ locale }).where(eq(persons.id, personId));
}

async function storedResume(personId: string): Promise<CandidateProfile> {
  const [row] = await t.db
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, personId));
  if (row === undefined) throw new Error("person missing");
  return row.resume as CandidateProfile;
}

/** Run the resource route as the server does: the i18n middleware resolves the request's language first. */
async function runExport(cookie: string, acceptLanguage = "zh-Hant"): Promise<Response> {
  const request = new Request("http://localhost/profile/export", {
    headers: { cookie, "accept-language": acceptLanguage },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await loader({ request, context, params: {} } as unknown as Parameters<
      typeof loader
    >[0]);
    return new Response(null);
  });
  if (!(result instanceof Response)) throw new Error("export loader returned no response");
  return result;
}

async function exportedOf(cookie: string): Promise<{ text: string; parsed: unknown }> {
  const response = await runExport(cookie);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  const text = Buffer.from(await response.arrayBuffer()).toString("utf8");
  return { text, parsed: JSON.parse(text) };
}

const desiredOf = (parsed: unknown): unknown =>
  (parsed as { x_matchwire?: { desiredOccupations?: unknown } }).x_matchwire?.desiredOccupations;

describe("/profile/export fills occupation display names in the person's saved locale", () => {
  it("AC-2: the round-trip holds on the stored document — import, strip, equals persons.resume", async () => {
    const session = await candidateSession();
    await saveDesiredOccupations(session.personId, [sreId]);
    await setLocale(session.personId, "ja");
    const { parsed } = await exportedOf(session.cookie);
    const imported = fromJsonResume(parsed);
    // The name rode the export; the stored shape is one strip away.
    expect(imported.desiredOccupations).toEqual([{ id: sreId, name: NAMES.ja }]);
    expect(withOccupationNumbersOnly(imported)).toEqual(await storedResume(session.personId));
  });

  it("AC-3: a number the vocabulary does not know keeps the one display rule (the number itself), and a document without the key exports without it", async () => {
    const session = await candidateSession();
    await setLocale(session.personId, "ja");
    // The save choke refuses a number that names no row, so the
    // pre-existing document is planted directly.
    const stored = await storedResume(session.personId);
    await t.db
      .update(persons)
      .set({ resume: { ...stored, desiredOccupations: [{ id: GHOST }] } })
      .where(eq(persons.id, session.personId));
    expect(desiredOf((await exportedOf(session.cookie)).parsed)).toEqual([
      { id: GHOST, name: GHOST },
    ]);

    const { desiredOccupations: _dropped, ...bare } = stored;
    await t.db.update(persons).set({ resume: bare }).where(eq(persons.id, session.personId));
    const { parsed } = await exportedOf(session.cookie);
    expect(desiredOf(parsed)).toBeUndefined();
    expect("desiredOccupations" in ((parsed as { x_matchwire?: object }).x_matchwire ?? {})).toBe(
      false,
    );
  });
});
