import { randomUUID } from "node:crypto";
import {
  closeDb,
  createImportSources,
  getCandidateProfile,
  getDb,
  occupations,
  persons,
  saveCandidateProfileSections,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { buildExportArchive } from "../export-archive.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loader as plainExportLoader } from "./profile-export";
import { loader } from "./profile-export-archive";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Export" } };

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
  await t.db.update(persons).set({ resume }).where(eq(persons.id, person.id));
  return { cookie: cookieOf(result.headers), email, personId: person.id };
}

async function seedMaterials(personId: string): Promise<void> {
  await createImportSources(getDb(), {
    personId,
    sources: [
      { kind: "url", ref: "https://portfolio.example/works", label: "Portfolio" },
      { kind: "file_document", ref: "imports/x/y/resume.pdf", label: "resume.pdf" },
    ],
  });
}

async function bodyOf(response: Response): Promise<string> {
  return Buffer.from(await response.arrayBuffer()).toString("utf8");
}

async function runArchive(cookie: string): Promise<Response> {
  return await runRoute(loader, "http://localhost/profile/export/archive", cookie);
}

/** Either resource route, run as the server does: the i18n middleware resolves the request's language first. */
async function runRoute(
  route: (args: never) => Promise<unknown>,
  url: string,
  cookie: string,
): Promise<Response> {
  const request = new Request(url, { headers: { cookie } });
  const context = new RouterContextProvider();
  let result: unknown;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    result = await route({ request, context, params: {} } as never);
    return new Response(null);
  });
  if (!(result instanceof Response)) throw new Error("loader returned no response");
  return result;
}

function expectSourceInventory(body: string) {
  expect(body).toContain("importSources");
  expect(body).toContain("Portfolio");
  expect(body).toContain("https://portfolio.example/works");
  expect(body).toContain("resume.pdf");
}

describe("import-source-inclusive self-export", () => {
  it("storage-less installs export resume.json + manifest.json only, over the real route", async () => {
    const session = await candidateSession();
    await seedMaterials(session.personId);
    const response = await runArchive(session.cookie);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("content-disposition")).toContain("matchwire-export.zip");
    const body = await bodyOf(response);
    expect(body).toContain("resume.json");
    expect(body).toContain("manifest.json");
    // The projection carries the session email (the one identity exception).
    expect(body).toContain(session.email);
    expect(body).toContain("Taro Export");
    // The inventory names both sources with their kinds and the URL coordinate.
    expectSourceInventory(body);
    // No stored originals without storage.
    expect(body).not.toContain("materials/");
  });

  it("with storage, the stored originals ride under materials/ with safe names", async () => {
    const session = await candidateSession();
    await seedMaterials(session.personId);
    const stream = await buildExportArchive(
      session.personId,
      { resumeJson: `${JSON.stringify(resume)}\n` },
      {
        storageConfigured: () => true,
        getBytes: async (key) => new TextEncoder().encode(`FILE-BYTES-OF:${key}`),
      },
    );
    const body = Buffer.from(await new Response(stream).arrayBuffer()).toString("utf8");
    expect(body).toContain("materials/resume.pdf");
    // STORE mode keeps entry bytes readable — the original rode in whole.
    expect(body).toContain("FILE-BYTES-OF:imports/x/y/resume.pdf");
    // The url material has no stored object and adds no materials/ entry.
    expect(body.match(/materials\//g)?.length).toBe(2); // local header + central directory
  });

  it("pasted materials export their in-row body even without storage", async () => {
    const session = await candidateSession();
    await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        {
          kind: "pasted_text",
          ref: "",
          label: "Work history highlights",
          content:
            "Work history highlights\nThree years of Go and payment infrastructure operations.",
        },
      ],
    });
    const response = await runArchive(session.cookie);
    const body = await bodyOf(response);
    // The pasted body is the person's original document: it rides the
    // materials-inclusive guarantee from its in-row column, storage or not.
    expect(body).toContain("materials/Work history highlights.txt");
    expect(body).toContain("Three years of Go and payment infrastructure operations.");
  });

  it("AC-4: the zip's resume.json is the /profile/export body byte for byte, the saved locale's occupation name inside", async () => {
    const SRE_URI = "http://data.europa.eu/esco/occupation/test-archive-sre";
    const NAME_JA = "サイト信頼性エンジニア";
    await upsertOccupationVocabulary(t.db, {
      entries: [
        {
          escoUri: SRE_URI,
          names: {
            en: "site reliability engineer",
            ja: NAME_JA,
            zhHans: "网站可靠性工程师",
            zhHant: "網站可靠性工程師",
          },
        },
      ],
    });
    const [row] = await t.db
      .select({ id: occupations.id })
      .from(occupations)
      .where(eq(occupations.escoUri, SRE_URI));
    if (row === undefined) throw new Error("the seeded occupation is missing");
    const session = await candidateSession();
    const record = await getCandidateProfile(getDb(), session.personId);
    if (record === null) throw new Error("profile missing");
    await saveCandidateProfileSections(getDb(), {
      personId: session.personId,
      sections: { desiredOccupations: [{ id: row.id }] },
      expectedVersion: record.version,
    });
    await t.db.update(persons).set({ locale: "ja" }).where(eq(persons.id, session.personId));

    const plain = await bodyOf(
      await runRoute(plainExportLoader, "http://localhost/profile/export", session.cookie),
    );
    expect(plain).toContain(NAME_JA);
    // STORED entries: the plain body appears verbatim inside the archive bytes.
    const archive = await bodyOf(await runArchive(session.cookie));
    expect(archive).toContain(plain);
  });
});
