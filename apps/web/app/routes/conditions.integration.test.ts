import { recordProfileCommits } from "../testing/candidate-profile-commits";
import { randomUUID } from "node:crypto";
import {
  closeDb,
  listPrivateConditionRows,
  markPersonOnboarded,
  saveCandidateProfileSections,
  occupations,
  organizations,
  persons,
  saveIntent,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import { createTestDb, seedOccupationRows, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  BASICS_SUMMARY_MAX_LENGTH,
  type CandidateProfile,
  jobFrameCountSchema,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { action, loader } from "./conditions";

/**
 * With a real database (ADR-0056), intent saves normalize derived openToWork
 * while preserving availability, and section-level condition saves enforce
 * expectedVersion conflicts.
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
  // The save chokes refuse an occupation number that names no row.
  await seedOccupationRows(t.db, [
    { id: "00000000-0000-4000-8000-00000000c001" },
    { id: "00000000-0000-4000-8000-00000000c002" },
    { id: "00000000-0000-4000-8000-00000000c003" },
  ]);
  // Sign-up requires at least one organization to exist in the market.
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

async function runLoader(cookie: string, language?: string): Promise<LoaderData> {
  const headers = { cookie, ...(language === undefined ? {} : { "accept-language": language }) };
  const request = new Request("http://localhost/conditions", { headers });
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

async function runAction(fields: Record<string, string>, cookie?: string): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request("http://localhost/conditions", {
    method: "POST",
    body: form,
    headers: cookie === undefined ? {} : { cookie },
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

async function resumeOf(personId: string): Promise<CandidateProfile> {
  const [row] = await t.db
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, personId));
  if (row === undefined) throw new Error("person missing");
  return row.resume as CandidateProfile;
}

describe("/conditions loader", () => {
  it("returns the profile and initial count together", async () => {
    const { cookie } = await candidateSession();
    const loaded = await runLoader(cookie);
    expect(loaded.version).toBe(1);
    expect(loaded.profile.desiredOccupations).toEqual([]);
    expect(loaded.profile.desiredLocations).toEqual([]);
    expect(loaded).not.toHaveProperty("initialCountry");
    expect(loaded.profile).not.toHaveProperty("defaultCountry");
    expect(loaded.profile.desiredSalaryRows).toEqual([]);
    expect(loaded.profile.desiredOfficeFrequency).toEqual({
      min: "remote_only",
      max: "office_daily",
    });
    expect(loaded.profile.sideJobDesire).toBeNull();
    expect(loaded.profile.currentSalary).toBeNull();
    expect(loaded.verification).toEqual({});
    expect(loaded).not.toHaveProperty("delegations");
    expect(jobFrameCountSchema.parse(loaded.initialCount).total).toBe(0);
    expect(loaded).not.toHaveProperty("onboardingNext");
  });

  // Goes with the decision it holds, in the pull request that supersedes ADR-0232.
  it("keeps condition defaults independent of request language and residence (ADR-0232)", async () => {
    const { cookie, personId } = await candidateSession();
    /** Everything the screen starts from: the title is copy, the version counts saves. */
    const startOf = async (language: string) => {
      const { metaTitle, version: _version, ...start } = await runLoader(cookie, language);
      return { metaTitle, start };
    };
    const retired =
      "a starting country or currency taken from the request language or the residence is retired (ADR-0232)";
    const japanese = await startOf("ja");
    const english = await startOf("en");
    // The two requests really ran in two languages.
    expect(english.metaTitle).not.toBe(japanese.metaTitle);
    expect(english.start, retired).toEqual(japanese.start);

    const { basics } = await resumeOf(personId);
    await saveCandidateProfileSections(t.db, {
      personId,
      expectedVersion: 1,
      sections: { basics: { ...basics, location: { countryCode: "DE" } } },
    });
    expect((await resumeOf(personId)).basics.location?.countryCode).toBe("DE");
    expect((await startOf("ja")).start, retired).toEqual(japanese.start);
    expect((await startOf("en")).start, retired).toEqual(japanese.start);
  });
});

describe("/conditions save-intent", () => {
  it("saves mobility and normalizes derived openToWork", async () => {
    const { cookie, personId } = await candidateSession();
    const saved = await runAction(
      { _action: "save-intent", expectedVersion: "1", mobility: "open_to_move" },
      cookie,
    );
    expect(saved).toEqual({ ok: true, saved: "intent", version: 2 });
    const resume = await resumeOf(personId);
    expect(resume.mobility).toBe("open_to_move");
    expect(resume.openToWork).toBe(true);

    const lowered = await runAction(
      { _action: "save-intent", expectedVersion: "2", mobility: "not_looking" },
      cookie,
    );
    expect(lowered).toEqual({ ok: true, saved: "intent", version: 3 });
    const after = await resumeOf(personId);
    expect(after.mobility).toBe("not_looking");
    // Canonical normalization removes a derived false key (ADR-0084).
    expect(after.openToWork).toBeFalsy();
  });

  it("rejects obsolete open_to_info input with 400 and no writes", async () => {
    const { cookie, personId } = await candidateSession();
    const rejected = await runAction(
      { _action: "save-intent", expectedVersion: "1", mobility: "open_to_info" },
      cookie,
    );
    expect(statusOf(rejected)).toBe(400);
    // Nothing was written: the self-signup default (open_to_move) survives.
    const resume = await resumeOf(personId);
    expect(resume.mobility).toBe("open_to_move");
  });

  it("preserves availability.earliestStartDate when merging mobility", async () => {
    const { cookie, personId } = await candidateSession();
    // Legacy intent data must survive even though its former UI no longer exists.
    await saveIntent(t.db, {
      personId,
      intent: {
        sideJobDesire: "open",
        // clock-free: the merge regression round-trips an opaque preferred start date without consulting the clock
        availability: { earliestStartDate: "2026-10-01", weeklyHours: 20 },
      },
      expectedVersion: 1,
    });
    const saved = await runAction(
      { _action: "save-intent", expectedVersion: "2", mobility: "actively_looking" },
      cookie,
    );
    expect(saved).toEqual({ ok: true, saved: "intent", version: 3 });
    const resume = await resumeOf(personId);
    expect(resume.mobility).toBe("actively_looking");
    // clock-free: echo the seed above without consulting the clock
    expect(resume.availability?.earliestStartDate).toBe("2026-10-01");
    expect(resume.availability?.weeklyHours).toBe(20);
    expect(resume.sideJobDesire).toBe("open");
  });

  it("preserves mobility and availability on sideJobDesire-only updates", async () => {
    const { cookie, personId } = await candidateSession();
    await saveIntent(t.db, {
      personId,
      intent: {
        mobility: "open_to_move",
        // clock-free: the merge regression round-trips an opaque preferred start date without consulting the clock
        availability: { earliestStartDate: "2026-10-01", weeklyHours: 20 },
      },
      expectedVersion: 1,
    });
    const saved = await runAction(
      { _action: "save-intent", expectedVersion: "2", sideJobDesire: "open" },
      cookie,
    );
    expect(saved).toEqual({ ok: true, saved: "intent", version: 3 });
    const resume = await resumeOf(personId);
    expect(resume.sideJobDesire).toBe("open");
    expect(resume.mobility).toBe("open_to_move");
    // clock-free: echo the seed above without consulting the clock
    expect(resume.availability?.earliestStartDate).toBe("2026-10-01");
    expect(resume.availability?.weeklyHours).toBe(20);
    // The shared version advances and the loader reflects the merged state.
    const loaded = await runLoader(cookie);
    expect(loaded.version).toBe(3);
    expect(loaded.profile.sideJobDesire).toBe("open");

    // Boundary vocabulary rejects unknown values with 400.
    const rejected = await runAction(
      { _action: "save-intent", expectedVersion: "3", sideJobDesire: "sometimes" },
      cookie,
    );
    expect(statusOf(rejected)).toBe(400);
  });

  it("returns 409 for stale sideJobDesire writes", async () => {
    const { cookie } = await candidateSession();
    const conflicted = await runAction(
      { _action: "save-intent", expectedVersion: "9", sideJobDesire: "not_open" },
      cookie,
    );
    expect(statusOf(conflicted)).toBe(409);
  });

  it("marks version conflicts with 409 without automatic retries", async () => {
    const { cookie } = await candidateSession();
    const conflicted = await runAction(
      { _action: "save-intent", expectedVersion: "9", mobility: "open_to_move" },
      cookie,
    );
    expect(statusOf(conflicted)).toBe(409);
    // The machine-readable marker drives the client's explicit revalidation.
    expect((conflicted as { data: { conflict?: boolean } }).data.conflict).toBe(true);
  });
});

const SRE_VOCAB_URI = "http://data.europa.eu/esco/occupation/test-conditions-sre";

describe("loads occupation names in the viewer's language on /conditions", () => {
  it("shows traditional Chinese for a saved sre name and rejects missing occupation ids without writes", async () => {
    await upsertOccupationVocabulary(t.db, {
      entries: [
        {
          escoUri: SRE_VOCAB_URI,
          names: {
            en: "site reliability engineer",
            ja: "サイト信頼性エンジニア",
            zhHans: "网站可靠性工程师",
            zhHant: "網站可靠性工程師",
          },
        },
      ],
    });
    const [sre] = await t.db
      .select({ id: occupations.id })
      .from(occupations)
      .where(eq(occupations.escoUri, SRE_VOCAB_URI));
    if (sre === undefined) throw new Error("the seeded occupation is missing");
    const { cookie, personId } = await candidateSession();
    const ghost = "00000000-0000-4000-8000-00000000ffff";
    // The route takes any uuid the JSON carries; the choke's row check turns a
    // number without a row into the generic invalid-submission 400, zero writes.
    const refused = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({
          desiredOccupations: [
            { id: sre.id, name: "sre" },
            { id: ghost, name: "Unknown occupation" },
          ],
        }),
      },
      cookie,
    );
    expect(statusOf(refused)).toBe(400);
    expect((await resumeOf(personId)).desiredOccupations).toBeUndefined();
    expect(
      await runAction(
        {
          _action: "save-conditions",
          expectedVersion: "1",
          fields: JSON.stringify({ desiredOccupations: [{ id: sre.id, name: "sre" }] }),
        },
        cookie,
      ),
    ).toEqual({ ok: true, saved: "conditions", version: 2 });
    const loaded = await runLoader(`${cookie}; mw_locale=zh-Hant`);
    expect(loaded.profile.desiredOccupations).toEqual([{ id: sre.id, name: "網站可靠性工程師" }]);
  });
});

describe("/conditions save-conditions", () => {
  it("saves occupation, location, salary and work style independently with one page version", async () => {
    const { cookie, personId } = await candidateSession();

    const occupations = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({
          desiredOccupations: [
            { id: "00000000-0000-4000-8000-00000000c001", name: "SRE" },
            { id: "00000000-0000-4000-8000-00000000c002", name: "Infrastructure generalist" },
          ],
        }),
      },
      cookie,
    );
    expect(occupations).toEqual({ ok: true, saved: "conditions", version: 2 });

    const locations = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "2",
        fields: JSON.stringify({
          desiredLocations: ["JP-13", "US"],
          desiredSalaries: [],
        }),
      },
      cookie,
    );
    expect(locations).toEqual({ ok: true, saved: "conditions", version: 3 });

    const salaries = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "3",
        fields: JSON.stringify({
          desiredSalaries: [{ currency: "JPY", min: 5000000, unit: "YEAR" }],
        }),
      },
      cookie,
    );
    expect(salaries).toEqual({ ok: true, saved: "conditions", version: 4 });

    const workstyle = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "4",
        fields: JSON.stringify({
          desiredOfficeFrequency: { min: "office_monthly", max: "office_3_4_days" },
        }),
      },
      cookie,
    );
    expect(workstyle).toEqual({ ok: true, saved: "conditions", version: 5 });

    const resume = await resumeOf(personId);
    expect(resume.desiredOccupations).toEqual([
      { id: "00000000-0000-4000-8000-00000000c001" },
      { id: "00000000-0000-4000-8000-00000000c002" },
    ]);
    expect(resume.desiredLocations).toEqual(["JP-13", "US"]);
    expect(resume.desiredSalaries).toEqual([{ currency: "JPY", min: 5000000, unit: "YEAR" }]);
    expect(resume.desiredOfficeFrequency).toEqual({
      min: "office_monthly",
      max: "office_3_4_days",
    });

    const salaryUpperBound = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "5",
        fields: JSON.stringify({
          desiredSalaries: [{ currency: "JPY", min: 5_000_000, max: 8_000_000, unit: "YEAR" }],
        }),
      },
      cookie,
    );
    expect(statusOf(salaryUpperBound)).toBe(400);
    expect((await resumeOf(personId)).desiredSalaries).toEqual([
      { currency: "JPY", min: 5_000_000, unit: "YEAR" },
    ]);

    // Null clears office-frequency preference from the stored document.
    const reset = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "5",
        fields: JSON.stringify({ desiredOfficeFrequency: null }),
      },
      cookie,
    );
    expect(reset).toEqual({ ok: true, saved: "conditions", version: 6 });
    expect((await resumeOf(personId)).desiredOfficeFrequency).toBeUndefined();
  });

  it("replaces employment types together and rejects empty or duplicate lists without writes", async () => {
    const { cookie, personId } = await candidateSession();
    const saved = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({ desiredEmploymentTypes: ["FULL_TIME", "TEMPORARY"] }),
      },
      cookie,
    );
    expect(saved).toEqual({ ok: true, saved: "conditions", version: 2 });
    expect((await resumeOf(personId)).desiredEmploymentTypes).toEqual(["FULL_TIME", "TEMPORARY"]);

    // Door ①: the retired "clear to []" spelling is a typed refusal —
    // nothing is written and the stored list survives.
    const cleared = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "2",
        fields: JSON.stringify({ desiredEmploymentTypes: [] }),
      },
      cookie,
    );
    expect(statusOf(cleared)).toBe(400);
    expect((await resumeOf(personId)).desiredEmploymentTypes).toEqual(["FULL_TIME", "TEMPORARY"]);

    const duplicated = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "2",
        fields: JSON.stringify({ desiredEmploymentTypes: ["FULL_TIME", "FULL_TIME"] }),
      },
      cookie,
    );
    expect(statusOf(duplicated)).toBe(400);
    expect((await resumeOf(personId)).desiredEmploymentTypes).toEqual(["FULL_TIME", "TEMPORARY"]);
  });

  it("rejects empty locations but preserves omitted locations while saving other fields", async () => {
    const { cookie, personId } = await candidateSession();
    const saved = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({ desiredLocations: ["JP-13"] }),
      },
      cookie,
    );
    expect(saved).toEqual({ ok: true, saved: "conditions", version: 2 });
    expect((await resumeOf(personId)).desiredLocations).toEqual(["JP-13"]);

    // Door ①: the retired "clear to []" spelling is a typed refusal —
    // nothing is written and the stored list survives.
    const cleared = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "2",
        fields: JSON.stringify({ desiredLocations: [] }),
      },
      cookie,
    );
    expect(statusOf(cleared)).toBe(400);
    expect((await resumeOf(personId)).desiredLocations).toEqual(["JP-13"]);

    // Absent = keep: a save that omits the key writes the other field and
    // leaves the stored locations untouched (the empty-list client posture —
    // the payload never carries the key while the list is empty).
    const other = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "2",
        fields: JSON.stringify({
          desiredOccupations: [{ id: "00000000-0000-4000-8000-00000000c003", name: "SRE" }],
        }),
      },
      cookie,
    );
    expect(other).toEqual({ ok: true, saved: "conditions", version: 3 });
    expect((await resumeOf(personId)).desiredLocations).toEqual(["JP-13"]);
  });

  it("collapses overlapping countries and regions before saving", async () => {
    const { cookie, personId } = await candidateSession();
    const saved = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({ desiredLocations: ["JP", "JP-13"] }),
      },
      cookie,
    );
    expect(saved).toEqual({ ok: true, saved: "conditions", version: 2 });
    // The write choke's meaning-preserving fold: the country covers the
    // region, so the contained entry never reaches the store.
    expect((await resumeOf(personId)).desiredLocations).toEqual(["JP"]);
  });

  it("saves current salary and removes its key when cleared", async () => {
    const { cookie, personId } = await candidateSession();
    const saved = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({
          currentSalary: { currency: "JPY", amount: 8000000, provenance: "provided" },
        }),
      },
      cookie,
    );
    expect(saved).toEqual({ ok: true, saved: "conditions", version: 2 });
    expect((await resumeOf(personId)).currentSalary).toEqual({
      currency: "JPY",
      amount: 8000000,
      provenance: "provided",
    });
    const loaded = await runLoader(cookie);
    expect(loaded.profile.currentSalary).toEqual({
      currency: "JPY",
      amount: 8000000,
      provenance: "provided",
    });

    // Null current salary likewise removes the stored key.
    const cleared = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "2",
        fields: JSON.stringify({ currentSalary: null }),
      },
      cookie,
    );
    expect(cleared).toEqual({ ok: true, saved: "conditions", version: 3 });
    expect((await resumeOf(personId)).currentSalary).toBeUndefined();
  });

  it("marks typed version conflicts with 409 without writes", async () => {
    const { cookie, personId } = await candidateSession();
    const conflicted = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "9",
        fields: JSON.stringify({ desiredLocations: ["JP-13"] }),
      },
      cookie,
    );
    expect(statusOf(conflicted)).toBe(409);
    expect((conflicted as { data: { conflict?: boolean } }).data.conflict).toBe(true);
    expect((await resumeOf(personId)).desiredLocations).toBeUndefined();
  });

  it("allows 20 preferred occupations and rejects 21 with 400", async () => {
    const occupationsOf = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `00000000-0000-4000-8000-0000000000${index.toString(16).padStart(2, "0")}`,
        name: `Occupation ${index}`,
      }));
    const { cookie, personId } = await candidateSession();
    await seedOccupationRows(t.db, occupationsOf(21));

    const atCeiling = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({ desiredOccupations: occupationsOf(20) }),
      },
      cookie,
    );
    expect(atCeiling).toEqual({ ok: true, saved: "conditions", version: 2 });
    expect((await resumeOf(personId)).desiredOccupations).toHaveLength(20);

    // The UI prevents overflow, but the contract must enforce its own limit.
    const overCeiling = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "2",
        fields: JSON.stringify({ desiredOccupations: occupationsOf(21) }),
      },
      cookie,
    );
    expect(statusOf(overCeiling)).toBe(400);
    expect((await resumeOf(personId)).desiredOccupations).toHaveLength(20);
  });

  it("rejects unrelated fields such as basics with 400", async () => {
    const { cookie, personId } = await candidateSession();
    const rejected = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({ basics: { name: "Rewrite" } }),
      },
      cookie,
    );
    expect(statusOf(rejected)).toBe(400);
    // The sign-up profile is nameless; the refused save must not
    // have smuggled the basics rewrite in.
    expect((await resumeOf(personId)).basics.name).toBeUndefined();
  });
});

describe("/conditions restore-private-condition", () => {
  it("restores a snapshot that an earlier release took with concept tags, its rule unchanged", async () => {
    const { cookie, personId } = await candidateSession();
    const kept = {
      text: "Decline jobs without full remote work",
      position: 0,
      classification: "auto",
      enabled: false,
      rule: { kind: "reject", when: [{ field: "remote", anyOf: ["none", "hybrid"] }] },
    };
    expect(
      await runAction(
        {
          _action: "restore-private-condition",
          snapshot: JSON.stringify({ ...kept, conceptTags: ["remote-work"] }),
        },
        cookie,
      ),
    ).toMatchObject({ ok: true, saved: "privateConditionRestored" });
    const rows = await listPrivateConditionRows(t.db, personId);
    expect(rows).toMatchObject([kept]);
    expect(rows[0]).not.toHaveProperty("conceptTags");
  });
});

describe("retired organization fields on /conditions", () => {
  it("explains the length limit when rejecting an overlong introduction", async () => {
    const { cookie, personId } = await candidateSession();
    // Seeded straight into the column: every write path now refuses this
    // document, so only a pre-ceiling store can produce the state under test.
    const stored = await resumeOf(personId);
    await t.db
      .update(persons)
      .set({
        resume: {
          ...stored,
          basics: { ...stored.basics, summary: "a".repeat(BASICS_SUMMARY_MAX_LENGTH + 1) },
        },
      })
      .where(eq(persons.id, personId));

    const rejected = await runAction(
      {
        _action: "save-conditions",
        expectedVersion: "1",
        fields: JSON.stringify({ desiredLocations: ["JP-13"] }),
      },
      cookie,
    );
    expect(statusOf(rejected)).toBe(400);
    expect((rejected as { data: { error?: string } }).data.error).toContain(
      String(BASICS_SUMMARY_MAX_LENGTH),
    );
    expect((await resumeOf(personId)).desiredLocations).toBeUndefined();
  });
});

it("keeps concurrent location and intent saves paired with their own preparations", async () => {
  const { calls, prepared } = await recordProfileCommits();
  const people = await Promise.all([candidateSession(), candidateSession()]);
  await Promise.all(
    people.map(async ({ cookie, personId }, index) => {
      await markPersonOnboarded(t.db, { personId });
      await saveCandidateProfileSections(t.db, {
        personId,
        expectedVersion: 1,
        sections: {
          work: [{ name: "A", position: "B", provenance: "provided" }],
          mobility: index === 0 ? "not_looking" : "open_to_move",
          ...(index === 0 ? { desiredLocations: ["JP"] } : {}),
        },
      });
      const fields: Record<string, string> =
        index === 0
          ? { _action: "save-intent", mobility: "open_to_move" }
          : { _action: "save-conditions", fields: JSON.stringify({ desiredLocations: ["JP"] }) };
      expect(await runAction({ ...fields, expectedVersion: "2" }, cookie)).toMatchObject({
        ok: true,
        version: 3,
      });
    }),
  );
  expect(calls).toHaveLength(2);
  expect(new Set(prepared.values()).size).toBe(2);
  for (const { personId } of people) {
    const fact = calls.find((c) => c.personId === personId);
    expect(fact).toMatchObject({ matchingReady: true, source: "ui" });
    expect(fact?.operation).toBe(prepared.get(personId));
    expect(fact?.operation).toEqual({});
  }
});
