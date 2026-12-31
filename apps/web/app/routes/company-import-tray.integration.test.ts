import { randomUUID } from "node:crypto";
import {
  closeDb,
  createJobPosting,
  createOrgImportSources,
  createStaffInvitation,
  getCompanyProfile,
  getCompanyProfileRecord,
  getDb,
  listOrgImportSources,
  markOrgImportSourceDrafted,
  markOrgImportSourceFailed,
  markOrgImportSourceProcessing,
  organizations,
  persons,
  saveCompanyProfile,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  COMPANY_PROFILE_VERSION,
  type CompanyProfile,
  companyImportFragmentSchema,
  IMPORT_PASTE_MAX_CHARS,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { registerOrgImports, removeOrgImportSource } from "../company-import.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import {
  appendImportFiles,
  IMPORT_DOCUMENT_MAX_BYTES,
  type StagedImportFile,
} from "../lib/import-documents";
import { action, loader } from "./company";

/**
 * With a real database (ADR-0056), registering a company import batch creates
 * queued rows and IDs-only worker jobs only on explicit action. Worker output
 * becomes review drafts without changing the canonical document. Confirm,
 * dismiss, and keep-current operations save through `saveCompanyProfile`, and
 * the completion summary derives from that single source of truth.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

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
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their cookie. */
async function staffSession(): Promise<{ cookie: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  return { cookie: cookieOf(signedIn.headers) };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(cookie: string): Promise<LoaderData> {
  const request = new Request("http://localhost/company", { headers: { cookie } });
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

async function runForm(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request("http://localhost/company", {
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

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

/** Queued `org_import:process_source` jobs (payloads, insertion order). */
async function orgImportJobs(): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'org_import:process_source'
        ORDER BY p.id`,
  );
  return result.rows.map((row) => (row as { payload: Record<string, unknown> }).payload);
}

const context = () => ({ organizationId });

/** The document version the page would have read — what every apply form carries. */
const docVersion = async () => (await getCompanyProfileRecord(getDb(), context()))?.version ?? 0;

/** Register URLs from the tray, under the field names that the ImportRail posts. */
async function registerUrls(cookie: string, urls: string[]): Promise<unknown> {
  const form = new FormData();
  form.set("_action", "register-imports");
  for (const url of urls) form.append("url", url);
  return await runForm(cookie, form);
}

/** Drive one row through the worker transitions to `drafted`. */
async function draftRow(sourceId: string, fragment: unknown): Promise<void> {
  await markOrgImportSourceProcessing(getDb(), context(), sourceId);
  await markOrgImportSourceDrafted(getDb(), context(), sourceId, {
    fragment: companyImportFragmentSchema.parse(fragment),
    resolved: {},
  });
}

/** A staged file whose bytes are in hand, with a log of when the registration reads it. */
function staged(
  name: string,
  bytes: Uint8Array,
  size = bytes.byteLength,
  events?: string[],
): StagedImportFile {
  return {
    name,
    size,
    read: async () => {
      events?.push(`read ${name}`);
      return bytes;
    },
  };
}

describe("registration runs loading only on explicit request", () => {
  it("registers URLs as queued rows + ids-only jobs; the loader enqueues nothing", async () => {
    const { cookie } = await staffSession();
    const result = await registerUrls(cookie, [
      "https://example.com/about",
      "https://example.com/recruit",
    ]);
    expect(result).toMatchObject({ ok: true, registered: 2 });

    const rows = await listOrgImportSources(getDb(), context(), { jobId: null });
    expect(rows.map((row) => row.status)).toEqual(["queued", "queued"]);
    expect(rows.map((row) => row.jobId)).toEqual([null, null]);

    const jobs = await orgImportJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs.map((payload) => Object.keys(payload).sort())).toEqual([
      ["organizationId", "sourceId"],
      ["organizationId", "sourceId"],
    ]);

    // Polling is display-only: N loader passes add zero jobs.
    const view = await runLoader(cookie);
    await runLoader(cookie);
    expect(view.importTray.hasPending).toBe(true);
    expect(view.importTray.sources).toHaveLength(2);
    expect(await orgImportJobs()).toHaveLength(2);
  });

  it("registers a pasted text queued with a first-line label; blank-only refuses the batch", async () => {
    const { cookie } = await staffSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append(
      "paste",
      "  \nCompany introduction draft\r\nInstrumentation SaaS development team.\r\n",
    );
    const result = await runForm(cookie, form);
    expect(result).toMatchObject({ ok: true, intent: "register-imports", registered: 1 });

    const rows = await listOrgImportSources(getDb(), context(), { jobId: null });
    expect(rows.map((row) => [row.kind, row.status])).toEqual([["pasted_text", "queued"]]);
    expect(rows[0]?.label).toBe("Company introduction draft");
    expect(rows[0]?.ref).toBe("");
    expect(rows[0]?.content).toBe(
      "Company introduction draft\nInstrumentation SaaS development team.",
    );
    expect(await orgImportJobs()).toHaveLength(1);

    // A blank-only paste refuses the whole submission — zero new rows.
    const mixed = new FormData();
    mixed.set("_action", "register-imports");
    mixed.append("url", "https://example.com/about");
    mixed.append("paste", "   \n\t ");
    expect(statusOf(await runForm(cookie, mixed))).toBe(400);
    expect(await listOrgImportSources(getDb(), context(), { jobId: null })).toHaveLength(1);
  });

  it("refuses a guarded URL / a PDF without storage / an empty batch — zero rows", async () => {
    const { cookie } = await staffSession();
    expect(statusOf(await registerUrls(cookie, ["http://169.254.169.254/latest"]))).toBe(400);

    const pdfForm = new FormData();
    pdfForm.set("_action", "register-imports");
    appendImportFiles(pdfForm, [new File([new Uint8Array([1, 2, 3])], "deck.pdf")]);
    expect(statusOf(await runForm(cookie, pdfForm))).toBe(400);

    const emptyForm = new FormData();
    emptyForm.set("_action", "register-imports");
    expect(statusOf(await runForm(cookie, emptyForm))).toBe(400);

    expect(await listOrgImportSources(getDb(), context(), { jobId: null })).toHaveLength(0);
  });

  it("puts the paste ceiling at the same CHARACTER count for CJK as for ASCII", async () => {
    // The route checks character length before schema validation. Multibyte characters
    // distinguish that limit from a byte limit.
    const ascii = "x".repeat(IMPORT_PASTE_MAX_CHARS);
    const asciiAtLimit = await registerOrgImports(context(), inviterId, {
      jobId: null,
      urls: [],
      files: [],
      pastes: [ascii],
    });
    expect(asciiAtLimit).toEqual({ ok: true, registered: 1 });
    let rows = await listOrgImportSources(getDb(), context(), { jobId: null });
    expect(rows.map((row) => [row.kind, row.status])).toEqual([["pasted_text", "queued"]]);
    expect(rows[0]?.content?.length).toBe(IMPORT_PASTE_MAX_CHARS);

    const asciiOver = await registerOrgImports(context(), inviterId, {
      jobId: null,
      urls: [],
      files: [],
      pastes: [`${ascii}x`],
    });
    expect(asciiOver).toEqual({ ok: false, error: "paste_too_long" });
    expect(await listOrgImportSources(getDb(), context(), { jobId: null })).toHaveLength(1);

    // 60,000 CJK characters = 180,000 UTF-8 bytes — a drift to a byte-based
    // ceiling turns this acceptance red.
    const cjk = "あ".repeat(IMPORT_PASTE_MAX_CHARS);
    const cjkAtLimit = await registerOrgImports(context(), inviterId, {
      jobId: null,
      urls: [],
      files: [],
      pastes: [cjk],
    });
    expect(cjkAtLimit).toEqual({ ok: true, registered: 1 });
    rows = await listOrgImportSources(getDb(), context(), { jobId: null });
    expect(rows.map((row) => [row.kind, row.status])).toEqual([
      ["pasted_text", "queued"],
      ["pasted_text", "queued"],
    ]);
    expect(rows.map((row) => row.content?.length)).toEqual([
      IMPORT_PASTE_MAX_CHARS,
      IMPORT_PASTE_MAX_CHARS,
    ]);
    expect(rows.some((row) => row.content?.startsWith("あ"))).toBe(true);

    // The rejection happens at the same CHARACTER count as ASCII — and
    // validate-all-then-write leaves the batch at zero new rows.
    const cjkOver = await registerOrgImports(context(), inviterId, {
      jobId: null,
      urls: [],
      files: [],
      pastes: [`${cjk}あ`],
    });
    expect(cjkOver).toEqual({ ok: false, error: "paste_too_long" });
    expect(await listOrgImportSources(getDb(), context(), { jobId: null })).toHaveLength(2);
  });

  it("uploads .docx/.txt/.md documents with their own content types under the org key space", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const uploads: Array<{ key: string; contentType?: string }> = [];
    const result = await registerOrgImports(
      context(),
      inviterId,
      {
        jobId: null,
        urls: [],
        files: [
          staged("Company introduction.docx", bytes),
          staged("recruiting.txt", bytes),
          staged("culture.md", bytes),
        ],
      },
      {
        storageConfigured: () => true,
        upload: async (key, _body, contentType) => {
          uploads.push({ key, contentType });
          return { key };
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 3 });
    expect(uploads.map((upload) => upload.contentType)).toEqual([
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "text/plain",
      "text/markdown",
    ]);
    // The worker dispatches extraction on the stored key's extension.
    expect(uploads.every((upload) => upload.key.startsWith(`imports/org/${organizationId}/`))).toBe(
      true,
    );
    expect(uploads.map((upload) => upload.key.slice(upload.key.lastIndexOf(".")))).toEqual([
      ".docx",
      ".txt",
      ".md",
    ]);
    const rows = await listOrgImportSources(getDb(), context(), { jobId: null });
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.kind === "file_document" && row.status === "queued")).toBe(true);
  });
});

describe("registration reads one staged file at a time", () => {
  const names = Array.from({ length: 10 }, (_, index) => `deck-${index}.pdf`);

  it("reads each of ten files only after the one before it is stored", async () => {
    const events: string[] = [];
    const result = await registerOrgImports(
      context(),
      inviterId,
      {
        jobId: null,
        urls: [],
        files: names.map((name) => staged(name, new Uint8Array([1, 2, 3]), 3, events)),
      },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          // The store takes its time: a read started early would land in between.
          await new Promise((resolve) => setTimeout(resolve, 2));
          events.push(`stored ${key.slice(key.lastIndexOf("deck-"))}`);
          return { key };
        },
      },
    );
    expect(result).toEqual({ ok: true, registered: 10 });
    expect(events).toEqual(names.flatMap((name) => [`read ${name}`, `stored ${name}`]));
  });

  it.each([
    ["one file over the size limit", { size: IMPORT_DOCUMENT_MAX_BYTES + 1 }, "file_too_large"],
    ["one file of no document format", { name: "deck.exe" }, "unsupported_file"],
    ["one file that holds nothing", { size: 0 }, "empty_file"],
  ] as const)("reads nothing of a batch refused for %s", async (_what, odd, error) => {
    const events: string[] = [];
    const files = names.map((name) => staged(name, new Uint8Array([1]), 1, events));
    const last = names.at(-1) ?? "";
    files[9] = staged(
      "name" in odd ? odd.name : last,
      new Uint8Array([1]),
      "size" in odd ? odd.size : 1,
      events,
    );
    let stored = 0;
    const result = await registerOrgImports(
      context(),
      inviterId,
      { jobId: null, urls: [], files },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          stored += 1;
          return { key };
        },
      },
    );
    expect(result).toEqual({ ok: false, error, name: files[9]?.name });
    expect(events).toEqual([]);
    expect(stored).toBe(0);
    expect(await listOrgImportSources(getDb(), context(), { jobId: null })).toHaveLength(0);
  });
});

describe("a file that holds nothing", () => {
  it("is refused by name before the size limit is asked, and one byte registers", async () => {
    const deps = { storageConfigured: () => true, upload: async (key: string) => ({ key }) };
    expect(
      await registerOrgImports(
        context(),
        inviterId,
        { jobId: null, urls: [], files: [staged("empty.pdf", new Uint8Array(0))] },
        deps,
      ),
    ).toEqual({ ok: false, error: "empty_file", name: "empty.pdf" });
    expect(await listOrgImportSources(getDb(), context(), { jobId: null })).toHaveLength(0);
    expect(
      await registerOrgImports(
        context(),
        inviterId,
        { jobId: null, urls: [], files: [staged("one.txt", new Uint8Array([0x61]))] },
        deps,
      ),
    ).toEqual({ ok: true, registered: 1 });
  });

  it("is refused as empty without object storage too, where a filled document is refused for its format", async () => {
    const without = { storageConfigured: () => false };
    expect(
      await registerOrgImports(
        context(),
        inviterId,
        { jobId: null, urls: [], files: [staged("empty.pdf", new Uint8Array(0))] },
        without,
      ),
    ).toEqual({ ok: false, error: "empty_file", name: "empty.pdf" });
    expect(
      await registerOrgImports(
        context(),
        inviterId,
        { jobId: null, urls: [], files: [staged("deck.pdf", new Uint8Array([1]))] },
        without,
      ),
    ).toEqual({ ok: false, error: "unsupported_file", name: "deck.pdf" });
    expect(await listOrgImportSources(getDb(), context(), { jobId: null })).toHaveLength(0);
  });

  it("says the format alone for an empty file in no document format", async () => {
    expect(
      await registerOrgImports(
        context(),
        inviterId,
        { jobId: null, urls: [], files: [staged("empty.exe", new Uint8Array(0))] },
        { storageConfigured: () => true },
      ),
    ).toEqual({ ok: false, error: "unsupported_file", name: "empty.exe" });
  });
});

describe("removing a document deletes its stored file", () => {
  /** An object store in memory; `refuse` makes every delete throw. */
  function memoryStore(options: { refuse?: Error; configured?: boolean } = {}) {
    const files = new Set<string>();
    return {
      files,
      storageConfigured: () => options.configured ?? true,
      upload: async (key: string) => {
        files.add(key);
        return { key };
      },
      deleteObject: async (key: string) => {
        if (options.refuse !== undefined) throw options.refuse;
        files.delete(key);
      },
    };
  }

  /** Uploads one document to a page's tray; returns its row. */
  async function uploadDocument(
    store: ReturnType<typeof memoryStore>,
    name: string,
    jobId: string | null = null,
  ) {
    const result = await registerOrgImports(
      context(),
      inviterId,
      { jobId, urls: [], files: [staged(name, new Uint8Array([1]))] },
      { upload: store.upload, storageConfigured: () => true },
    );
    expect(result).toEqual({ ok: true, registered: 1 });
    const row = (await rowsOf(jobId)).find((candidate) => candidate.label === name);
    if (row === undefined) throw new Error("fixture");
    return row;
  }

  const rowsOf = (jobId: string | null) => listOrgImportSources(getDb(), context(), { jobId });

  it("takes that document's file and leaves the other document and its file", async () => {
    const store = memoryStore();
    const removed = await uploadDocument(store, "deck.pdf");
    const other = await uploadDocument(store, "handbook.pdf");

    await removeOrgImportSource(context(), { jobId: null, sourceId: removed.id }, store);

    expect(await rowsOf(null)).toEqual([other]);
    expect([...store.files]).toEqual([other.ref]);
  });

  it("deletes no file for a source that has none, whatever its reference spells", async () => {
    const store = memoryStore();
    const document = await uploadDocument(store, "deck.pdf");
    const otherOwner = `imports/${inviterId}/resume.pdf`;
    store.files.add(otherOwner);
    const sources = await createOrgImportSources(getDb(), context(), {
      jobId: null,
      sources: [
        { kind: "url", ref: "https://example.com/about", label: "about" },
        { kind: "pasted_text", ref: "", label: "note", content: "About us" },
        // The id of a Drive file comes from the browser, so it can be spelled like a key.
        { kind: "google_drive_file", ref: document.ref, label: "forged" },
        // A document outside this organization's folder: no code writes such a row.
        { kind: "file_document", ref: otherOwner, label: "outside" },
      ],
    });

    for (const { id } of sources) {
      await removeOrgImportSource(context(), { jobId: null, sourceId: id }, store);
    }

    expect(await rowsOf(null)).toEqual([document]);
    expect([...store.files]).toEqual([document.ref, otherOwner]);
  });

  it("keeps the row and the file of a job's document when the company page asks", async () => {
    const store = memoryStore();
    const { jobId } = await createJobPosting(getDb(), context(), {
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: "Founding Engineer",
        description: "Build the product.",
        hiringOrganization: { name: "Hiring Company" },
      },
    });
    const document = await uploadDocument(store, "job.pdf", jobId);

    await removeOrgImportSource(context(), { jobId: null, sourceId: document.id }, store);

    expect(await rowsOf(jobId)).toEqual([document]);
    expect([...store.files]).toEqual([document.ref]);
  });

  it("still removes the row when the store refuses, and logs no key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const files = memoryStore();
      const document = await uploadDocument(files, "deck.pdf");
      const refusing = memoryStore({ refuse: new Error(`could not delete ${document.ref}`) });

      await removeOrgImportSource(context(), { jobId: null, sourceId: document.id }, refusing);

      expect(await rowsOf(null)).toEqual([]);
      expect(warn.mock.calls).toEqual([
        ["org-import: stored file delete failed (unknown); the nightly run deletes it"],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("still removes the row without object storage, and asks no store", async () => {
    const store = memoryStore({ configured: false });
    const document = await uploadDocument(store, "deck.pdf");

    await removeOrgImportSource(context(), { jobId: null, sourceId: document.id }, store);

    expect(await rowsOf(null)).toEqual([]);
    expect([...store.files]).toEqual([document.ref]);
  });
});

describe("drafts stand per card while the canonical document stays untouched", () => {
  it("drafted rows surface intro/fact/link news with source labels — profile still null", async () => {
    const { cookie } = await staffSession();
    await registerUrls(cookie, ["https://example.com/about"]);
    const [row] = await listOrgImportSources(getDb(), context(), { jobId: null });
    if (row === undefined) throw new Error("fixture");
    await draftRow(row.id, {
      intro: "### About us\nWe build instrumentation SaaS.",
      facts: [{ label: "Founded", value: "2013" }],
      links: [{ label: "Careers", url: "https://example.com/recruit" }],
    });

    const view = await runLoader(cookie);
    const review = view.importTray.review;
    expect(review).not.toBeNull();
    expect(review?.news.map((entry) => entry.kind).sort()).toEqual(["fact", "intro", "link"]);
    expect(review?.news.every((entry) => entry.sourceLabel === "https://example.com/about")).toBe(
      true,
    );
    expect(review?.summary).toEqual({ drafts: 3, conflicts: 0 });
    // Imports never auto-confirm, so the canonical document remains untouched.
    expect(await getCompanyProfile(getDb(), context())).toBeNull();
  });

  it("applies selected entries through saveCompanyProfile and consumes them", async () => {
    const { cookie } = await staffSession();
    await registerUrls(cookie, ["https://example.com/about"]);
    const [row] = await listOrgImportSources(getDb(), context(), { jobId: null });
    if (row === undefined) throw new Error("fixture");
    await draftRow(row.id, {
      intro: "### About us\nWe build instrumentation SaaS.",
      facts: [{ label: "Founded", value: "2013" }],
    });

    const form = new FormData();
    form.set("intent", "apply-import-entries");
    form.set("expectedVersion", String(await docVersion()));
    form.set("items", JSON.stringify([{ entryKey: "intro" }, { entryKey: "fact:founded" }]));
    expect(await runForm(cookie, form)).toMatchObject({ ok: true });

    const profile = await getCompanyProfile(getDb(), context());
    expect(profile?.intro).toBe("### About us\nWe build instrumentation SaaS.");
    expect(profile?.facts).toEqual([{ label: "Founded", value: "2013" }]);

    // Applying consumes the review so it cannot reappear.
    const view = await runLoader(cookie);
    expect(view.importTray.review).toBeNull();
    expect(view.importTray.sources[0]?.resolvedCount).toBe(2);
  });

  it("dismiss consumes without touching the document; forged keys 400", async () => {
    const { cookie } = await staffSession();
    await registerUrls(cookie, ["https://example.com/about"]);
    const [row] = await listOrgImportSources(getDb(), context(), { jobId: null });
    if (row === undefined) throw new Error("fixture");
    await draftRow(row.id, { facts: [{ label: "Office", value: "Tokyo" }] });

    const forged = new FormData();
    forged.set("intent", "apply-import-entries");
    forged.set("expectedVersion", String(await docVersion()));
    forged.set("items", JSON.stringify([{ entryKey: "fact:fictional" }]));
    expect(statusOf(await runForm(cookie, forged))).toBe(400);

    const dismiss = new FormData();
    dismiss.set("intent", "dismiss-import-entries");
    dismiss.set("items", JSON.stringify([{ sourceId: row.id, entryKeys: ["fact:office"] }]));
    expect(await runForm(cookie, dismiss)).toMatchObject({ ok: true });

    expect(await getCompanyProfile(getDb(), context())).toBeNull();
    expect((await runLoader(cookie)).importTray.review).toBeNull();
  });
});

describe("defaults item-level fact conflicts to the current value", () => {
  const confirmed: CompanyProfile = {
    schemaVersion: COMPANY_PROFILE_VERSION,
    facts: [{ label: "Headcount", value: "40 people" }],
  };

  async function seedConflict(cookie: string) {
    await saveCompanyProfile(getDb(), context(), { profile: confirmed });
    await registerUrls(cookie, ["https://example.com/about"]);
    const [row] = await listOrgImportSources(getDb(), context(), { jobId: null });
    if (row === undefined) throw new Error("fixture");
    await draftRow(row.id, { facts: [{ label: "Headcount", value: "55 people" }] });
    return row;
  }

  it("keeps the current value unchanged when confirming a conflict", async () => {
    const { cookie } = await staffSession();
    await seedConflict(cookie);

    const view = await runLoader(cookie);
    expect(view.importTray.review?.conflicts).toEqual([
      expect.objectContaining({
        entryKey: "fact:headcount",
        currentValue: "40 people",
        draftValue: "55 people",
      }),
    ]);
    expect(view.importTray.review?.summary).toEqual({ drafts: 0, conflicts: 1 });

    const form = new FormData();
    form.set("intent", "apply-import-entries");
    form.set("expectedVersion", String(await docVersion()));
    form.set("items", JSON.stringify([{ entryKey: "fact:headcount", take: "current" }]));
    expect(await runForm(cookie, form)).toMatchObject({ ok: true });

    // Keeping the current value consumes the review without changing the document.
    expect(await getCompanyProfile(getDb(), context())).toEqual(confirmed);
    expect((await runLoader(cookie)).importTray.review).toBeNull();
  });

  it("uses the draft only on explicit import without adding provenance (D-156)", async () => {
    const { cookie } = await staffSession();
    await seedConflict(cookie);

    const form = new FormData();
    form.set("intent", "apply-import-entries");
    form.set("expectedVersion", String(await docVersion()));
    form.set("items", JSON.stringify([{ entryKey: "fact:headcount", take: "draft" }]));
    expect(await runForm(cookie, form)).toMatchObject({ ok: true });

    expect((await getCompanyProfile(getDb(), context()))?.facts).toEqual([
      { label: "Headcount", value: "55 people" },
    ]);
  });
});

describe("editing and applying links consumes the accompanying link addition", () => {
  it("resolves the entry when the prefilled add-link form saves", async () => {
    const { cookie } = await staffSession();
    await registerUrls(cookie, ["https://example.com/about"]);
    const [row] = await listOrgImportSources(getDb(), context(), { jobId: null });
    if (row === undefined) throw new Error("fixture");
    await draftRow(row.id, { links: [{ label: "Blog", url: "https://example.com/blog" }] });

    const form = new FormData();
    form.set("intent", "add-link");
    form.set("label", "Engineering blog");
    form.set("url", "https://example.com/blog");
    form.set("importSourceId", row.id);
    form.set("importEntryKey", "link:https://example.com/blog");
    form.set("expectedVersion", String(await docVersion()));
    expect(await runForm(cookie, form)).toMatchObject({ ok: true });

    expect((await getCompanyProfile(getDb(), context()))?.links).toEqual([
      { label: "example.com", url: "https://example.com/blog" },
    ]);
    // Consumed as applied — and the known URL never stands again anyway.
    expect((await runLoader(cookie)).importTray.review).toBeNull();
    expect((await runLoader(cookie)).importTray.sources[0]?.resolvedCount).toBe(1);
  });
});

describe("retry-import-source re-queues only this organization's failed company-face row", () => {
  async function failRow(sourceId: string) {
    await markOrgImportSourceProcessing(getDb(), context(), sourceId);
    await markOrgImportSourceFailed(getDb(), context(), sourceId, "fetch_failed");
  }
  function retryForm(sourceId: string): FormData {
    const form = new FormData();
    form.set("_action", "retry-import-source");
    form.set("sourceId", sourceId);
    return form;
  }

  it("returns the row to queued with a fresh ids-only job; the tray polls again", async () => {
    const { cookie } = await staffSession();
    await registerUrls(cookie, ["https://example.com/failed"]);
    const [row] = await listOrgImportSources(getDb(), context(), { jobId: null });
    if (row === undefined) throw new Error("fixture");
    await failRow(row.id);
    expect((await runLoader(cookie)).importTray.sources[0]).toMatchObject({
      status: "failed",
      error: "fetch_failed",
    });
    const jobsBefore = (await orgImportJobs()).length;

    expect(await runForm(cookie, retryForm(row.id))).toMatchObject({
      ok: true,
      intent: "retry-import-source",
    });

    const [after] = await listOrgImportSources(getDb(), context(), { jobId: null });
    expect(after).toMatchObject({ id: row.id, status: "queued", error: null, stage: null });
    const payloads = await orgImportJobs();
    expect(payloads).toHaveLength(jobsBefore + 1);
    expect(payloads.at(-1)).toEqual({ organizationId, sourceId: row.id });
    // The tray reads as pending again, so the client's poll picks it back up.
    expect((await runLoader(cookie)).importTray.hasPending).toBe(true);
  });

  it("400s a non-UUID and a drafted row", async () => {
    const { cookie } = await staffSession();
    await registerUrls(cookie, ["https://example.com/about"]);
    const [drafted] = await listOrgImportSources(getDb(), context(), { jobId: null });
    if (drafted === undefined) throw new Error("fixture");
    await draftRow(drafted.id, { facts: [{ label: "Founded", value: "2013" }] });

    expect(statusOf(await runForm(cookie, retryForm("not-a-uuid")))).toBe(400);
    expect(statusOf(await runForm(cookie, retryForm(drafted.id)))).toBe(400);
  });
});
