import { randomUUID } from "node:crypto";
import {
  closeDb,
  consentRecords,
  contactShareRecords,
  fileMaterialRequest,
  jobs,
  materialConsentRecords,
  materialRequests,
  organizations,
  orgMemberships,
  persons,
  profileImportSources,
  withdrawConsent,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import type { CandidateProfile } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { loadMaterialAnswerMaterial } from "../decisions.server";
import { loadMaterialRoomView } from "../material-room.server";
import { registerImports } from "../import-tray.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { appendImportFiles } from "../lib/import-documents";
import { action } from "./decisions";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * The object store, stood in for only while a test turns it on (this lane
 * runs without one, and a document registers only where one is configured).
 */
const store = vi.hoisted(() => ({ on: false, failing: false, keys: [] as string[] }));
/** The registration's rate gate, closed only while a test says so (this lane runs without Redis). */
const rateGate = vi.hoisted(() => ({ closed: false }));

vi.mock("@matchwire/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/cache")>();
  return {
    ...actual,
    isCacheEnabled: () => rateGate.closed || actual.isCacheEnabled(),
    createRateLimiter: (...args: Parameters<typeof actual.createRateLimiter>) =>
      args[0].prefix === "mw:rl:import"
        ? {
            limit: async (key: string) =>
              rateGate.closed
                ? { success: false }
                : await actual.createRateLimiter(...args).limit(key),
          }
        : actual.createRateLimiter(...args),
  };
});

vi.mock("@matchwire/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/storage")>();
  return {
    ...actual,
    isStorageConfigured: () => store.on || actual.isStorageConfigured(),
    uploadFile: async (...args: Parameters<typeof actual.uploadFile>) => {
      if (!store.on) return await actual.uploadFile(...args);
      if (store.failing) throw new Error("the store is down");
      store.keys.push(args[0]);
      return { key: args[0] };
    },
  };
});

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Hiring Ltd." }).returning(),
  ).id;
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

async function seedOpenRequest(personId: string): Promise<string> {
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
          // biome-ignore lint/suspicious/noExplicitAny: partial posting fixture
        } as any,
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  await openCandidacyForTest(t.db, { personId, jobId });
  const staff = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hana Staff",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hana Staff" },
        } as CandidateProfile,
      })
      .returning(),
  );
  // The asker sits on the organization's roster — the seam refuses anyone
  // else (ADR-0185).
  await t.db.insert(orgMemberships).values({ organizationId, personId: staff.id, role: "member" });
  const filed = await fileMaterialRequest(
    t.db,
    { organizationId },
    { jobId, personId, kind: "resume" },
    staff.id,
  );
  return filed.request.id;
}

/** Run the decisions action exactly as the router would (real i18n middleware). */
async function runDecideForm(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request("http://localhost/decisions", {
    method: "POST",
    body: form,
    headers: { cookie },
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

function materialDecideForm(
  requestId: string,
  decision: "approved" | "rejected",
  extras: Record<string, string | File> = {},
): FormData {
  const form = new FormData();
  form.set("_action", "decide");
  form.set("kind", "material");
  form.set("requestId", requestId);
  form.set("decision", decision);
  // A file rides the way the card sends it: its name in the `fileNames` field.
  const files: File[] = [];
  for (const [key, value] of Object.entries(extras)) {
    if (typeof value === "string") form.set(key, value);
    else files.push(value);
  }
  if (files.length > 0) appendImportFiles(form, files);
  return form;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data ?? result;

async function requestRow(requestId: string) {
  return first(
    await t.db.select().from(materialRequests).where(eq(materialRequests.id, requestId)),
  );
}

describe("multipart approve — upload and share in one operation (AC12)", () => {
  const resumeFile = () =>
    new File([JSON.stringify({ basics: { name: "Taro Candidate" } })], "resume.json", {
      type: "application/json",
    });

  it("registers the file on the shelf, lands company_granted, and stamps the row fulfilled/grant", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    store.on = true;
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { file: resumeFile() }),
    ).finally(() => {
      store.on = false;
    });
    expect(dataOf(result)).toMatchObject({ ok: true });

    const shelf = await t.db
      .select()
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, session.personId));
    expect(shelf).toHaveLength(1);
    expect(shelf[0]?.kind).toBe("file_json_resume");
    expect(shelf[0]?.ref.startsWith("imports/")).toBe(true);

    const consents = await t.db.select().from(materialConsentRecords);
    expect(consents).toHaveLength(1);
    expect(consents[0]).toMatchObject({
      kind: "company_granted",
      materialId: shelf[0]?.id,
      granteeOrganizationId: organizationId,
    });

    expect(await requestRow(requestId)).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: shelf[0]?.id,
    });
  });

  /** A refused file wrote nothing: no shelf row, no grant, and the request can still be answered. */
  async function expectRefusedWhole(personId: string, requestId: string): Promise<void> {
    expect(
      await t.db
        .select()
        .from(profileImportSources)
        .where(eq(profileImportSources.personId, personId)),
    ).toHaveLength(0);
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
    expect(await requestRow(requestId)).toMatchObject({ status: "open", resolvedMaterialId: null });
  }

  it.each([
    ["a JSON Resume", () => resumeFile()],
    ["a PDF", () => new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" })],
    ["a text file", () => new File(["Work history"], "resume.txt", { type: "text/plain" })],
  ])(
    "with no object store %s sent as an answer is refused as upload_failed before it is read: no shelf row, no import, the request stays open",
    async (_label, file) => {
      const session = await candidateSession();
      const requestId = await seedOpenRequest(session.personId);
      const before = await t.db.select().from(persons).where(eq(persons.id, session.personId));
      const queued = async () =>
        (await t.db.execute(sql`SELECT id FROM graphile_worker._private_jobs`)).rows.length;
      const queuedBefore = await queued();
      const result = await runDecideForm(
        session.cookie,
        materialDecideForm(requestId, "approved", { file: file() }),
      );
      expect(statusOf(result)).toBe(400);
      expect(dataOf(result)).toEqual({
        refused: "material_upload_failed",
        uploadRefusal: "upload_failed",
      });
      await expectRefusedWhole(session.personId, requestId);
      // No import ran for the person: nothing was queued and their document is as it was.
      expect(await queued()).toBe(queuedBefore);
      expect(await t.db.select().from(persons).where(eq(persons.id, session.personId))).toEqual(
        before,
      );
      const answerable = await loadMaterialAnswerMaterial(
        new Request("http://localhost/decisions", { headers: { cookie: session.cookie } }),
      );
      expect(answerable.shelf).toEqual([]);
    },
  );

  it("with no object store a document over its ceiling is still refused for its size, before the storage refusal", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const file = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.pdf", {
      type: "application/pdf",
    });
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { file }),
    );
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({
      refused: "material_upload_failed",
      uploadRefusal: "content_too_large",
    });
    await expectRefusedWhole(session.personId, requestId);
  });

  it("with no object store the shelf's own import still reads a JSON Resume into a drafted row — only the answer's road is closed", async () => {
    const session = await candidateSession();
    const text = JSON.stringify({ basics: { name: "Taro Candidate" } });
    const imported = await registerImports(session.personId, {
      urls: [],
      files: [
        {
          name: "resume.json",
          size: text.length,
          read: async () => new TextEncoder().encode(text),
        },
      ],
    });
    expect(imported).toMatchObject({ ok: true, registered: 1, failures: [] });
    const shelf = await t.db
      .select()
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, session.personId));
    expect(shelf.map((row) => [row.kind, row.status, row.ref.startsWith("inline:")])).toEqual([
      ["file_json_resume", "drafted", true],
    ]);
  });

  it("the card's and the room's reads carry whether a file can answer, and agree: no without an object store, yes with one", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const { jobId } = await requestRow(requestId);
    if (jobId === null) throw new Error("the seeded request names no job");
    const read = async () => {
      const headers = { cookie: session.cookie };
      const card = await loadMaterialAnswerMaterial(
        new Request("http://localhost/decisions", { headers }),
      );
      const room = await loadMaterialRoomView(new Request("http://localhost/x", { headers }), {
        jobId,
      });
      return [card.canAnswerWithFile, room?.canAnswerWithFile];
    };
    expect(await read()).toEqual([false, false]);
    store.on = true;
    try {
      expect(await read()).toEqual([true, true]);
    } finally {
      store.on = false;
    }
  });

  it.each([
    ["no extension", "rirekisho-noext"],
    ["an unsupported extension", "resume.exe"],
  ])(
    "a file with %s is refused for its format and leaves no shelf row — the request stays OPEN",
    async (_label, name) => {
      const session = await candidateSession();
      const requestId = await seedOpenRequest(session.personId);
      const file = new File(["MZ"], name, { type: "application/octet-stream" });
      const result = await runDecideForm(
        session.cookie,
        materialDecideForm(requestId, "approved", { file }),
      );
      expect(statusOf(result)).toBe(400);
      expect(dataOf(result)).toEqual({
        refused: "material_upload_failed",
        uploadRefusal: "unsupported_format",
      });
      await expectRefusedWhole(session.personId, requestId);
    },
  );

  describe.each([
    ["with an object store", true],
    ["with no object store", false],
  ])("an empty file sent as an answer, %s", (_label, on) => {
    it.each([
      ["empty.txt", "text/plain"],
      ["empty.json", "application/json"],
    ])(
      "%s is refused as holding nothing before it is read or stored: no shelf row, no import, the request stays open",
      async (name, type) => {
        const session = await candidateSession();
        const requestId = await seedOpenRequest(session.personId);
        const queued = async () =>
          (await t.db.execute(sql`SELECT id FROM graphile_worker._private_jobs`)).rows.length;
        const queuedBefore = await queued();
        const storedBefore = store.keys.length;
        store.on = on;
        const result = await runDecideForm(
          session.cookie,
          materialDecideForm(requestId, "approved", { file: new File([], name, { type }) }),
        ).finally(() => {
          store.on = false;
        });
        expect(statusOf(result)).toBe(400);
        expect(dataOf(result)).toEqual({
          refused: "material_upload_failed",
          uploadRefusal: "no_extractable_content",
        });
        await expectRefusedWhole(session.personId, requestId);
        expect(store.keys).toHaveLength(storedBefore);
        expect(await queued()).toBe(queuedBefore);
      },
    );
  });

  it("a file of one byte is still registered and shared: only a file that holds nothing is turned away", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    store.on = true;
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", {
        file: new File(["a"], "one.txt", { type: "text/plain" }),
      }),
    ).finally(() => {
      store.on = false;
    });
    expect(dataOf(result)).toMatchObject({ ok: true });
    const shelf = await t.db
      .select()
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, session.personId));
    expect(shelf.map((row) => [row.label, row.ref.startsWith("imports/")])).toEqual([
      ["one.txt", true],
    ]);
    expect(await requestRow(requestId)).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: shelf[0]?.id,
    });
  });

  it("a JSON Resume over its ceiling is refused for its size and leaves no shelf row", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const file = new File([new Uint8Array(1024 * 1024 + 1)], "big.json", {
      type: "application/json",
    });
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { file }),
    );
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({
      refused: "material_upload_failed",
      uploadRefusal: "content_too_large",
    });
    await expectRefusedWhole(session.personId, requestId);
  });

  it("a store that throws refuses the file as upload_failed and leaves no shelf row", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    store.on = true;
    store.failing = true;
    try {
      const file = new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" });
      const result = await runDecideForm(
        session.cookie,
        materialDecideForm(requestId, "approved", { file }),
      );
      expect(statusOf(result)).toBe(400);
      expect(dataOf(result)).toEqual({
        refused: "material_upload_failed",
        uploadRefusal: "upload_failed",
      });
    } finally {
      store.on = false;
      store.failing = false;
    }
    await expectRefusedWhole(session.personId, requestId);
  });

  it("a registration past the rate gate is refused as rate_limited and leaves no shelf row", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    rateGate.closed = true;
    try {
      const result = await runDecideForm(
        session.cookie,
        materialDecideForm(requestId, "approved", { file: resumeFile() }),
      );
      expect(statusOf(result)).toBe(400);
      expect(dataOf(result)).toEqual({
        refused: "material_upload_failed",
        uploadRefusal: "rate_limited",
      });
    } finally {
      rateGate.closed = false;
    }
    await expectRefusedWhole(session.personId, requestId);
  });

  it("a grant refusal (foreign sourceId) after the boundary leaves the request OPEN and retryable", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { sourceId: randomUUID() }),
    );
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toMatchObject({ refused: "material_not_found" });
    expect(await requestRow(requestId)).toMatchObject({ status: "open" });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });

  it("approve on a material row with neither sourceId nor file refuses material_not_found before any write", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const result = await runDecideForm(session.cookie, materialDecideForm(requestId, "approved"));
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toMatchObject({ refused: "material_not_found" });
    expect(await requestRow(requestId)).toMatchObject({ status: "open" });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });

  it("approve on an unknown request id refuses request_not_found — the row read picks no verb and writes nothing", async () => {
    const session = await candidateSession();
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(randomUUID(), "approved", { sourceId: randomUUID() }),
    );
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toMatchObject({ refused: "request_not_found" });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });
});

/**
 * The list the card offers and the answer the action takes agree about a
 * refused registration: a `failed` row that kept nothing is neither offered
 * nor accepted, and every other disclosable row is both.
 */
describe("a refused registration is neither a choice nor an answer", () => {
  const shelfOf = async (cookie: string) =>
    (
      await loadMaterialAnswerMaterial(
        new Request("http://localhost/decisions", { headers: { cookie } }),
      )
    ).shelf;

  it("a file the shelf's own import refused stays there as a failed row, is not in the card's list, and its id answers nothing", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    // The shelf's import keeps a refused file as a row that says why; the
    // card's upload of the same file would leave none.
    const imported = await registerImports(session.personId, {
      urls: [],
      files: [
        {
          name: "rirekisho-noext",
          size: 9,
          read: async () => new TextEncoder().encode("Resume"),
        },
      ],
    });
    expect(imported).toMatchObject({ ok: true, registered: 1 });
    const [row] = await t.db
      .select()
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, session.personId));
    expect(row).toMatchObject({
      status: "failed",
      error: "unsupported_format",
      label: "rirekisho-noext",
    });
    if (row === undefined) throw new Error("the refused file left no shelf row");

    expect(await shelfOf(session.cookie)).toEqual([]);

    const stale = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { sourceId: row.id }),
    );
    expect(statusOf(stale)).toBe(400);
    expect(dataOf(stale)).toEqual({ refused: "material_not_found" });
    expect(await requestRow(requestId)).toMatchObject({ status: "open", resolvedMaterialId: null });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });

  it("lists every row with something to hand over, oldest first, whatever its status", async () => {
    const session = await candidateSession();
    const base = Date.now() - 60_000;
    const rows = [
      { label: "queued.pdf", kind: "file_document", ref: "imports/p/queued.pdf", status: "queued" },
      {
        label: "refused-noext",
        kind: "file_document",
        ref: "inline:refused-noext",
        status: "failed",
        error: "unsupported_format",
      },
      {
        label: "reading.pdf",
        kind: "file_document",
        ref: "imports/p/reading.pdf",
        status: "processing",
        stage: "reading",
      },
      { label: "ready.pdf", kind: "file_document", ref: "imports/p/ready.pdf", status: "drafted" },
      {
        label: "portfolio.txt",
        kind: "file_document",
        ref: "imports/p/portfolio.txt",
        status: "failed",
        error: "no_extractable_content",
      },
      {
        label: "broken.json",
        kind: "file_json_resume",
        ref: "inline:broken.json",
        status: "failed",
        error: "invalid_json_resume",
      },
      {
        label: "too long",
        kind: "pasted_text",
        ref: "",
        status: "failed",
        error: "content_too_large",
      },
      {
        label: "Experience",
        kind: "pasted_text",
        ref: "",
        content: "Experience text",
        status: "failed",
      },
      // Read in place on a deployment with no object storage: drafted, nothing stored.
      {
        label: "inline.json",
        kind: "file_json_resume",
        ref: "inline:inline.json",
        status: "drafted",
      },
      // A refused file whose import was re-run: back in the queue, still nothing stored.
      { label: "rerun-noext", kind: "file_document", ref: "inline:rerun-noext", status: "queued" },
      { label: "https://example.com", kind: "url", ref: "https://example.com", status: "failed" },
    ] as const;
    await t.db.insert(profileImportSources).values(
      rows.map((row, index) => ({
        ...row,
        personId: session.personId,
        createdAt: new Date(base + index * 1000),
      })),
    );
    expect((await shelfOf(session.cookie)).map((entry) => entry.label)).toEqual([
      "queued.pdf",
      "reading.pdf",
      "ready.pdf",
      "portfolio.txt",
      "Experience",
    ]);
  });

  it("a failed import that kept its original still answers from the list", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const kept = first(
      await t.db
        .insert(profileImportSources)
        .values({
          personId: session.personId,
          kind: "file_document",
          ref: "imports/p/portfolio.txt",
          label: "portfolio.txt",
          status: "failed",
          error: "no_extractable_content",
        })
        .returning(),
    );
    expect((await shelfOf(session.cookie)).map((entry) => entry.id)).toEqual([kept.id]);
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { sourceId: kept.id }),
    );
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect(await requestRow(requestId)).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: kept.id,
    });
  });
});

/**
 * A file's name is the one the `fileNames` field states for it, never the
 * part's header name: the router reads a multipart body back inside the
 * browser before it is sent, and a backslash in a header name does not
 * survive that reading.
 */
describe("the uploaded file's name comes from the fileNames field", () => {
  async function shelfOf(personId: string) {
    return await t.db
      .select()
      .from(profileImportSources)
      .where(eq(profileImportSources.personId, personId));
  }

  /** Nothing was written and the request can still be answered. */
  async function expectUntouched(personId: string, requestId: string): Promise<void> {
    expect(await shelfOf(personId)).toHaveLength(0);
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
    expect(await requestRow(requestId)).toMatchObject({ status: "open" });
  }

  const textFile = (name: string) => new File(["plain text"], name, { type: "text/plain" });
  const bare = (requestId: string) => materialDecideForm(requestId, "approved");

  beforeEach(() => {
    store.on = true;
    store.keys = [];
  });
  afterEach(() => {
    store.on = false;
  });

  it.each([
    ["two backslashes", String.raw`a\\b.txt`],
    ["one backslash", String.raw`one\slash.txt`],
    ["a quote among backslashes", String.raw`q"\mix\\.txt`],
    ["a control character", "bell\u0007name.txt"],
    ["a line break", "line\r\nbreak.txt"],
  ])(
    "a name with %s is the shelf row's label, whole, and the request is fulfilled",
    async (_what, name) => {
      const session = await candidateSession();
      const requestId = await seedOpenRequest(session.personId);
      const result = await runDecideForm(
        session.cookie,
        materialDecideForm(requestId, "approved", { file: textFile(name) }),
      );
      expect(dataOf(result)).toMatchObject({ ok: true });

      const shelf = await shelfOf(session.personId);
      expect(shelf.map((row) => [row.kind, row.label])).toEqual([["file_document", name]]);
      expect(store.keys).toHaveLength(1);
      expect(await requestRow(requestId)).toMatchObject({
        status: "fulfilled",
        resolution: "grant",
        resolvedMaterialId: shelf[0]?.id,
      });
    },
  );

  it("a name ending in a backslash reaches the registration, which refuses it for its format — nothing is written and the request stays open", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    // Without its last character this name is one the registration takes.
    const name = "tail.txt\\";
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { file: textFile(name) }),
    );
    expect(statusOf(result)).toBe(400);
    // The name arrived whole: cut short it would have registered and shared.
    expect(dataOf(result)).toEqual({
      refused: "material_upload_failed",
      uploadRefusal: "unsupported_format",
    });
    await expectUntouched(session.personId, requestId);
  });

  it("a name of exactly 1024 bytes is taken", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const name = `${"a".repeat(1020)}.txt`;
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { file: textFile(name) }),
    );
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect((await shelfOf(session.personId)).map((row) => row.label)).toEqual([name]);
  });

  it("an empty file input beside a shelf pick is no file: the pick is answered and nothing is refused for names", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const form = materialDecideForm(requestId, "approved", { sourceId: randomUUID() });
    form.set("file", new File([], ""));
    const result = await runDecideForm(session.cookie, form);
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({ refused: "material_not_found" });
  });

  it.each<[string, (form: FormData) => void]>([
    [
      "a file with its name in the part's header and no fileNames field",
      (form) => form.set("file", textFile("resume.txt")),
    ],
    ["a name stated for no file", (form) => form.set("fileNames", JSON.stringify(["resume.txt"]))],
    [
      "the fileNames field twice",
      (form) => {
        appendImportFiles(form, [textFile("resume.txt")]);
        form.append("fileNames", JSON.stringify(["resume.txt"]));
      },
    ],
    [
      "a fileNames field that is itself a file",
      (form) => form.set("fileNames", textFile("names.txt")),
    ],
    [
      "two files, each with its name",
      (form) => appendImportFiles(form, [textFile("resume.txt"), textFile("other.txt")]),
    ],
  ])("refuses %s as invalid_submission and writes nothing", async (_what, fill) => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const form = bare(requestId);
    fill(form);
    const result = await runDecideForm(session.cookie, form);
    expect(statusOf(result)).toBe(400);
    expect(dataOf(result)).toEqual({ refused: "invalid_submission" });
    await expectUntouched(session.personId, requestId);
    expect(store.keys).toHaveLength(0);
  });
});

describe("the name's answer through the decide seam", () => {
  /** The pair's application grant closed by the person's own hand, then the staff hand asks for the name. */
  async function seedOpenIdentityRequest(personId: string): Promise<string> {
    const resumeRequestId = await seedOpenRequest(personId);
    const { jobId } = await requestRow(resumeRequestId);
    // The seeded ask rides the job seat; the narrowing is for the type (ADR-0229).
    if (jobId === null) throw new Error("the seeded ask names no job");
    await withdrawConsent(t.db, {
      personId,
      actorPersonId: personId,
      granteeOrganizationId: organizationId,
    });
    const filed = await fileMaterialRequest(
      t.db,
      { organizationId },
      { jobId, personId, kind: "identity" },
      first(await t.db.select().from(persons).where(eq(persons.name, "Hana Staff"))).id,
    );
    return filed.request.id;
  }

  it("approve on the name's row appends the person's explicit granted/full row (grant_trigger NULL) and stamps fulfilled/grant with no material", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenIdentityRequest(session.personId);
    expect(await requestRow(requestId)).toMatchObject({ kind: "identity", status: "open" });
    const before = await t.db.select().from(consentRecords);
    expect(before.at(-1)?.kind).toBe("withdrawn");

    const result = await runDecideForm(session.cookie, materialDecideForm(requestId, "approved"));
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect(await requestRow(requestId)).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: null,
    });
    const after = await t.db.select().from(consentRecords);
    expect(after).toHaveLength(before.length + 1);
    const grant = after.find((row) => !before.some((old) => old.id === row.id));
    expect(grant).toMatchObject({
      granteeOrganizationId: organizationId,
      kind: "granted",
      level: "full",
      grantTrigger: null,
    });
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });

  it("a stray subject=email on the name's row still shares the NAME — the row's kind picks the verb, the form value is ignored", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenIdentityRequest(session.personId);
    const before = (await t.db.select().from(consentRecords)).length;
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { subject: "email" }),
    );
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect(await requestRow(requestId)).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: null,
    });
    expect(await t.db.select().from(consentRecords)).toHaveLength(before + 1);
    expect(await t.db.select().from(contactShareRecords)).toHaveLength(0);
  });

  it("a stray file on the name's row still shares the NAME — nothing is registered on the shelf and no material grant lands", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenIdentityRequest(session.personId);
    const before = (await t.db.select().from(consentRecords)).length;
    const file = new File([JSON.stringify({ basics: { name: "Taro Candidate" } })], "resume.json", {
      type: "application/json",
    });
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { file }),
    );
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect(await requestRow(requestId)).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: null,
    });
    expect(await t.db.select().from(consentRecords)).toHaveLength(before + 1);
    expect(
      await t.db
        .select()
        .from(profileImportSources)
        .where(eq(profileImportSources.personId, session.personId)),
    ).toHaveLength(0);
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });
});

describe("decline through the decide seam (AC12)", () => {
  it("flips the row to declined", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenRequest(session.personId);
    const result = await runDecideForm(session.cookie, materialDecideForm(requestId, "rejected"));
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect(await requestRow(requestId)).toMatchObject({ status: "declined" });
  });
});

describe("the contact channels' answer through the decide seam", () => {
  /** The staff hand asks for a channel over a pair with no ledger row (no reach fired). */
  async function seedOpenContactRequest(
    personId: string,
    kind: "email" | "phone",
  ): Promise<string> {
    const resumeRequestId = await seedOpenRequest(personId);
    const { jobId } = await requestRow(resumeRequestId);
    // The seeded ask rides the job seat; the narrowing is for the type (ADR-0229).
    if (jobId === null) throw new Error("the seeded ask names no job");
    const filed = await fileMaterialRequest(
      t.db,
      { organizationId },
      { jobId, personId, kind },
      first(await t.db.select().from(persons).where(eq(persons.name, "Hana Staff"))).id,
    );
    return filed.request.id;
  }

  it("approve on the email row appends ONE grant_trigger=request ledger row and stamps fulfilled/grant with no material", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenContactRequest(session.personId, "email");
    expect(await requestRow(requestId)).toMatchObject({ kind: "email", status: "open" });
    const result = await runDecideForm(session.cookie, materialDecideForm(requestId, "approved"));
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect(await requestRow(requestId)).toMatchObject({
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: null,
    });
    expect(await t.db.select().from(contactShareRecords)).toMatchObject([
      { granteeOrganizationId: organizationId, subject: "email", grantTrigger: "request" },
    ]);
  });

  it("a stray subject=identity on the email row shares the EMAIL and never reaches the choke's lane guard — no unhandled RangeError, no name grant", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenContactRequest(session.personId, "email");
    const consentsBefore = (await t.db.select().from(consentRecords)).length;
    const result = await runDecideForm(
      session.cookie,
      materialDecideForm(requestId, "approved", { subject: "identity" }),
    );
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect(await requestRow(requestId)).toMatchObject({ status: "fulfilled", resolution: "grant" });
    expect(await t.db.select().from(contactShareRecords)).toMatchObject([
      { granteeOrganizationId: organizationId, subject: "email", grantTrigger: "request" },
    ]);
    expect(await t.db.select().from(consentRecords)).toHaveLength(consentsBefore);
  });

  it("approve on the phone row hands the phone kind to the contact verb — a contact-use number is shared", async () => {
    const session = await candidateSession();
    const requestId = await seedOpenContactRequest(session.personId, "phone");
    await t.db
      .update(persons)
      .set({ phone: "+818012345678", phoneContactUse: true })
      .where(eq(persons.id, session.personId));
    const result = await runDecideForm(session.cookie, materialDecideForm(requestId, "approved"));
    expect(dataOf(result)).toMatchObject({ ok: true });
    expect(await t.db.select().from(contactShareRecords)).toMatchObject([
      { subject: "phone", grantTrigger: "request" },
    ]);
  });
});
