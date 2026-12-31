import { readFile } from "node:fs/promises";
import {
  createOrgImportSources,
  getCompanyProfile,
  jobs,
  listOrgImportSources,
  llmBudgetDay,
  llmSpendLedger,
  organizations,
  saveCompanyProfile,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CompanyProfile, JobPosting } from "@matchwire/schema";
import {
  COMPANY_PROFILE_VERSION,
  companyImportFragmentSchema,
  jobImportFragmentSchema,
  PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { APICallError } from "ai";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportFetchFn } from "./import-source-shared";
import {
  processOrgImportSource,
  type ProcessOrgImportSourceDeps,
} from "./process-org-import-source";
import { recordDialsOutside, resolveEveryNameTo } from "./testing/outbound-network";

/**
 * A real database with fake fetch, storage, and LLM seams verifies
 * face-dispatched draft growth (the row's job_id
 * picks the extraction seam AND the boundary schema), the shared guarded
 * URL fetch (with no fetch seam, the default fetch checks what the name
 * resolves to), transient throw-to-retry vs final-attempt conversion, and the
 * structural write boundary: a worker run writes only its own tray row, never
 * `organization_profiles` or `jobs` (zero-auto-commit, asserted here).
 */

let t: TestDb;
let organizationId: string;
let jobId: string;

const context = () => ({ organizationId });

const posting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Backend Engineer",
  description: "",
} as unknown as JobPosting;

const companyProfile: CompanyProfile = {
  schemaVersion: COMPANY_PROFILE_VERSION,
  intro: "Confirmed introduction",
  facts: [{ label: "Founded", value: "2013" }],
};

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
  jobId = first(
    await t.db
      .insert(jobs)
      .values({ organizationId: organizationId, title: posting.title, posting })
      .returning(),
  ).id;
  // A confirmed canonical document on each face — the zero-auto-commit
  // assertions below prove the worker never touches either.
  await saveCompanyProfile(t.db, context(), { profile: companyProfile });
});

const companyFragment = companyImportFragmentSchema.parse({
  intro: "### About us\nWe build instrumentation SaaS.",
  facts: [{ label: "Office", value: "Tokyo" }],
});
// Extended job-face contract: brief candidates + open questions ride the
// same drafted round-trip as the public keys.
const jobFragment = jobImportFragmentSchema.parse({
  description: "### Business and product\nWe simplify month-end closing.",
  skillsRequired: ["Experience closing monthly accounts independently"],
  meetCriteria: "Always meet applicants who handled monthly closing independently",
  openQuestions: ["How often can I work remotely?"],
});

async function seedSource(
  kind: "url" | "file_document" | "pasted_text",
  ref: string,
  face: { jobId: string | null },
  content?: string,
) {
  const [row] = await createOrgImportSources(t.db, context(), {
    jobId: face.jobId,
    sources: [{ kind, ref, label: ref === "" ? "Pasted" : ref, content }],
  });
  if (row === undefined) throw new Error("fixture");
  return row;
}

interface FakeResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

/** A recording fake fetch answering per-URL scripted responses. */
function fakeFetch(script: Record<string, FakeResponse | Error>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl: ImportFetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const scripted = script[url];
    if (scripted === undefined) throw new Error(`unscripted fetch: ${url}`);
    if (scripted instanceof Error) throw scripted;
    const headers = new Map(
      Object.entries({ "content-type": "text/html", ...scripted.headers }).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    return {
      status: scripted.status,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      text: async () => scripted.body ?? "",
    };
  };
  return { impl, calls };
}

function deps(overrides: Partial<ProcessOrgImportSourceDeps> = {}): ProcessOrgImportSourceDeps {
  return { attempt: 1, maxAttempts: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS, ...overrides };
}

async function rowNow(id: string, face: { jobId: string | null }) {
  const rows = await listOrgImportSources(t.db, context(), { jobId: face.jobId });
  const row = rows.find((candidate) => candidate.id === id);
  if (row === undefined) throw new Error("row vanished");
  return row;
}

/** The canonical documents on both faces remain byte-identical after a run. */
async function expectCanonicalUntouched() {
  expect(await getCompanyProfile(t.db, context())).toEqual(companyProfile);
  const [job] = await t.db.select().from(jobs).where(eq(jobs.id, jobId));
  expect(job?.posting).toEqual(posting);
}

describe("company face (job_id IS NULL)", () => {
  it("fetches, strips, structures through the COMPANY seam and stores the draft", async () => {
    const source = await seedSource("url", "https://example.com/about", { jobId: null });
    const { impl, calls } = fakeFetch({
      "https://example.com/about": {
        status: 200,
        body: "<html><body><h1>About</h1><p>SaaS for instrumentation</p></body></html>",
      },
    });
    const seen: string[] = [];
    const stages: Array<string | null> = [];
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        fetchImpl: impl,
        extractCompanyFragment: async (text) => {
          seen.push(text);
          stages.push((await rowNow(source.id, { jobId: null })).stage);
          return companyFragment;
        },
        extractJobFragment: async () => {
          throw new Error("wrong face: the job seam must not run for a company row");
        },
      }),
    );
    const row = await rowNow(source.id, { jobId: null });
    expect(stages).toEqual(["extracting"]);
    expect(row.stage).toBeNull();
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment).toEqual(companyFragment);
    expect(row.draft?.resolved).toEqual({});
    // The extraction seam saw the STRIPPED text, never raw HTML — the
    // fragment in the row is the seam's reconstruction, not a transcript.
    expect(seen[0]).toBe("About SaaS for instrumentation");
    expect(calls[0]?.headers["user-agent"]).toBe("matchwire-import/1");
    await expectCanonicalUntouched();
  });
});

describe("job face (job_id = the job)", () => {
  it("structures through the JOB seam and never touches jobs.posting", async () => {
    const source = await seedSource("url", "https://example.com/jd", { jobId });
    const { impl } = fakeFetch({
      "https://example.com/jd": { status: 200, body: "<html><body>JD text</body></html>" },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        fetchImpl: impl,
        extractJobFragment: async () => jobFragment,
        extractCompanyFragment: async () => {
          throw new Error("wrong face: the company seam must not run for a job row");
        },
      }),
    );
    const row = await rowNow(source.id, { jobId });
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment).toEqual(jobFragment);
    await expectCanonicalUntouched();
  });

  it("classifies a seam answer that fails the face contract as extraction_failed", async () => {
    const source = await seedSource("url", "https://example.com/jd", { jobId });
    const { impl } = fakeFetch({
      "https://example.com/jd": { status: 200, body: "<html><body>JD text</body></html>" },
    });
    // A company-shaped answer on the job face fails the strict boundary
    // parse; on the LAST attempt it converts to failed.
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        attempt: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
        fetchImpl: impl,
        extractJobFragment: async () => companyFragment as never,
      }),
    );
    const row = await rowNow(source.id, { jobId });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("extraction_failed");
    await expectCanonicalUntouched();
  });

  it("fails a non-retryable provider error on the first attempt (no retry budget spent)", async () => {
    const source = await seedSource("url", "https://example.com/jd", { jobId });
    const { impl } = fakeFetch({
      "https://example.com/jd": { status: 200, body: "<html><body>JD text</body></html>" },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        attempt: 1,
        fetchImpl: impl,
        extractJobFragment: async () => {
          throw new APICallError({
            message: "credit balance is too low",
            url: "https://api.anthropic.com/v1/messages",
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
          });
        },
      }),
    );
    const row = await rowNow(source.id, { jobId });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("extraction_unavailable");
    await expectCanonicalUntouched();
  });
});

describe("file_document sources (PDF)", () => {
  const fixture = (name: string) =>
    readFile(new URL(`./testing/fixtures/${name}`, import.meta.url)).then(
      (buffer) => new Uint8Array(buffer),
    );

  it("reads the PDF back by key, extracts text, and structures by face", async () => {
    const source = await seedSource("file_document", "imports/org/t/deck-1.pdf", {
      jobId: null,
    });
    const bytes = await fixture("resume.pdf");
    const seen: string[] = [];
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        readFileBytes: async (key) => {
          expect(key).toBe("imports/org/t/deck-1.pdf");
          return bytes;
        },
        extractCompanyFragment: async (text) => {
          seen.push(text);
          return companyFragment;
        },
      }),
    );
    const row = await rowNow(source.id, { jobId: null });
    expect(row.status).toBe("drafted");
    // The real unpdf extraction ran: the fixture's text layer reached the seam.
    expect(seen[0]?.length).toBeGreaterThan(0);
    await expectCanonicalUntouched();
  });

  it("marks storage read-back failure transient: throws before the last attempt", async () => {
    const source = await seedSource("file_document", "imports/org/t/gone.pdf", { jobId: null });
    await expect(
      processOrgImportSource(
        t.db,
        { organizationId, sourceId: source.id },
        deps({
          readFileBytes: async () => {
            throw new Error("S3 unreachable");
          },
        }),
      ),
    ).rejects.toThrow();
    expect((await rowNow(source.id, { jobId: null })).status).toBe("processing");
  });
});

describe("pasted_text sources", () => {
  it("feeds the in-row content to the face seam with neither fetch nor storage", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Pasted job description.");
    const seen: string[] = [];
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        fetchImpl: async () => {
          throw new Error("pasted_text must not fetch");
        },
        readFileBytes: async () => {
          throw new Error("pasted_text must not read storage");
        },
        extractJobFragment: async (text) => {
          seen.push(text);
          return jobFragment;
        },
      }),
    );
    const row = await rowNow(source.id, { jobId });
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment).toEqual(jobFragment);
    expect(seen).toEqual(["Pasted job description."]);
    await expectCanonicalUntouched();
  });

  it("converts a content-less row to no_extractable_content without retrying", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Discarded text");
    // Registration guarantees content; simulate a corrupted row directly.
    await t.db.execute(
      sql`UPDATE organization_import_sources SET content = NULL WHERE id = ${source.id}`,
    );
    await processOrgImportSource(t.db, { organizationId, sourceId: source.id }, deps());
    const row = await rowNow(source.id, { jobId });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("no_extractable_content");
  });
});

describe("failure discipline", () => {
  it("converts a 403 refusal to fetch_refused without retrying", async () => {
    const source = await seedSource("url", "https://example.com/bot-walled", { jobId: null });
    const { impl } = fakeFetch({ "https://example.com/bot-walled": { status: 403 } });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ fetchImpl: impl }),
    );
    const row = await rowNow(source.id, { jobId: null });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("fetch_refused");
  });

  it("with no fetch seam, the default fetch checks the resolved addresses before it connects", async () => {
    const source = await seedSource("url", "https://example.com/about", { jobId: null });
    resolveEveryNameTo("10.0.0.5");
    const dialled = recordDialsOutside(t.url);
    try {
      await processOrgImportSource(t.db, { organizationId, sourceId: source.id }, deps());
    } finally {
      vi.restoreAllMocks();
    }
    expect(dialled).toEqual([]);
    const row = await rowNow(source.id, { jobId: null });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("unfetchable_url");
  });

  it("throws a transient failure for Graphile's backoff, then converts on the last attempt", async () => {
    const source = await seedSource("url", "https://example.com/flaky", { jobId: null });
    const { impl } = fakeFetch({
      "https://example.com/flaky": new Error("ECONNRESET"),
    });
    await expect(
      processOrgImportSource(
        t.db,
        { organizationId, sourceId: source.id },
        deps({ fetchImpl: impl }),
      ),
    ).rejects.toThrow();
    expect((await rowNow(source.id, { jobId: null })).status).toBe("processing");

    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ attempt: PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS, fetchImpl: impl }),
    );
    const row = await rowNow(source.id, { jobId: null });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("fetch_failed");
  });

  it("stands down on a deleted or settled row (idempotent no-op)", async () => {
    // A payload whose row does not exist: nothing happens, nothing throws.
    await processOrgImportSource(t.db, { organizationId, sourceId: crypto.randomUUID() }, deps());
    const source = await seedSource("url", "https://example.com/done", { jobId: null });
    const { impl } = fakeFetch({
      "https://example.com/done": { status: 200, body: "<html><body>x</body></html>" },
    });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ fetchImpl: impl, extractCompanyFragment: async () => companyFragment }),
    );
    // A stale retry of the settled row never regresses it and never refetches.
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        fetchImpl: async () => {
          throw new Error("must not fetch a settled row");
        },
      }),
    );
    expect((await rowNow(source.id, { jobId: null })).status).toBe("drafted");
  });
});

describe("deterministic sanitizers + length retry", () => {
  it("re-extracts exactly once on an over-ceiling answer, then drops the still-over field into drafted", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Long job posting");
    const calls: Array<boolean | undefined> = [];
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        extractJobFragment: async (_text, _source, options) => {
          calls.push(options?.lengthRetry);
          return {
            description: "### Business and product\nBody.",
            meetCriteria: "a".repeat(2_001),
          };
        },
      }),
    );
    const row = await rowNow(source.id, { jobId });
    // Exactly ONE strengthened re-extraction, then field-granular drop — the
    // row succeeds as drafted instead of burning the transient retry band.
    expect(calls).toEqual([undefined, true]);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment).toEqual({ description: "### Business and product\nBody." });
    await expectCanonicalUntouched();
  });

  it("adopts the second answer when it fits the ceiling", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Long job posting");
    let attemptCount = 0;
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        extractJobFragment: async (_text, _source, options) => {
          attemptCount += 1;
          return options?.lengthRetry === true
            ? { meetCriteria: "Compressed criteria" }
            : { meetCriteria: "a".repeat(2_001) };
        },
      }),
    );
    const row = await rowNow(source.id, { jobId });
    expect(attemptCount).toBe(2);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment).toEqual({ meetCriteria: "Compressed criteria" });
  });

  it("never re-extracts when nothing is over the ceiling", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Job posting");
    let attemptCount = 0;
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        extractJobFragment: async () => {
          attemptCount += 1;
          return jobFragment;
        },
      }),
    );
    expect(attemptCount).toBe(1);
    expect((await rowNow(source.id, { jobId })).draft?.fragment).toEqual(jobFragment);
  });

  it("company face: a still-over intro drops alone and an over-ceiling fact drops its entry", async () => {
    const source = await seedSource("pasted_text", "", { jobId: null }, "Pasted company profile");
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        extractCompanyFragment: async () => ({
          intro: "a".repeat(20_001),
          facts: [
            { label: "Founded", value: "2013" },
            { label: "Location", value: "a".repeat(201) },
          ],
        }),
      }),
    );
    const row = await rowNow(source.id, { jobId: null });
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment).toEqual({ facts: [{ label: "Founded", value: "2013" }] });
  });

  it("drops a brief-candidate field carrying protected-attribute vocabulary before a human sees it", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Pasted recruiting notes");
    let attemptCount = 0;
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        extractJobFragment: async () => {
          attemptCount += 1;
          return {
            description: "### Business and product\nAccounting SaaS development.",
            skillsRequired: ["Monthly close"],
            meetCriteria: "Always meet applicants who handled monthly closing independently",
            declineCriteria: "35歳以下のみ、国籍は日本のみ",
          };
        },
      }),
    );
    const row = await rowNow(source.id, { jobId });
    expect(attemptCount).toBe(1);
    expect(row.status).toBe("drafted");
    // Field-granular: the tainted field is gone, its clean siblings survive.
    expect(row.draft?.fragment).toEqual({
      description: "### Business and product\nAccounting SaaS development.",
      skillsRequired: ["Monthly close"],
      meetCriteria: "Always meet applicants who handled monthly closing independently",
    });
    await expectCanonicalUntouched();
  });

  it("demotes a non-canonical description heading on its way into the draft", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Pasted job posting");
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        extractJobFragment: async () => ({
          description: "### 事業とプロダクト\nDevelopment.\n### 求める人物像\nIndependent worker.",
        }),
      }),
    );
    expect((await rowNow(source.id, { jobId })).draft?.fragment).toEqual({
      description: "### 事業とプロダクト\nDevelopment.\n求める人物像\nIndependent worker.",
    });
  });
});

describe("the daily LLM spend ledger (ADR-0199): one row-count per model call the import makes", () => {
  // Mid budget day (07:00 JST = 22:00Z boundary): this instant labels 2026-03-10.
  const at = new Date("2026-03-10T03:00:00.000Z");
  const ledger = async () =>
    (await t.db.select().from(llmSpendLedger)).map(({ day, lane, count }) => ({
      day,
      lane,
      count,
    }));
  const spent = (count: number) => [{ day: llmBudgetDay(at), lane: "import_structuring", count }];

  it("a company-face import spends 1", async () => {
    const source = await seedSource("pasted_text", "", { jobId: null }, "Company profile text");
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ now: () => at, extractCompanyFragment: async () => companyFragment }),
    );
    expect((await rowNow(source.id, { jobId: null })).status).toBe("drafted");
    expect(await ledger()).toEqual(spent(1));
  });

  it("the one length re-run is its own attempt — 2", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Long job posting");
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        now: () => at,
        extractJobFragment: async (_text, _source, options) =>
          options?.lengthRetry === true
            ? { meetCriteria: "Compressed criteria" }
            : { meetCriteria: "a".repeat(2_001) },
      }),
    );
    expect((await rowNow(source.id, { jobId })).status).toBe("drafted");
    expect(await ledger()).toEqual(spent(2));
  });

  it("a throwing seam still spends 1, and the retry contract is untouched", async () => {
    const source = await seedSource("pasted_text", "", { jobId: null }, "Company profile text");
    await expect(
      processOrgImportSource(
        t.db,
        { organizationId, sourceId: source.id },
        deps({
          now: () => at,
          extractCompanyFragment: async () => {
            throw new Error("llm down");
          },
        }),
      ),
    ).rejects.toThrow("llm down");
    expect((await rowNow(source.id, { jobId: null })).status).toBe("processing");
    expect(await ledger()).toEqual(spent(1));
  });

  it("a row that fails before the structuring step spends nothing", async () => {
    const source = await seedSource("url", "https://example.com/gone", { jobId: null });
    const { impl } = fakeFetch({ "https://example.com/gone": { status: 404 } });
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ now: () => at, fetchImpl: impl }),
    );
    expect((await rowNow(source.id, { jobId: null })).status).toBe("failed");
    expect(await ledger()).toEqual([]);
  });
});

describe("zero-entry answers fail as no_extractable_content", () => {
  it("company seam answering {} → failed + no_extractable_content on the first attempt, no draft", async () => {
    const source = await seedSource(
      "pasted_text",
      "",
      { jobId: null },
      "Short text without company information.",
    );
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ extractCompanyFragment: async () => ({}) }),
    );
    const row = await rowNow(source.id, { jobId: null });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("no_extractable_content");
    expect(row.draft).toBeNull();
    await expectCanonicalUntouched();
  });

  it("job seam answering {} → the same verdict", async () => {
    const source = await seedSource(
      "pasted_text",
      "",
      { jobId },
      "Short text without job information.",
    );
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({ extractJobFragment: async () => ({}) }),
    );
    const row = await rowNow(source.id, { jobId });
    expect(row.status).toBe("failed");
    expect(row.error).toBe("no_extractable_content");
    expect(row.draft).toBeNull();
    await expectCanonicalUntouched();
  });

  it("one surviving entry still drafts (an open question alone is a draft)", async () => {
    const source = await seedSource("pasted_text", "", { jobId }, "Remote frequency undecided.");
    await processOrgImportSource(
      t.db,
      { organizationId, sourceId: source.id },
      deps({
        extractJobFragment: async () => ({ openQuestions: ["How often can I work remotely?"] }),
      }),
    );
    const row = await rowNow(source.id, { jobId });
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment).toEqual({ openQuestions: ["How often can I work remotely?"] });
  });
});
