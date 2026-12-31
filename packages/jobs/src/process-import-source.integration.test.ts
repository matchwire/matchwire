import { readFile } from "node:fs/promises";
import {
  type AnyDb,
  createImportSources,
  listImportSources,
  llmBudgetDay,
  llmSpendLedger,
  organizations,
  persons,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { StorageError } from "@matchwire/storage";
import {
  BASICS_SUMMARY_MAX_LENGTH,
  importFragmentSchema,
  PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
  RESUME_ENTRY_TEXT_MAX_LENGTH,
  STRING_MEDIUM_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { APICallError } from "ai";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ImportFetchFn,
  IMPORT_FETCH_MAX_REDIRECTS,
  IMPORT_FETCH_USER_AGENT,
  processImportSource,
  type ProcessImportSourceDeps,
} from "./process-import-source";
import { recordDialsOutside, resolveEveryNameTo } from "./testing/outbound-network";

/**
 * A real database with fake fetch, storage, and LLM seams verifies
 * kind-dispatched draft growth, the guarded URL
 * fetch (SSRF re-guard per redirect hop, size cap, content-type gate; with no
 * fetch seam, the default fetch checks what the name resolves to),
 * transient throw-to-retry vs final-attempt conversion to `failed`, row
 * independence, and idempotent no-ops on settled rows.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  await t.db.insert(organizations).values({ name: "organization" });
  personId = first(
    await t.db
      .insert(persons)
      .values({ name: "Test Person", resume: resume as CandidateProfile })
      .returning(),
  ).id;
});

const fragment = importFragmentSchema.parse({
  work: [{ name: "Acme", position: "Engineer", startDate: "2020-04" }],
});

async function seedSource(
  kind: "url" | "file_json_resume" | "file_document" | "lapras" | "pasted_text",
  ref: string,
  content?: string,
) {
  const [row] = await createImportSources(t.db, {
    personId,
    sources: [{ kind, ref, label: ref === "" ? "paste" : ref, content }],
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

function deps(overrides: Partial<ProcessImportSourceDeps> = {}): ProcessImportSourceDeps {
  return {
    attempt: 1,
    maxAttempts: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS,
    // Keep the summary-draft arm deterministic (the default arm dials the live LLM).
    draftSummary: async () => null,
    ...overrides,
  };
}

async function rowNow(id: string) {
  const rows = await listImportSources(t.db, personId);
  const row = rows.find((candidate) => candidate.id === id);
  if (row === undefined) throw new Error("row vanished");
  return row;
}

describe("url sources", () => {
  it("fetches, strips, structures and stores the draft", async () => {
    const source = await seedSource("url", "https://example.com/me");
    const { impl, calls } = fakeFetch({
      "https://example.com/me": {
        status: 200,
        body: "<html><script>x()</script><body><h1>Career</h1><p>Acme engineer</p></body></html>",
      },
    });
    const seen: string[] = [];
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        fetchImpl: impl,
        extractFragment: async (text) => {
          seen.push(text);
          return fragment;
        },
      }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.work?.[0]?.name).toBe("Acme");
    expect(row.draft?.resolved).toEqual({});
    expect(seen[0]).toBe("Career Acme engineer");
    expect(calls[0]?.headers["user-agent"]).toBe(IMPORT_FETCH_USER_AGENT);
  });

  it("writes stage=extracting right before the LLM call, then drafts with stage cleared", async () => {
    const source = await seedSource("url", "https://example.com/me");
    const { impl } = fakeFetch({
      "https://example.com/me": { status: 200, body: "<html><body>Acme engineer</body></html>" },
    });
    const stages: Array<string | null> = [];
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        fetchImpl: impl,
        extractFragment: async () => {
          // Captured DURING the LLM call: the boundary write already landed.
          stages.push((await rowNow(source.id)).stage);
          return fragment;
        },
      }),
    );
    expect(stages).toEqual(["extracting"]);
    const row = await rowNow(source.id);
    expect(row.status).toBe("drafted");
    expect(row.stage).toBeNull();
  });

  it("follows redirects with a re-guard per hop and refuses private targets", async () => {
    const source = await seedSource("url", "https://example.com/hop");
    const { impl } = fakeFetch({
      "https://example.com/hop": {
        status: 302,
        headers: { location: "http://169.254.169.254/latest" },
      },
    });
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({ fetchImpl: impl, extractFragment: async () => fragment }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("unfetchable_url");
  });

  it("with no fetch seam, the default fetch checks the resolved addresses before it connects", async () => {
    const source = await seedSource("url", "https://example.com/me");
    resolveEveryNameTo("10.0.0.5");
    const dialled = recordDialsOutside(t.url);
    try {
      await processImportSource(
        t.db,
        { sourceId: source.id },
        deps({ extractFragment: async () => fragment }),
      );
    } finally {
      vi.restoreAllMocks();
    }
    expect(dialled).toEqual([]);
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("unfetchable_url");
  });

  it("caps redirect hops", async () => {
    const source = await seedSource("url", "https://example.com/0");
    const script: Record<string, FakeResponse> = {};
    for (let i = 0; i <= IMPORT_FETCH_MAX_REDIRECTS + 1; i += 1) {
      script[`https://example.com/${i}`] = {
        status: 301,
        headers: { location: `https://example.com/${i + 1}` },
      };
    }
    const { impl } = fakeFetch(script);
    await processImportSource(t.db, { sourceId: source.id }, deps({ fetchImpl: impl }));
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("fetch_failed");
  });

  it("refuses non-text content types and oversized bodies permanently", async () => {
    const pdf = await seedSource("url", "https://example.com/cv.pdf");
    const { impl } = fakeFetch({
      "https://example.com/cv.pdf": {
        status: 200,
        headers: { "content-type": "application/pdf" },
      },
    });
    await processImportSource(t.db, { sourceId: pdf.id }, deps({ fetchImpl: impl }));
    expect((await rowNow(pdf.id)).error).toBe("unsupported_content_type");

    const big = await seedSource("url", "https://example.com/big");
    const { impl: bigImpl } = fakeFetch({
      "https://example.com/big": {
        status: 200,
        headers: { "content-length": String(10 * 1024 * 1024) },
      },
    });
    await processImportSource(t.db, { sourceId: big.id }, deps({ fetchImpl: bigImpl }));
    expect((await rowNow(big.id)).error).toBe("content_too_large");
  });

  it("converts a 403 refusal to permanent fetch_refused on the first attempt", async () => {
    const source = await seedSource("url", "https://example.com/bot-walled");
    const { impl } = fakeFetch({ "https://example.com/bot-walled": { status: 403 } });
    await processImportSource(t.db, { sourceId: source.id }, deps({ fetchImpl: impl, attempt: 1 }));
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("fetch_refused");
    expect(row.draft).toEqual({
      fragment: { basics: { url: "https://example.com/bot-walled" } },
      resolved: {},
    });
  });

  it("throws on transient failures below the budget, converts on the last attempt", async () => {
    const source = await seedSource("url", "https://example.com/flaky");
    const { impl } = fakeFetch({ "https://example.com/flaky": { status: 503 } });

    await expect(
      processImportSource(t.db, { sourceId: source.id }, deps({ fetchImpl: impl, attempt: 1 })),
    ).rejects.toThrow();
    // Still in flight: Graphile owns the retry.
    expect((await rowNow(source.id)).status).toBe("processing");

    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({ fetchImpl: impl, attempt: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("fetch_failed");
  });

  it("fails a non-retryable provider error on the first attempt (no retry budget spent)", async () => {
    const source = await seedSource("url", "https://example.com/me");
    const { impl } = fakeFetch({
      "https://example.com/me": { status: 200, body: "<p>profile text</p>" },
    });
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        fetchImpl: impl,
        attempt: 1,
        extractFragment: async () => {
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
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("extraction_unavailable");
  });

  it("fails a zero-entry extraction while retaining the registration URL review", async () => {
    const source = await seedSource("url", "https://example.com/empty-career");
    const { impl } = fakeFetch({
      "https://example.com/empty-career": { status: 200, body: "<p>not a career page</p>" },
    });
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        fetchImpl: impl,
        // The model legitimately found nothing: an empty fragment (a name
        // would be reviewable content).
        extractFragment: async () => importFragmentSchema.parse({}),
      }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("no_extractable_content");
    expect(row.draft).toEqual({
      fragment: { basics: { url: "https://example.com/empty-career" } },
      resolved: {},
    });
  });

  it("a label-only fragment (no summary, no entries) is reviewable content, not a failure", async () => {
    const source = await seedSource("url", "https://example.com/headline-only");
    const { impl } = fakeFetch({
      "https://example.com/headline-only": { status: 200, body: "<p>a short bio page</p>" },
    });
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        fetchImpl: impl,
        extractFragment: async () =>
          importFragmentSchema.parse({ basics: { label: "Lead payments engineer" } }),
      }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.basics?.label).toBe("Lead payments engineer");
  });

  it("one row's failure leaves the sibling's draft alive (row independence)", async () => {
    const bad = await seedSource("url", "https://example.com/bad");
    const good = await seedSource("url", "https://example.com/good");
    const { impl } = fakeFetch({
      "https://example.com/bad": { status: 404 },
      "https://example.com/good": { status: 200, body: "<p>fine</p>" },
    });
    await processImportSource(t.db, { sourceId: bad.id }, deps({ fetchImpl: impl }));
    await processImportSource(
      t.db,
      { sourceId: good.id },
      deps({ fetchImpl: impl, extractFragment: async () => fragment }),
    );
    expect((await rowNow(bad.id)).status).toBe("failed");
    const goodRow = await rowNow(good.id);
    expect(goodRow.status).toBe("drafted");
    expect(goodRow.draft?.fragment.work).toHaveLength(1);
  });
});

describe("file_json_resume sources", () => {
  it("reads the stored file and projects the fragment without any LLM call", async () => {
    const source = await seedSource("file_json_resume", "imports/t/p/resume-1234.json");
    const document = JSON.stringify({
      basics: { name: "Hana Import" },
      work: [{ name: "Beta", position: "PM", startDate: "2021-01-01" }],
    });
    const stages: Array<string | null> = [];
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        readFileText: async () => {
          // No LLM step on this kind: the row honestly stays `reading`
          // throughout — `extracting` is never written.
          stages.push((await rowNow(source.id)).stage);
          return document;
        },
        extractFragment: async () => {
          throw new Error("LLM must not run for JSON Resume files");
        },
      }),
    );
    expect(stages).toEqual(["reading"]);
    const row = await rowNow(source.id);
    expect(row.status).toBe("drafted");
    expect(row.stage).toBeNull();
    expect(row.draft?.fragment.work?.[0]?.name).toBe("Beta");
    expect(row.draft?.fragment.basics?.name).toBe("Hana Import");
  });

  it("fails a valid-but-empty JSON Resume (zero entries) as no_extractable_content", async () => {
    const source = await seedSource("file_json_resume", "imports/t/p/empty-resume.json");
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        // Truly empty: a name alone counts as reviewable content.
        readFileText: async () => JSON.stringify({ basics: {} }),
        extractFragment: async () => {
          throw new Error("LLM must not run for JSON Resume files");
        },
      }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("no_extractable_content");
  });

  it("marks unparseable files invalid_json_resume permanently (no retry)", async () => {
    const source = await seedSource("file_json_resume", "imports/t/p/garbage.json");
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({ readFileText: async () => "not json", attempt: 1 }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("invalid_json_resume");
  });

  it.each([
    {
      thrown: "the storage package's error",
      error: new StorageError("get", "store_404, NoSuchKey"),
      message: "import source: stored file unavailable (store_404, NoSuchKey)",
    },
    {
      thrown: "any other error, a key in its sentence",
      error: new Error("no such key imports/t/p/resume.json"),
      message: "import source: stored file unavailable",
    },
  ])("names a JSON Resume read-back failure by the storage word alone ($thrown)", async (row) => {
    const source = await seedSource("file_json_resume", "imports/t/p/resume.json");
    const failure = await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        readFileText: async () => {
          throw row.error;
        },
        attempt: 1,
      }),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      code: "storage_unavailable",
      transient: true,
      message: row.message,
    });
  });
});

describe("pasted_text sources", () => {
  it("feeds the in-row content to the structuring seam with neither fetch nor storage", async () => {
    const source = await seedSource("pasted_text", "", "Pasted work history.");
    const seen: string[] = [];
    const stages: Array<string | null> = [];
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        fetchImpl: async () => {
          throw new Error("pasted_text must not fetch");
        },
        readFileText: async () => {
          throw new Error("pasted_text must not read storage");
        },
        readFileBytes: async () => {
          throw new Error("pasted_text must not read storage");
        },
        extractFragment: async (text) => {
          seen.push(text);
          // Captured DURING the LLM call: the stage boundary write already landed.
          stages.push((await rowNow(source.id)).stage);
          return fragment;
        },
      }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.work).toHaveLength(1);
    expect(seen).toEqual(["Pasted work history."]);
    expect(stages).toEqual(["extracting"]);
  });

  it("converts a content-less row to no_extractable_content without retrying", async () => {
    const source = await seedSource("pasted_text", "", "Discarded text");
    // Registration guarantees content; simulate a corrupted row directly.
    await t.db.execute(
      sql`UPDATE profile_import_sources SET content = NULL WHERE id = ${source.id}`,
    );
    await processImportSource(t.db, { sourceId: source.id }, deps());
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("no_extractable_content");
  });
});

describe("idempotence and unsupported kinds", () => {
  it("no-ops on missing and settled rows", async () => {
    await expect(
      processImportSource(t.db, { sourceId: crypto.randomUUID() }, deps()),
    ).resolves.toBeUndefined();

    const source = await seedSource("url", "https://example.com/done");
    const { impl } = fakeFetch({
      "https://example.com/done": { status: 200, body: "<p>ok</p>" },
    });
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({ fetchImpl: impl, extractFragment: async () => fragment }),
    );
    // A stale retry against the drafted row changes nothing and fetches nothing.
    const { impl: mustNotRun } = fakeFetch({});
    await processImportSource(t.db, { sourceId: source.id }, deps({ fetchImpl: mustNotRun }));
    expect((await rowNow(source.id)).status).toBe("drafted");
  });

  it("fails an unqueued kind (lapras) closed as unsupported_kind", async () => {
    // No product code registers a lapras row, but a retry can queue an old
    // failed one: it must fail closed, not silently no-op.
    const source = await seedSource("lapras", "lapras");
    await processImportSource(t.db, { sourceId: source.id }, deps());
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("unsupported_kind");
  });
});

describe("summary draft growth", () => {
  const page = { status: 200, body: "<p>career page</p>" } as const;

  async function processWith(
    extracted: Record<string, unknown>,
    draftSummary: ProcessImportSourceDeps["draftSummary"],
  ) {
    const source = await seedSource("url", "https://example.com/cv");
    const { impl } = fakeFetch({ "https://example.com/cv": page });
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        fetchImpl: impl,
        extractFragment: async () => importFragmentSchema.parse(extracted),
        draftSummary,
      }),
    );
    return await rowNow(source.id);
  }

  it("calls the seam with raw summary + work/skills projection and stores its draft", async () => {
    const seen: unknown[] = [];
    const row = await processWith(
      {
        basics: { summary: "Seven years working on payments." },
        work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
        skills: [{ name: "Go", provenance: "provided" }],
      },
      async (input) => {
        seen.push(input);
        return "Formatted introduction.";
      },
    );
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.basics?.summary).toBe("Formatted introduction.");
    // Entry drafts ride along untouched.
    expect(row.draft?.fragment.work?.[0]?.name).toBe("Acme");
    expect(seen).toEqual([
      {
        rawSummary: "Seven years working on payments.",
        profileFacts: "Work: Engineer at Acme\nSkills: Go",
      },
    ]);
  });

  it("seam null + raw summary within the cap → the raw text stays as the draft (R2)", async () => {
    const row = await processWith(
      { basics: { summary: "Unedited extracted introduction." } },
      async () => null,
    );
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.basics?.summary).toBe("Unedited extracted introduction.");
  });

  it("seam null + no raw summary → drafted without a summary; the import never fails", async () => {
    const row = await processWith(
      { work: [{ name: "Acme", position: "Engineer", provenance: "provided" }] },
      async () => null,
    );
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.basics?.summary).toBeUndefined();
    expect(row.draft?.fragment.work).toHaveLength(1);
  });

  it("a throwing seam degrades like null — raw kept, import drafted (R2 fail-soft)", async () => {
    const row = await processWith({ basics: { summary: "Raw introduction." } }, async () => {
      throw new Error("llm down");
    });
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.basics?.summary).toBe("Raw introduction.");
  });

  it("seam null + over-cap raw → the summary drops, never truncated; the import completes (ADR-0153)", async () => {
    const row = await processWith(
      {
        basics: { name: "Hana Import", summary: "a".repeat(BASICS_SUMMARY_MAX_LENGTH + 1) },
        work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
      },
      async () => null,
    );
    expect(row.status).toBe("drafted");
    // No silent truncation: the over-ceiling raw disappears wholesale.
    expect(row.draft?.fragment.basics?.summary).toBeUndefined();
    // Sibling basics fields and entry drafts ride along untouched.
    expect(row.draft?.fragment.basics?.name).toBe("Hana Import");
    expect(row.draft?.fragment.work).toHaveLength(1);
  });

  it("link-only extraction reaches drafted using the registered canonical URL", async () => {
    let called = 0;
    const row = await processWith({ basics: { url: "https://hanako.example.com/" } }, async () => {
      called += 1;
      return "Must not be called";
    });
    expect(called).toBe(0);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.basics?.url).toBe("https://example.com/cv");
    expect(row.draft?.fragment.basics?.summary).toBeUndefined();
  });

  it("name-only extraction reaches drafted without generation", async () => {
    // The seam has nothing to draft from (no raw summary, no work, no
    // skills), but the name itself is reviewable content for the rail.
    let called = 0;
    const row = await processWith({ basics: { name: "Hana Import" } }, async () => {
      called += 1;
      return "Must not be called";
    });
    expect(called).toBe(0);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.basics?.name).toBe("Hana Import");
    expect(row.draft?.fragment.basics?.summary).toBeUndefined();
  });

  it("a fragment with nothing to draft from never dials the seam", async () => {
    let called = 0;
    const row = await processWith(
      { education: [{ institution: "University of Tokyo", provenance: "provided" }] },
      async () => {
        called += 1;
        return "Must not be called";
      },
    );
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.basics?.summary).toBeUndefined();
    expect(called).toBe(0);
  });
});

describe("file_document sources", () => {
  const fixture = (name: string) =>
    readFile(new URL(`./testing/fixtures/${name}`, import.meta.url)).then(
      (buf) => new Uint8Array(buf),
    );

  it("reads the PDF bytes, extracts text, structures and stores the draft", async () => {
    const source = await seedSource("file_document", "imports/t/p/cv-1234.pdf");
    const bytes = await fixture("resume.pdf");
    const seen: string[] = [];
    const stages: Array<string | null> = [];
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        readFileBytes: async () => bytes,
        extractFragment: async (text) => {
          seen.push(text);
          stages.push((await rowNow(source.id)).stage);
          return fragment;
        },
      }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("drafted");
    expect(row.stage).toBeNull();
    expect(stages).toEqual(["extracting"]);
    expect(row.draft?.fragment.work?.[0]?.name).toBe("Acme");
    // The real unpdf extraction ran: the fixture's text layer reached the seam.
    expect(seen[0]).toContain("Acme Corp");
    expect(seen[0]).toContain("Senior Software Engineer");
  });

  it("fails an image-only (no text layer) PDF as no_extractable_content, sibling draft survives", async () => {
    const scan = await seedSource("file_document", "imports/t/p/scan.pdf");
    const good = await seedSource("file_document", "imports/t/p/good.pdf");
    const scanBytes = await fixture("image-only.pdf");
    const goodBytes = await fixture("resume.pdf");

    await processImportSource(
      t.db,
      { sourceId: scan.id },
      deps({
        readFileBytes: async () => scanBytes,
        extractFragment: async () => {
          throw new Error("must not structure an empty PDF");
        },
      }),
    );
    await processImportSource(
      t.db,
      { sourceId: good.id },
      deps({ readFileBytes: async () => goodBytes, extractFragment: async () => fragment }),
    );

    const scanRow = await rowNow(scan.id);
    expect(scanRow.status).toBe("failed");
    expect(scanRow.error).toBe("no_extractable_content");
    // Row independence: the sibling PDF's draft is untouched by the failure.
    const goodRow = await rowNow(good.id);
    expect(goodRow.status).toBe("drafted");
    expect(goodRow.draft?.fragment.work).toHaveLength(1);
  });

  it("treats a PDF read-back failure as transient, converting on the last attempt", async () => {
    const source = await seedSource("file_document", "imports/t/p/cv.pdf");
    const readFileBytes = async () => {
      throw new Error("S3 down");
    };
    // Below the budget: throw so Graphile retries; the row stays in flight.
    await expect(
      processImportSource(t.db, { sourceId: source.id }, deps({ readFileBytes, attempt: 1 })),
    ).rejects.toThrow();
    expect((await rowNow(source.id)).status).toBe("processing");

    // Last attempt: the transient failure converts to `failed`.
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({ readFileBytes, attempt: PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("storage_unavailable");
  });
});

describe("over-ceiling extraction: one re-extraction, then field-granular drops (ADR-0153)", () => {
  const page = { status: 200, body: "<p>career page</p>" } as const;

  async function processWithSequence(fragments: Array<Record<string, unknown>>) {
    const source = await seedSource("url", "https://example.com/cv");
    const { impl } = fakeFetch({ "https://example.com/cv": page });
    const seenOptions: Array<{ lengthRetry?: boolean } | undefined> = [];
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        fetchImpl: impl,
        extractFragment: async (_text, _source, options) => {
          seenOptions.push(options);
          const next = fragments[Math.min(seenOptions.length - 1, fragments.length - 1)];
          if (next === undefined) throw new Error("fake extraction exhausted");
          return importFragmentSchema.parse(next);
        },
        draftSummary: async () => null,
      }),
    );
    return { row: await rowNow(source.id), seenOptions };
  }

  const overName = "a".repeat(STRING_SHORT_MAX_LENGTH + 1);
  const overSummary = "a".repeat(RESUME_ENTRY_TEXT_MAX_LENGTH + 1);
  const cleanFragment = {
    work: [{ name: "Acme", position: "Engineer", summary: "ok", provenance: "provided" }],
  };

  it("a within-ceiling extraction never re-extracts (exactly one seam call, no options)", async () => {
    const { row, seenOptions } = await processWithSequence([cleanFragment]);
    expect(row.status).toBe("drafted");
    expect(seenOptions).toEqual([undefined]);
  });

  it("an over-ceiling field re-extracts ONCE with lengthRetry and a clean second answer stores whole", async () => {
    const { row, seenOptions } = await processWithSequence([
      {
        work: [
          { name: "Acme", position: "Engineer", summary: overSummary, provenance: "provided" },
        ],
      },
      cleanFragment,
    ]);
    expect(row.status).toBe("drafted");
    expect(seenOptions).toEqual([undefined, { lengthRetry: true }]);
    expect(row.draft?.fragment.work?.[0]?.summary).toBe("ok");
  });

  it("a field still over after the retry drops ALONE — the import completes, never truncates", async () => {
    const stillOver = {
      work: [
        {
          name: "Acme",
          position: "Engineer",
          summary: overSummary,
          highlights: ["short", "x".repeat(STRING_MEDIUM_MAX_LENGTH + 1)],
          provenance: "provided",
        },
      ],
    };
    const { row, seenOptions } = await processWithSequence([stillOver, stillOver]);
    expect(row.status).toBe("drafted");
    expect(seenOptions).toHaveLength(2);
    const entry = row.draft?.fragment.work?.[0];
    // The over-ceiling summary and the over-ceiling highlight item drop; the
    // entry and its fitting sibling values survive untouched.
    expect(entry?.summary).toBeUndefined();
    expect(entry?.highlights).toEqual(["short"]);
    expect(entry?.name).toBe("Acme");
  });

  it("an over-ceiling entry IDENTITY field (employer name) drops the whole entry", async () => {
    const stillOver = {
      work: [
        { name: overName, position: "Engineer", provenance: "provided" },
        { name: "Beta", position: "Manager", provenance: "provided" },
      ],
    };
    const { row } = await processWithSequence([stillOver, stillOver]);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.work).toHaveLength(1);
    expect(row.draft?.fragment.work?.[0]?.name).toBe("Beta");
  });

  it("an over-ceiling skill name (entry identity) drops the whole entry on the existing path", async () => {
    const stillOver = {
      skills: [
        { name: overName, provenance: "provided" },
        { name: "Go", provenance: "provided" },
      ],
    };
    const { row } = await processWithSequence([stillOver, stillOver]);
    expect(row.status).toBe("drafted");
    expect(row.draft?.fragment.skills).toHaveLength(1);
    expect(row.draft?.fragment.skills?.[0]?.name).toBe("Go");
  });

  it("a JSON Resume file with over-ceiling fields drops them without any LLM call", async () => {
    const source = await seedSource("file_json_resume", "imports/over.json");
    const resumeJson = JSON.stringify({
      basics: { name: "Hana Import", label: overName },
      work: [{ name: "Acme", position: "Engineer", summary: "ok" }],
    });
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        readFileText: async () => resumeJson,
        draftSummary: async () => null,
      }),
    );
    const row = await rowNow(source.id);
    expect(row.status).toBe("drafted");
    // The over-ceiling optional label drops alone; identity fields survive.
    expect(row.draft?.fragment.basics?.label).toBeUndefined();
    expect(row.draft?.fragment.basics?.name).toBe("Hana Import");
    expect(row.draft?.fragment.work?.[0]?.summary).toBe("ok");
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
  const overSummary = "a".repeat(RESUME_ENTRY_TEXT_MAX_LENGTH + 1);
  const overCeiling = importFragmentSchema.parse({
    work: [{ name: "Acme", position: "Engineer", summary: overSummary, provenance: "provided" }],
  });

  it("a pasted-text import spends the structuring call and the summary draft call — 2, on this lane only", async () => {
    const source = await seedSource("pasted_text", "", "Pasted work history.");
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        now: () => at,
        extractFragment: async () => fragment,
        draftSummary: async () => "Formatted introduction.",
      }),
    );
    expect((await rowNow(source.id)).status).toBe("drafted");
    expect(await ledger()).toEqual(spent(2));
  });

  it("the one length re-run is its own attempt — 2 structuring calls + 1 draft = 3", async () => {
    const source = await seedSource("pasted_text", "", "Long body");
    let callCount = 0;
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        now: () => at,
        extractFragment: async () => {
          callCount += 1;
          return callCount === 1 ? overCeiling : fragment;
        },
        draftSummary: async () => "Formatted introduction.",
      }),
    );
    expect(callCount).toBe(2);
    expect((await rowNow(source.id)).status).toBe("drafted");
    expect(await ledger()).toEqual(spent(3));
  });

  it("a throwing structuring call still spends 1, and the retry contract is untouched", async () => {
    const source = await seedSource("pasted_text", "", "Body");
    const failing = (attempt: number) =>
      processImportSource(
        t.db,
        { sourceId: source.id },
        deps({
          now: () => at,
          attempt,
          extractFragment: async () => {
            throw new Error("llm down");
          },
        }),
      );
    await expect(failing(1)).rejects.toThrow("llm down");
    expect((await rowNow(source.id)).status).toBe("processing");
    expect(await ledger()).toEqual(spent(1));

    await failing(PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS);
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("extraction_failed");
    expect(await ledger()).toEqual(spent(2));
  });

  it("no call, no row: a JSON Resume file never spends a structuring attempt, and nothing to draft from spends nothing at all", async () => {
    const bare = await seedSource("file_json_resume", "imports/t/p/bare-1234.json");
    await processImportSource(
      t.db,
      { sourceId: bare.id },
      deps({
        now: () => at,
        readFileText: async () => JSON.stringify({ basics: { name: "Hana Import" } }),
        draftSummary: async () => {
          throw new Error("nothing to draft from: the seam must not run");
        },
      }),
    );
    expect((await rowNow(bare.id)).status).toBe("drafted");
    expect(await ledger()).toEqual([]);

    // A JSON Resume WITH work history has draft material: the draft call is
    // the import's only model call, so it is the only attempt.
    const withWork = await seedSource("file_json_resume", "imports/t/p/work-1234.json");
    await processImportSource(
      t.db,
      { sourceId: withWork.id },
      deps({
        now: () => at,
        readFileText: async () =>
          JSON.stringify({
            basics: { name: "Hana Import" },
            work: [{ name: "Beta", position: "PM", startDate: "2021-01-01" }],
          }),
      }),
    );
    expect((await rowNow(withWork.id)).status).toBe("drafted");
    expect(await ledger()).toEqual(spent(1));
  });

  it("the clock is read per call: an import straddling 07:00 JST lands each call on its own day", async () => {
    const source = await seedSource("pasted_text", "", "Body");
    const instants = [new Date("2026-03-10T21:59:59.000Z"), new Date("2026-03-10T22:00:00.000Z")];
    await processImportSource(
      t.db,
      { sourceId: source.id },
      deps({
        now: () => instants.shift() ?? new Date(Number.NaN),
        extractFragment: async () => fragment,
      }),
    );
    expect((await ledger()).sort((a, b) => a.day.localeCompare(b.day))).toEqual([
      { day: "2026-03-10", lane: "import_structuring", count: 1 },
      { day: "2026-03-11", lane: "import_structuring", count: 1 },
    ]);
  });
});

describe("a failing ledger write in the structuring stage takes today's failure road", () => {
  /** The real database, except that the ledger's own insert throws. */
  const ledgerDown = (): AnyDb =>
    new Proxy(t.db, {
      get(target, prop) {
        if (prop === "insert") {
          return (table: unknown) => {
            if (table === llmSpendLedger) throw new Error("ledger write failed");
            return target.insert(table as never);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as AnyDb;

  it("retries as a transient failure, then converts to extraction_failed on the last attempt — the seam's success never hides it", async () => {
    const source = await seedSource("pasted_text", "", "Body");
    let draftCallCount = 0;
    const run = (attempt: number) =>
      processImportSource(
        ledgerDown(),
        { sourceId: source.id },
        deps({
          attempt,
          extractFragment: async () => fragment,
          draftSummary: async () => {
            draftCallCount += 1;
            return null;
          },
        }),
      );
    await expect(run(1)).rejects.toThrow("ledger write failed");
    expect((await rowNow(source.id)).status).toBe("processing");

    await run(PROCESS_IMPORT_SOURCE_MAX_ATTEMPTS);
    const row = await rowNow(source.id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("extraction_failed");
    // The failure left from the STRUCTURING stage: the draft stage was never reached.
    expect(draftCallCount).toBe(0);
  });
});
