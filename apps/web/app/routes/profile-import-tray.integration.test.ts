import { recordProfileCommits } from "../testing/candidate-profile-commits";
import { randomUUID } from "node:crypto";
import {
  candidateAuthUsers,
  closeDb,
  createImportSources,
  markImportSourceDrafted,
  markImportSourceFailed,
  grantConsent,
  getCandidateProfile,
  getDb,
  listImportSources,
  markImportSourceThumbnailReady,
  materialConsentRecords,
  organizations,
  persons,
  profileImportSources,
  saveCandidateProfile,
  saveCandidateProfileSections,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type CandidateProfileSections,
  IMPORT_LABEL_ENTRY_KEY,
  IMPORT_NAME_ENTRY_KEY,
  IMPORT_PASTE_MAX_CHARS,
  IMPORT_SUMMARY_ENTRY_KEY,
  IMPORT_URL_ENTRY_KEY,
  importEntryKey,
  importFragmentSchema,
  isDeliverableMaterial,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { getCandidateAuth } from "../auth/candidate.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { appendImportFiles, type StagedImportFile } from "../lib/import-documents";
import enProfile from "../locales/en/profile.json";
import {
  IMPORT_FILE_MAX_BYTES,
  loadImportTray,
  materialViewOf,
  registerImports,
  removeImportSource,
  resolveMaterialFileUrl,
} from "../import-tray.server";
import { action } from "./profile";
import { loader as profileMaterialFileLoader } from "./profile-material-file";

/**
 * With a real database (ADR-0056), tests cover batch registration without
 * object storage and review apply/dismiss actions that preserve hand-entered
 * values. Legacy LAPRAS rows remain reviewable and owner-deletable even though
 * new LAPRAS registration is no longer exposed.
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
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  first(await t.db.insert(organizations).values({ name: "organization A" }).returning());
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{
  cookie: string;
  email: string;
  personId: string;
  organizationId: string;
}> {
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
  // Persons are service-global; the disclosure organization is the sole seeded org.
  const [org] = await t.db.select({ id: organizations.id }).from(organizations).limit(1);
  if (org === undefined) throw new Error("organization missing");
  return {
    cookie: cookieOf(result.headers),
    email,
    personId: person.id,
    organizationId: org.id,
  };
}

/** Run the profile action exactly as the router would (real i18n middleware). */
async function runForm(cookie: string, form: FormData): Promise<unknown> {
  const request = new Request("http://localhost/profile", {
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

async function runIntent(cookie: string, fields: Record<string, string>): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return await runForm(cookie, form);
}

// A stored name exercises the conflict that cannot occur on a fresh profile.
async function seedName(session: { personId: string }): Promise<void> {
  const record = await getCandidateProfile(getDb(), session.personId);
  if (record === null) throw new Error("profile missing");
  await saveCandidateProfile(getDb(), {
    personId: session.personId,
    resume: { ...record.resume, basics: { ...record.resume.basics, name: "Taro Import" } },
    expectedVersion: record.version,
  });
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

async function importJobPayloads(): Promise<Array<Record<string, unknown>>> {
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'profile_import:process_source'
        ORDER BY p.id`,
  );
  return (result.rows as Array<{ payload: Record<string, unknown> }>).map((row) => row.payload);
}

function resumeFile(name: string, document: object): File {
  return new File([JSON.stringify(document)], name, { type: "application/json" });
}

const JSON_RESUME = {
  basics: { name: "Hana Import", email: "ignored-import@example.com" },
  work: [{ name: "Beta", position: "PM", startDate: "2021-01-01" }],
};

async function resumeOf(personId: string): Promise<CandidateProfile> {
  const record = await getCandidateProfile(getDb(), personId);
  if (record === null) throw new Error("profile missing");
  return record.resume;
}

describe("register-imports degrades when S3 is unset", () => {
  it("registers URLs as queued ids-only jobs and JSON files as immediate drafts", async () => {
    const session = await candidateSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append("url", "https://example.com/a");
    form.append("url", "https://example.com/b");
    appendImportFiles(form, [resumeFile("resume.json", JSON_RESUME)]);
    const result = await runForm(session.cookie, form);
    expect(result).toMatchObject({ ok: true, registered: 3 });

    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.kind, row.status])).toEqual([
      ["url", "queued"],
      ["url", "queued"],
      ["file_json_resume", "drafted"], // Without object storage, parse in-request.
    ]);
    const fileRow = rows[2];
    expect(fileRow?.draft?.fragment.work?.[0]?.name).toBe("Beta");
    expect(fileRow?.draft?.fragment.basics).not.toHaveProperty("email");

    const [personIdentity] = await t.db
      .select({ email: persons.email })
      .from(persons)
      .where(eq(persons.id, session.personId));
    const [authIdentity] = await t.db
      .select({ email: candidateAuthUsers.email })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, session.personId));
    expect(personIdentity?.email).toBe(session.email);
    expect(authIdentity?.email).toBe(session.email);

    // Queue payloads are IDs ONLY (never URLs, bodies, or keys).
    const payloads = await importJobPayloads();
    expect(payloads).toHaveLength(2);
    for (const payload of payloads) {
      expect(Object.keys(payload).sort()).toEqual(["sourceId"]);
    }

    // URL coordinates are reviewable immediately while their workers remain pending;
    // the synchronous file also feeds the ordinary entry review.
    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(tray.hasPending).toBe(true);
    expect(tray.sources).toHaveLength(3);
    expect(tray.review?.news.map((entry) => entry.section)).toEqual(["work"]);
    // The card lists holders in canonical (sourceId ascending) order and its
    // representative value follows — never the registration order.
    const urlHolders = rows
      .slice(0, 2)
      .map((row) => ({ id: row.id, url: row.ref }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(tray.review?.url).toMatchObject({
      draftValue: urlHolders[0]?.url,
      sourceIds: urlHolders.map((holder) => holder.id),
    });
  });

  it("registers a pasted text queued with a first-line label; blank-only refuses the batch", async () => {
    const session = await candidateSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    // Multipart transport carries textarea newlines as CRLF; the row stores the normalized, trimmed body.
    form.append(
      "paste",
      "  \nWork history highlights\r\nThree years of Go and payment infrastructure operations.\r\n",
    );
    const result = await runForm(session.cookie, form);
    expect(result).toMatchObject({ ok: true, registered: 1 });

    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.kind, row.status])).toEqual([["pasted_text", "queued"]]);
    expect(rows[0]?.label).toBe("Work history highlights");
    expect(rows[0]?.ref).toBe("");
    expect(rows[0]?.content).toBe(
      "Work history highlights\nThree years of Go and payment infrastructure operations.",
    );
    const payloads = await importJobPayloads();
    expect(payloads).toHaveLength(1);
    // IDs ONLY — the payload never carries the pasted body.
    expect(Object.keys(payloads[0] ?? {}).sort()).toEqual(["sourceId"]);

    // A blank-only paste refuses the whole submission — the valid URL in the
    // same batch lands zero rows (all-or-nothing).
    const mixed = new FormData();
    mixed.set("_action", "register-imports");
    mixed.append("url", "https://example.com/ok");
    mixed.append("paste", "   \n\t ");
    const refused = await runForm(session.cookie, mixed);
    expect(statusOf(refused)).toBe(400);
    expect(await listImportSources(getDb(), session.personId)).toHaveLength(1);
  });

  it("registers an over-ceiling paste as a failed row (no body stored, no job) beside its queued sibling", async () => {
    const session = await candidateSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append("url", "https://example.com/ok");
    form.append("paste", `Summary\n${"a".repeat(IMPORT_PASTE_MAX_CHARS)}`);
    const result = await runForm(session.cookie, form);
    expect(result).toMatchObject({ ok: true, registered: 2 });

    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.kind, row.status, row.error])).toEqual([
      ["url", "queued", null],
      ["pasted_text", "failed", "content_too_large"],
    ]);
    expect(rows[1]?.label).toBe("Summary");
    expect(rows[1]?.content).toBeNull();
    // Only the queued sibling gets a job — a born-failed row enqueues nothing.
    const payloads = await importJobPayloads();
    expect(payloads).toEqual([{ sourceId: rows[0]?.id }]);
  });

  it("records an unguardable URL as a failed row while drafting the sibling file without loss", async () => {
    const session = await candidateSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append("url", "http://169.254.169.254/latest");
    form.append("url", "https://example.com/ok");
    appendImportFiles(form, [resumeFile("resume.json", JSON_RESUME)]);
    const result = await runForm(session.cookie, form);
    expect(result).toMatchObject({ ok: true, registered: 3 });

    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.kind, row.status, row.error])).toEqual([
      ["url", "failed", "unfetchable_url"],
      ["url", "queued", null],
      ["file_json_resume", "drafted", null],
    ]);
    // A refused URL is no coordinate: the raw string survives only as the
    // label, never as a ref (a forged "imports/…" must not read as a key)…
    expect(rows[0]?.label).toBe("http://169.254.169.254/latest");
    expect(rows[0]?.ref).toBe("");
    // …and it seeds no registration-time link draft.
    expect(rows[0]?.draft).toBeNull();
    // Only the fetchable URL gets a job.
    const payloads = await importJobPayloads();
    expect(payloads).toEqual([{ sourceId: rows[1]?.id }]);

    // The review folds the survivors only: link draft from the queued URL,
    // entries from the drafted file.
    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(tray.review?.url).toMatchObject({
      draftValue: "https://example.com/ok",
      sourceIds: [rows[1]?.id],
    });
    expect(tray.review?.news.map((entry) => entry.section)).toEqual(["work"]);
    // The failed URL card offers no open target (empty ref = no coordinate).
    expect(tray.sources.find((source) => source.id === rows[0]?.id)?.url).toBeNull();
    expect(tray.sources.find((source) => source.id === rows[1]?.id)?.url).toBe(
      "https://example.com/ok",
    );
  });

  it("registers an unparseable JSON file as a failed invalid_json_resume row", async () => {
    const session = await candidateSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    appendImportFiles(form, [new File(["not json"], "resume.json", { type: "application/json" })]);
    const result = await runForm(session.cookie, form);
    expect(result).toMatchObject({ ok: true, registered: 1 });
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.kind, row.status, row.error])).toEqual([
      ["file_json_resume", "failed", "invalid_json_resume"],
    ]);
    expect(await importJobPayloads()).toHaveLength(0);
  });

  it("registers documents without S3 as failed unsupported_format rows (no synchronous parse path)", async () => {
    const session = await candidateSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    appendImportFiles(
      form,
      ["cv.pdf", "cv.docx", "cv.txt", "cv.md"].map(
        (name) => new File([new Uint8Array([1, 2, 3])], name),
      ),
    );
    const result = await runForm(session.cookie, form);
    expect(result).toMatchObject({ ok: true, registered: 4 });
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.status === "failed" && row.error === "unsupported_format")).toBe(
      true,
    );
    expect(await importJobPayloads()).toHaveLength(0);
  });

  it("keeps the batch-level gates whole-batch: empty and too_many still create zero rows", async () => {
    const session = await candidateSession();
    const empty = new FormData();
    empty.set("_action", "register-imports");
    expect(statusOf(await runForm(session.cookie, empty))).toBe(400);

    const over = new FormData();
    over.set("_action", "register-imports");
    for (let index = 0; index < 11; index += 1) {
      over.append("url", `https://example.com/${String(index)}`);
    }
    expect(statusOf(await runForm(session.cookie, over))).toBe(400);
    expect(await listImportSources(getDb(), session.personId)).toHaveLength(0);
    expect(await importJobPayloads()).toHaveLength(0);
  });

  it("keeps rows independent past registration: one row's failure never touches its drafted sibling", async () => {
    const session = await candidateSession();
    const form = new FormData();
    form.set("_action", "register-imports");
    form.append("url", "https://example.com/a");
    form.append("url", "https://example.com/b");
    await runForm(session.cookie, form);
    const [rowA, rowB] = await listImportSources(getDb(), session.personId);
    if (rowA === undefined || rowB === undefined) throw new Error("rows missing");

    // The worker settles them independently (the existing per-row contract).
    await markImportSourceFailed(getDb(), rowA.id, "fetch_failed");
    await markImportSourceDrafted(getDb(), rowB.id, {
      fragment: importFragmentSchema.parse({
        work: [{ name: "Gamma", position: "SRE", startDate: "2022-04-01" }],
      }),
      resolved: {},
    });

    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    const failed = tray.sources.find((source) => source.id === rowA.id);
    expect(failed).toMatchObject({ status: "failed", error: "fetch_failed" });
    const drafted = tray.sources.find((source) => source.id === rowB.id);
    expect(drafted?.status).toBe("drafted");
    expect(tray.review?.news.map((entry) => entry.section)).toContain("work");
  });
});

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

describe("registration reads one staged file at a time", () => {
  it("reads each of ten files only after the one before it is stored, and never one it fails", async () => {
    const session = await candidateSession();
    const events: string[] = [];
    const names = Array.from({ length: 10 }, (_, index) =>
      index % 2 === 0 ? `cv-${index}.pdf` : `cv-${index}.json`,
    );
    const files = names.map((name) => staged(name, new Uint8Array([0x7b, 0x7d]), 2, events));
    // Two of the ten fail their own verdict, on the counted size and on the format.
    files[3] = staged("cv-3.json", new Uint8Array([0x7b, 0x7d]), IMPORT_FILE_MAX_BYTES + 1, events);
    files[6] = staged("cv-6.exe", new Uint8Array([1]), 1, events);
    const result = await registerImports(
      session.personId,
      { urls: [], files },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          // The store takes its time: a read started early would land in between.
          await new Promise((resolve) => setTimeout(resolve, 2));
          events.push(`stored ${key.slice(key.lastIndexOf("/") + 1)}`);
          return { key };
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 10 });
    const kept = names.filter((_, index) => index !== 3 && index !== 6);
    expect(events).toEqual(kept.flatMap((name) => [`read ${name}`, `stored ${name}`]));
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => row.error)).toEqual(
      names.map((_, index) =>
        index === 3 ? "content_too_large" : index === 6 ? "unsupported_format" : null,
      ),
    );
  });

  it("fails only its own row when a file cannot be read back: siblings before and after register", async () => {
    const session = await candidateSession();
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const stored: string[] = [];
    const result = await registerImports(
      session.personId,
      {
        urls: [],
        files: [
          staged("first.pdf", bytes),
          {
            name: "second.pdf",
            size: bytes.byteLength,
            read: async () => {
              throw new Error("EIO: the spooled file could not be read");
            },
          },
          staged("third.pdf", bytes),
        ],
      },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          stored.push(key);
          return { key };
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 3 });
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.label, row.status, row.error])).toEqual([
      ["first.pdf", "queued", null],
      ["second.pdf", "failed", "upload_failed"],
      ["third.pdf", "queued", null],
    ]);
    // Every stored object has a row pointing at it.
    expect(stored).toEqual([rows[0]?.ref, rows[2]?.ref]);
  });

  it("fails a file whose reader hands over more than it counted, storing nothing of it", async () => {
    const session = await candidateSession();
    let stored = 0;
    const result = await registerImports(
      session.personId,
      {
        urls: [],
        files: [staged("resume.json", new Uint8Array(IMPORT_FILE_MAX_BYTES + 1), 2)],
      },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          stored += 1;
          return { key };
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 1 });
    expect(stored).toBe(0);
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.status, row.error])).toEqual([["failed", "content_too_large"]]);
  });
});

describe("a file that holds nothing is registered as failed and never stored", () => {
  it.each([
    ["with object storage", true],
    ["without object storage", false],
  ])(
    "an empty file, whatever its format, becomes a failed row with no original (%s); its sibling registers as before",
    async (_label, storage) => {
      const session = await candidateSession();
      const events: string[] = [];
      const stored: string[] = [];
      const resume = new TextEncoder().encode(JSON.stringify(JSON_RESUME));
      const result = await registerImports(
        session.personId,
        {
          urls: [],
          files: [
            staged("empty.pdf", new Uint8Array(0), 0, events),
            staged("empty.json", new Uint8Array(0), 0, events),
            staged("empty.txt", new Uint8Array(0), 0, events),
            staged("resume.json", resume, resume.byteLength, events),
          ],
        },
        {
          storageConfigured: () => storage,
          upload: async (key) => {
            stored.push(key);
            return { key };
          },
        },
      );
      expect(result).toMatchObject({ ok: true, registered: 4 });
      // No empty file was read; only the sibling was, and only it was stored.
      expect(events).toEqual(["read resume.json"]);
      expect(stored).toHaveLength(storage ? 1 : 0);
      const rows = await listImportSources(getDb(), session.personId);
      expect(rows.map((row) => [row.label, row.status, row.error])).toEqual([
        ["empty.pdf", "failed", "no_extractable_content"],
        ["empty.json", "failed", "no_extractable_content"],
        ["empty.txt", "failed", "no_extractable_content"],
        ["resume.json", storage ? "queued" : "drafted", null],
      ]);
      const empties = rows.slice(0, 3);
      expect(empties.every((row) => !row.ref.startsWith("imports/"))).toBe(true);
      expect(empties.map((row) => isDeliverableMaterial(row))).toEqual([false, false, false]);
      expect(empties.every((row) => row.thumbnailStatus === null)).toBe(true);
      // The only job is the sibling's, and only where its original was stored.
      expect(await importJobPayloads()).toHaveLength(storage ? 1 : 0);
    },
  );

  it("a file that counts a byte but reads back empty is failed the same way, storing nothing", async () => {
    const session = await candidateSession();
    let stored = 0;
    const result = await registerImports(
      session.personId,
      { urls: [], files: [staged("resume.pdf", new Uint8Array(0), 1)] },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          stored += 1;
          return { key };
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 1 });
    expect(stored).toBe(0);
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.status, row.error, isDeliverableMaterial(row)])).toEqual([
      ["failed", "no_extractable_content", false],
    ]);
    expect(await importJobPayloads()).toHaveLength(0);
  });
});

describe("register-imports PDF with configured object storage", () => {
  it("uploads the PDF as application/pdf and registers a file_document queued row", async () => {
    const session = await candidateSession();
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"
    const uploads: Array<{ key: string; contentType?: string; bodyLen: number }> = [];
    const result = await registerImports(
      session.personId,
      { urls: [], files: [staged("resume.pdf", bytes)] },
      {
        storageConfigured: () => true,
        upload: async (key, body, contentType) => {
          uploads.push({
            key,
            contentType,
            bodyLen: (body as Uint8Array).byteLength ?? 0,
          });
          return { key: `${key}-stored` };
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 1 });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.contentType).toBe("application/pdf");
    expect(uploads[0]?.bodyLen).toBe(bytes.byteLength);

    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.kind, row.status])).toEqual([["file_document", "queued"]]);
    // No draft: the worker grows it from the stored key.
    expect(rows[0]?.draft).toBeNull();
    expect(rows[0]?.ref).toBe(uploads[0]?.key.concat("-stored"));
  });

  it("uploads .docx/.txt/.md with their own content types, keys keeping the extension", async () => {
    const session = await candidateSession();
    const bytes = new Uint8Array([1, 2, 3]);
    const uploads: Array<{ key: string; contentType?: string }> = [];
    const result = await registerImports(
      session.personId,
      {
        urls: [],
        files: [
          staged("resume.docx", bytes),
          staged("resume.txt", bytes),
          staged("resume.md", bytes),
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
    expect(uploads.map((upload) => upload.key.slice(upload.key.lastIndexOf(".")))).toEqual([
      ".docx",
      ".txt",
      ".md",
    ]);
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.kind === "file_document" && row.status === "queued")).toBe(true);
  });

  it("registers an unlisted extension (.csv) as a failed unsupported_format row, uploading nothing", async () => {
    const session = await candidateSession();
    const result = await registerImports(
      session.personId,
      { urls: [], files: [staged("data.csv", new TextEncoder().encode("a,b"))] },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          throw new Error(`must not upload ${key}`);
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 1 });
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.status, row.error])).toEqual([["failed", "unsupported_format"]]);
  });

  it("registers a bad URL beside a good file: the file uploads and queues, the URL persists failed", async () => {
    const session = await candidateSession();
    const uploads: string[] = [];
    const result = await registerImports(
      session.personId,
      {
        urls: ["http://insecure.example.com/cv"],
        files: [staged("cv.pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))],
      },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          uploads.push(key);
          return { key };
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 2 });
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.kind, row.status, row.error])).toEqual([
      ["url", "failed", "unfetchable_url"],
      ["file_document", "queued", null],
    ]);
    // Every upload has a row pointing at it — no orphaned object.
    expect(uploads).toEqual([rows[1]?.ref]);
    // The result names the failed row for callers that must not act on it.
    if (!result.ok) throw new Error("expected ok");
    expect(result.failures).toEqual([{ id: rows[0]?.id, error: "unfetchable_url" }]);
    expect(result.ids).toEqual(rows.map((row) => row.id));
    // The failed URL row opens no thumbnail lane even with storage configured.
    expect(rows[0]?.thumbnailStatus).toBeNull();
    expect(rows[1]?.thumbnailStatus).toBe("queued");
  });

  it("a thrown upload fails ONLY its own row: siblings before and after still register", async () => {
    const session = await candidateSession();
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const result = await registerImports(
      session.personId,
      {
        urls: ["https://example.com/ok"],
        files: [
          staged("first.pdf", bytes),
          staged("second.pdf", bytes),
          staged("third.pdf", bytes),
        ],
      },
      {
        storageConfigured: () => true,
        upload: async (key) => {
          if (key.includes("second")) throw new Error("S3 hiccup");
          return { key };
        },
      },
    );
    expect(result).toMatchObject({ ok: true, registered: 4 });
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.map((row) => [row.kind, row.status, row.error])).toEqual([
      ["url", "queued", null],
      ["file_document", "queued", null],
      ["file_document", "failed", "upload_failed"],
      ["file_document", "queued", null],
    ]);
    // The failed row's ref names no stored object (the bytes never landed).
    expect(rows[2]?.ref).toBe("inline:second.pdf");
    if (!result.ok) throw new Error("expected ok");
    expect(result.failures).toEqual([{ id: rows[2]?.id, error: "upload_failed" }]);
    // Jobs enqueue for the queued rows only.
    const payloads = await importJobPayloads();
    expect(payloads.map((payload) => payload.sourceId)).toEqual([
      rows[0]?.id,
      rows[1]?.id,
      rows[3]?.id,
    ]);
  });
});

describe("legacy kind='lapras' rows", () => {
  it("renders a legacy LAPRAS row in the tray and lets its owner delete it", async () => {
    const session = await candidateSession();
    // Seed the row exactly as the removed registration path used to write it
    // (stored label "LAPRAS" — display is DB-driven, no locale key involved).
    const [row] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        {
          kind: "lapras",
          ref: "lapras",
          label: "LAPRAS",
          draft: {
            fragment: importFragmentSchema.parse({
              work: [{ name: "LAPRAS", position: "Engineer", startDate: "2019-04" }],
            }),
            resolved: {},
          },
        },
      ],
    });
    if (row === undefined) throw new Error("fixture");

    // (a) The loader projection keeps rendering the row.
    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(tray.sources.map((source) => [source.kind, source.label, source.status])).toEqual([
      ["lapras", "LAPRAS", "drafted"],
    ]);

    // (b) The owner deletes it through the unchanged delete verb.
    const result = await runIntent(session.cookie, {
      _action: "delete-import-source",
      sourceId: row.id,
    });
    expect(result).toMatchObject({ ok: true });
    expect(await listImportSources(getDb(), session.personId)).toHaveLength(0);
  });
});

describe("retry-import-source requeues only the owner's failed row", () => {
  async function seedFailedRow(session: { organizationId: string; personId: string }) {
    const [row] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [{ kind: "url", ref: "https://example.com/failed", label: "failed" }],
    });
    if (row === undefined) throw new Error("fixture");
    await t.db
      .update(profileImportSources)
      .set({ status: "failed", error: "extraction_unavailable" })
      .where(eq(profileImportSources.id, row.id));
    return row;
  }

  it("returns the row to queued with a fresh ids-only job; polling state resumes", async () => {
    const session = await candidateSession();
    const row = await seedFailedRow(session);
    const jobsBefore = (await importJobPayloads()).length;

    const result = await runIntent(session.cookie, {
      _action: "retry-import-source",
      sourceId: row.id,
    });
    expect(result).toMatchObject({ ok: true });

    const rows = await listImportSources(getDb(), session.personId);
    expect(rows[0]).toMatchObject({ id: row.id, status: "queued", error: null });
    const payloads = await importJobPayloads();
    expect(payloads).toHaveLength(jobsBefore + 1);
    expect(payloads.at(-1)).toEqual({ sourceId: row.id });

    // The tray reads as pending again, so the client's poll picks it back up.
    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(tray.hasPending).toBe(true);
  });

  it("400s another person's row and a missing row", async () => {
    const owner = await candidateSession();
    const stranger = await candidateSession();
    const row = await seedFailedRow(owner);

    const forged = await runIntent(stranger.cookie, {
      _action: "retry-import-source",
      sourceId: row.id,
    });
    expect(statusOf(forged)).toBe(400);
    const missing = await runIntent(owner.cookie, {
      _action: "retry-import-source",
      sourceId: randomUUID(),
    });
    expect(statusOf(missing)).toBe(400);
  });
});

describe("one review: apply and dismiss preserve hand-authored input", () => {
  const HAND_SUMMARY = "Manual achievement (must persist)";

  async function seedReviewFixture(session: { organizationId: string; personId: string }) {
    // Hand-entered current document (version 1) with a non-exposed field.
    const current: CandidateProfile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Candidate" },
      work: [
        {
          name: "Acme Inc.",
          position: "Engineer",
          startDate: "2020-04-01",
          summary: HAND_SUMMARY,
          provenance: "provided",
          team: "Platform",
        },
      ],
    };
    const existing = await getCandidateProfile(getDb(), session.personId);
    const saved = await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: current,
      expectedVersion: existing?.version ?? 0,
    });
    // One drafted source: a conflicting twin + a brand-new employer.
    const fragment = importFragmentSchema.parse({
      work: [
        {
          name: "Acme Inc.",
          position: "Senior Engineer",
          startDate: "2020-04",
          summary: "Imported achievement",
        },
        { name: "Gamma LLC", position: "Staff", startDate: "2024-01" },
      ],
    });
    const [source] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "LAPRAS", draft: { fragment, resolved: {} } },
      ],
    });
    if (source === undefined) throw new Error("fixture");
    const conflictEntry = fragment.work?.[0];
    const newEntry = fragment.work?.[1];
    if (conflictEntry === undefined || newEntry === undefined) throw new Error("fixture");
    return {
      version: saved.version,
      sourceId: source.id,
      conflictKey: importEntryKey("work", conflictEntry),
      newKey: importEntryKey("work", newEntry),
    };
  }

  it("imports complete new entries including hidden prose in all three additional sections", async () => {
    const session = await candidateSession();
    const fragment = importFragmentSchema.parse({
      publications: [
        {
          name: "Engineering blog",
          summary: "Imported summary",
          url: "https://example.com/post",
        },
      ],
      projects: [
        {
          name: "matchwire",
          description: "Imported description",
          url: "https://github.com/acme/matchwire",
        },
      ],
      volunteer: [
        { organization: "NPO", summary: "Imported summary", url: "https://example.com/npo" },
      ],
    });
    const [source] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "LAPRAS", draft: { fragment, resolved: {} } },
      ],
    });
    if (source === undefined) throw new Error("fixture");
    const entries = [
      ["publications", fragment.publications?.[0]],
      ["projects", fragment.projects?.[0]],
      ["volunteer", fragment.volunteer?.[0]],
    ] as const;
    const result = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify(
        entries.map(([section, entry]) => {
          if (entry === undefined) throw new Error("fixture");
          return {
            kind: "new",
            sourceId: source.id,
            entryKey: importEntryKey(section, entry as never),
          };
        }),
      ),
      expectedVersion: "1",
    });
    expect(result).toMatchObject({ ok: true, version: 4 });
    const resume = await resumeOf(session.personId);
    expect(resume.publications?.[0]).toMatchObject({
      name: "Engineering blog",
      summary: "Imported summary",
      url: "https://example.com/post",
    });
    expect(resume.projects?.[0]).toMatchObject({
      name: "matchwire",
      description: "Imported description",
      url: "https://github.com/acme/matchwire",
    });
    expect(resume.volunteer?.[0]).toMatchObject({
      organization: "NPO",
      summary: "Imported summary",
      url: "https://example.com/npo",
    });
  });

  it("preserves existing hidden prose when importing visible fields in the three additional sections", async () => {
    const session = await candidateSession();
    const current: CandidateProfile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Candidate" },
      projects: [
        {
          name: "matchwire",
          description: "Manual description",
          url: "https://example.com/current",
          provenance: "provided",
        },
      ],
    };
    const before = await getCandidateProfile(getDb(), session.personId);
    const saved = await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: current,
      expectedVersion: before?.version ?? 0,
    });
    const fragment = importFragmentSchema.parse({
      projects: [
        {
          name: "matchwire",
          description: "Imported description",
          url: "https://example.com/draft",
        },
      ],
    });
    const entry = fragment.projects?.[0];
    if (entry === undefined) throw new Error("fixture");
    const [source] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "LAPRAS", draft: { fragment, resolved: {} } },
      ],
    });
    if (source === undefined) throw new Error("fixture");
    const result = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        {
          kind: "conflict",
          sourceId: source.id,
          entryKey: importEntryKey("projects", entry),
          index: 0,
          takeFields: ["url"],
        },
      ]),
      expectedVersion: String(saved.version),
    });
    expect(result).toMatchObject({ ok: true, version: saved.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.projects?.[0]).toMatchObject({
      description: "Manual description",
      url: "https://example.com/draft",
    });
  });

  it("writes nothing when keeping current values and updates only the chosen field on acceptance", async () => {
    const session = await candidateSession();
    const fixture = await seedReviewFixture(session);

    // 1) Resolve the conflict with the default current value; only review state changes.
    const kept = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        {
          kind: "conflict",
          sourceId: fixture.sourceId,
          entryKey: fixture.conflictKey,
          index: 0,
          takeFields: [],
        },
      ]),
      expectedVersion: String(fixture.version),
    });
    expect(kept).toMatchObject({ ok: true, version: fixture.version }); // no bump
    const afterKept = await resumeOf(session.personId);
    expect(afterKept.work?.[0]?.summary).toBe(HAND_SUMMARY);
    expect(afterKept.work?.[0]?.position).toBe("Engineer");

    // Consumed: the conflict no longer appears in the review.
    const tray = await loadImportTray(session.personId, afterKept);
    expect(tray.review?.conflicts ?? []).toHaveLength(0);
    expect(tray.review?.news.map((entry) => entry.entryKey)).toEqual([fixture.newKey]);
  });

  it("taking the draft position keeps the hand summary and non-exposed fields", async () => {
    const session = await candidateSession();
    const fixture = await seedReviewFixture(session);
    const taken = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        {
          kind: "conflict",
          sourceId: fixture.sourceId,
          entryKey: fixture.conflictKey,
          index: 0,
          takeFields: ["position"],
        },
      ]),
      expectedVersion: String(fixture.version),
    });
    expect(taken).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    const entry = resume.work?.[0];
    expect(entry?.position).toBe("Senior Engineer"); // taken
    expect(entry?.summary).toBe(HAND_SUMMARY); // The hand-authored value survives.
    expect((entry as { team?: string }).team).toBe("Platform"); // non-exposed carryover
  });

  it("applies a new entry at the tail and dismiss consumes without writing", async () => {
    const session = await candidateSession();
    const fixture = await seedReviewFixture(session);

    const applied = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        { kind: "new", sourceId: fixture.sourceId, entryKey: fixture.newKey },
      ]),
      expectedVersion: String(fixture.version),
    });
    expect(applied).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.work?.map((entry) => entry.name)).toEqual(["Acme Inc.", "Gamma LLC"]);

    const dismissed = await runIntent(session.cookie, {
      _action: "dismiss-import-entries",
      items: JSON.stringify([{ sourceId: fixture.sourceId, entryKeys: [fixture.conflictKey] }]),
    });
    expect(dismissed).toMatchObject({ ok: true });
    const after = await resumeOf(session.personId);
    expect(after.work?.[0]?.summary).toBe(HAND_SUMMARY); // untouched by construction
    const tray = await loadImportTray(session.personId, after);
    expect(tray.review).toBeNull(); // Every review item has been consumed.
    expect(tray.sources[0]?.resolvedCount).toBe(2);
  });

  it("applies one request spanning two sections and two sources, records consumption per source and returns {ok,version}", async () => {
    const session = await candidateSession();
    const existing = await getCandidateProfile(getDb(), session.personId);
    const saved = await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } },
      expectedVersion: existing?.version ?? 0,
    });
    const fragmentA = importFragmentSchema.parse({
      work: [{ name: "Alpha Ltd.", position: "SRE", startDate: "2023-02" }],
      skills: [{ name: "Go" }],
    });
    const fragmentB = importFragmentSchema.parse({
      work: [{ name: "Beta Inc", position: "PM", startDate: "2021-06" }],
      skills: [{ name: "Rust" }],
    });
    const [sourceA, sourceB] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        {
          kind: "url",
          ref: "https://a.example.com",
          label: "a",
          draft: { fragment: fragmentA, resolved: {} },
        },
        {
          kind: "url",
          ref: "https://b.example.com",
          label: "b",
          draft: { fragment: fragmentB, resolved: {} },
        },
      ],
    });
    const workA = fragmentA.work?.[0];
    const skillA = fragmentA.skills?.[0];
    const workB = fragmentB.work?.[0];
    const skillB = fragmentB.skills?.[0];
    if (
      sourceA === undefined ||
      sourceB === undefined ||
      workA === undefined ||
      skillA === undefined ||
      workB === undefined ||
      skillB === undefined
    ) {
      throw new Error("fixture");
    }

    // ONE page-top bulk request: four news items across two sections × two sources.
    const outcome = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        { kind: "new", sourceId: sourceA.id, entryKey: importEntryKey("work", workA) },
        { kind: "new", sourceId: sourceA.id, entryKey: importEntryKey("skills", skillA) },
        { kind: "new", sourceId: sourceB.id, entryKey: importEntryKey("work", workB) },
        { kind: "new", sourceId: sourceB.id, entryKey: importEntryKey("skills", skillB) },
      ]),
      expectedVersion: String(saved.version),
    });
    expect(outcome).toMatchObject({ ok: true, version: saved.version + 4 });

    const resume = await resumeOf(session.personId);
    expect(resume.work?.map((entry) => entry.name)).toEqual(["Alpha Ltd.", "Beta Inc"]);
    expect(resume.skills?.map((entry) => entry.name)).toEqual(["Go", "Rust"]);

    // Consumption is bookkept per source and the review is fully drained.
    const tray = await loadImportTray(session.personId, resume);
    expect(tray.review).toBeNull();
    expect(tray.sources.map((source) => source.resolvedCount)).toEqual([2, 2]);
  });

  it("409s a stale-review conflict apply when the indexed entry is no longer the same entity", async () => {
    const session = await candidateSession();
    const fixture = await seedReviewFixture(session);
    // The document shifts AFTER the review was rendered: a new employer is
    // INSERTED at index 0 (another tab / an agent write), so the review's
    // index now points at a stranger.
    const record = await getCandidateProfile(getDb(), session.personId);
    if (record === null) throw new Error("fixture");
    const shifted = {
      ...record.resume,
      work: [
        { name: "Interrupting Ltd.", position: "PM", provenance: "provided" as const },
        ...(record.resume.work ?? []),
      ],
    };
    await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: shifted,
      expectedVersion: record.version,
    });

    const result = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        {
          kind: "conflict",
          sourceId: fixture.sourceId,
          entryKey: fixture.conflictKey,
          index: 0, // stale: now the interloper, not Acme
          takeFields: ["position"],
        },
      ]),
      expectedVersion: String(fixture.version),
    });
    expect(statusOf(result)).toBe(409);
    const resume = await resumeOf(session.personId);
    expect(resume.work?.[0]?.position).toBe("PM"); // the stranger is untouched
    expect(resume.work?.[1]?.summary).toBe(HAND_SUMMARY);
  });

  it("400s a forged items shape with zero writes", async () => {
    const session = await candidateSession();
    const fixture = await seedReviewFixture(session);
    const result = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([{ kind: "conflict", sourceId: fixture.sourceId }]),
      expectedVersion: String(fixture.version),
    });
    expect(statusOf(result)).toBe(400);
    const resume = await resumeOf(session.personId);
    expect(resume.work?.[0]?.summary).toBe(HAND_SUMMARY);
  });

  it("returns translated fieldErrors without raw English on contract violations", async () => {
    const session = await candidateSession();
    // A draft stored BEFORE the contract required this key (drafts are
    // schema-parsed at today's write chokes, so seed the legacy row directly):
    // applying it must surface the choke's refusal as translated field copy.
    const legacyEntry = { name: "Legacy Co." };
    const [row] = await t.db
      .insert(profileImportSources)
      .values({
        personId: session.personId,
        kind: "lapras",
        ref: "lapras",
        label: "LEGACY",
        status: "drafted",
        draft: { fragment: { work: [legacyEntry] }, resolved: {} } as never,
      })
      .returning({ id: profileImportSources.id });
    if (row === undefined) throw new Error("fixture");

    const result = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        { kind: "new", sourceId: row.id, entryKey: importEntryKey("work", legacyEntry as never) },
      ]),
      expectedVersion: "1",
    });
    expect(statusOf(result)).toBe(400);
    expect((result as { data: unknown }).data).toEqual({
      fieldErrors: [{ path: "work.0.position", message: enProfile.editor.error.required }],
    });
    expect(JSON.stringify((result as { data: unknown }).data)).not.toContain("Invalid");
    const resume = await resumeOf(session.personId);
    expect(resume.work ?? []).toHaveLength(0); // zero writes
  });
});

describe("multi-source review, selection and combined consumption", () => {
  /** Two drafted url-kind sources; returns rows in creation order. */
  async function seedTwoDraftedSources(
    session: { personId: string },
    fragments: [Record<string, unknown>, Record<string, unknown>],
  ) {
    const sources = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        {
          kind: "url",
          ref: "https://a.example.com",
          label: "a.json",
          draft: { fragment: importFragmentSchema.parse(fragments[0]), resolved: {} },
        },
        {
          kind: "url",
          ref: "https://b.example.com",
          label: "b.json",
          draft: { fragment: importFragmentSchema.parse(fragments[1]), resolved: {} },
        },
      ],
    });
    const record = await getCandidateProfile(getDb(), session.personId);
    if (record === null || sources.length !== 2) throw new Error("fixture");
    return { sources, version: record.version };
  }

  async function resolvedRowsOf(personId: string) {
    const rows = await listImportSources(getDb(), personId);
    return new Map(rows.map((row) => [row.id, row.draft?.resolved ?? {}]));
  }

  it("writes the selected summary from one card for two differing sources with the same key and consumes both", async () => {
    const session = await candidateSession();
    await seedName(session);
    const claim = { name: "Gamma LLC", position: "Staff", startDate: "2024-01" };
    const fixture = await seedTwoDraftedSources(session, [
      { work: [{ ...claim, summary: "Achievement A" }] },
      { work: [{ ...claim, summary: "Achievement B" }] },
    ]);
    const key = importEntryKey("work", claim as never);

    // ONE card with both holders and both values as attributed options.
    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(tray.review?.news).toHaveLength(1);
    const card = tray.review?.news[0];
    if (card === undefined) throw new Error("card missing");
    expect(card.holders.map((holder) => holder.sourceId)).toEqual(
      fixture.sources.map((source) => source.id).sort(),
    );
    const variant = card.variantFields.find((field) => field.field === "summary");
    expect(variant?.options.map((option) => option.value).sort()).toEqual([
      "Achievement A",
      "Achievement B",
    ]);

    // Apply, picking the NON-default option — the value travels by reference.
    const chosen = variant?.options[1];
    if (chosen === undefined) throw new Error("option missing");
    const outcome = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        {
          kind: "new",
          sourceId: card.sourceId,
          entryKey: key,
          picks: [{ field: "summary", sourceId: chosen.sourceId, entryKey: chosen.entryKey }],
        },
      ]),
      expectedVersion: String(fixture.version),
    });
    expect(outcome).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.work?.[0]?.summary).toBe(chosen.value);

    // BOTH holders consumed — the sibling source never resurfaces the claim.
    const resolved = await resolvedRowsOf(session.personId);
    for (const source of fixture.sources) {
      expect(resolved.get(source.id)?.[key]).toBe("applied");
    }
    expect((await loadImportTray(session.personId, resume)).review).toBeNull();
  });

  it("consumes every holder of the same key on an edited upsert-entry", async () => {
    const session = await candidateSession();
    await seedName(session);
    const claim = { name: "Gamma LLC", position: "Staff", startDate: "2024-01" };
    const fixture = await seedTwoDraftedSources(session, [
      { work: [{ ...claim, summary: "Achievement A" }] },
      { work: [{ ...claim, summary: "Achievement B" }] },
    ]);
    const key = importEntryKey("work", claim as never);

    const result = await runIntent(session.cookie, {
      _action: "upsert-entry",
      section: "work",
      index: "0",
      entry: JSON.stringify({ ...claim, summary: "Edited achievement" }),
      expectedVersion: String(fixture.version),
      importSourceId: fixture.sources[0]?.id ?? "",
      importEntryKey: key,
    });
    expect(result).toMatchObject({ ok: true });
    const resolved = await resolvedRowsOf(session.personId);
    for (const source of fixture.sources) {
      expect(resolved.get(source.id)?.[key]).toBe("applied");
    }
    const resume = await resumeOf(session.personId);
    expect((await loadImportTray(session.personId, resume)).review).toBeNull();
  });

  it("combines two conflicts for the same current entry, writes only the chosen value and consumes both keys", async () => {
    const session = await candidateSession();
    const existing = await getCandidateProfile(getDb(), session.personId);
    const saved = await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate" },
        work: [
          {
            name: "Acme Inc.",
            position: "Engineer",
            startDate: "2020-04-01",
            summary: "Manually entered achievement",
            provenance: "provided",
          },
        ],
      },
      expectedVersion: existing?.version ?? 0,
    });
    await seedTwoDraftedSources(session, [
      { work: [{ name: "Acme Inc.", position: "Senior Engineer", startDate: "2020-04" }] },
      { work: [{ name: "Acme Inc.", position: "Principal Engineer", startDate: "2020-04" }] },
    ]);

    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(tray.review?.conflicts).toHaveLength(1);
    const card = tray.review?.conflicts[0];
    if (card === undefined) throw new Error("card missing");
    expect(card.index).toBe(0);
    expect(card.holders).toHaveLength(2);
    const positionField = card.fields.find((field) => field.field === "position");
    expect(positionField?.currentValue).toBe("Engineer");
    expect(positionField?.options.map((option) => option.value).sort()).toEqual([
      "Principal Engineer",
      "Senior Engineer",
    ]);

    // Pick the SIBLING holder's value (not the card representative's).
    const sibling = positionField?.options.find(
      (option) => option.sourceId !== card.sourceId || option.entryKey !== card.entryKey,
    );
    if (sibling === undefined) throw new Error("sibling option missing");
    const outcome = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        {
          kind: "conflict",
          sourceId: card.sourceId,
          entryKey: card.entryKey,
          index: 0,
          takeFields: [],
          picks: [{ field: "position", sourceId: sibling.sourceId, entryKey: sibling.entryKey }],
        },
      ]),
      expectedVersion: String(saved.version),
    });
    expect(outcome).toMatchObject({ ok: true, version: saved.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.work?.[0]?.position).toBe(sibling.value);
    expect(resume.work?.[0]?.summary).toBe("Manually entered achievement"); // hand input intact

    // The apply consumed EVERY holder of the card, each under its own key.
    const resolved = await resolvedRowsOf(session.personId);
    for (const holder of card.holders) {
      expect(resolved.get(holder.sourceId)?.[holder.entryKey]).toBe("applied");
    }
    expect((await loadImportTray(session.personId, resume)).review).toBeNull();
  });

  it("returns 400 without writing or consuming for a pick outside the offered sources", async () => {
    const session = await candidateSession();
    await seedName(session);
    const claim = { name: "Gamma LLC", position: "Staff", startDate: "2024-01" };
    const fixture = await seedTwoDraftedSources(session, [
      { work: [{ ...claim, summary: "Achievement A" }] },
      { work: [{ ...claim, summary: "Achievement B" }] },
    ]);
    const key = importEntryKey("work", claim as never);
    const before = await resumeOf(session.personId);

    const forged = await runIntent(session.cookie, {
      _action: "apply-import-entries",
      items: JSON.stringify([
        {
          kind: "new",
          sourceId: fixture.sources[0]?.id,
          entryKey: key,
          picks: [{ field: "summary", sourceId: randomUUID(), entryKey: key }],
        },
      ]),
      expectedVersion: String(fixture.version),
    });
    expect(statusOf(forged)).toBe(400);
    expect(await resumeOf(session.personId)).toEqual(before);
    const resolved = await resolvedRowsOf(session.personId);
    for (const source of fixture.sources) {
      expect(resolved.get(source.id)?.[key]).toBeUndefined();
    }
  });

  it("writes only the selected basics summary and rejects a forged sourceId with 400", async () => {
    const session = await candidateSession();
    await seedName(session);
    const fixture = await seedTwoDraftedSources(session, [
      { basics: { summary: "Introduction A" } },
      { basics: { summary: "Introduction B" } },
    ]);

    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    const values = tray.review?.summary?.values;
    expect(values?.map((value) => value.value).sort()).toEqual([
      "Introduction A",
      "Introduction B",
    ]);
    const chosen = values?.[1];
    if (chosen === undefined) throw new Error("value missing");

    // A sourceId outside the presented options refuses before any write.
    const forged = await runIntent(session.cookie, {
      _action: "apply-import-summary",
      expectedVersion: String(fixture.version),
      sourceId: randomUUID(),
    });
    expect(statusOf(forged)).toBe(400);

    const outcome = await runIntent(session.cookie, {
      _action: "apply-import-summary",
      expectedVersion: String(fixture.version),
      sourceId: chosen.sourceId,
    });
    expect(outcome).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.summary).toBe(chosen.value);
    // Every holder consumed, whichever value was chosen.
    const resolved = await resolvedRowsOf(session.personId);
    for (const source of fixture.sources) {
      expect(resolved.get(source.id)?.[IMPORT_SUMMARY_ENTRY_KEY]).toBe("applied");
    }
    expect((await loadImportTray(session.personId, resume)).review).toBeNull();
  });
});

describe("summary draft: apply / dismiss / edit-then-apply", () => {
  const DRAFT_TEXT = "Five years of backend work in payments.";

  /** Two drafted sources both holding a summary draft; the current summary is blank. */
  async function seedSummaryFixture(session: { organizationId: string; personId: string }) {
    const fragment = importFragmentSchema.parse({ basics: { summary: DRAFT_TEXT } });
    const sibling = importFragmentSchema.parse({ basics: { summary: DRAFT_TEXT } });
    const sources = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "cv.pdf", draft: { fragment, resolved: {} } },
        {
          kind: "lapras",
          ref: "lapras-2",
          label: "old.pdf",
          draft: { fragment: sibling, resolved: {} },
        },
      ],
    });
    const record = await getCandidateProfile(getDb(), session.personId);
    if (record === null) throw new Error("profile missing");
    expect((record.resume.basics.summary ?? "").trim()).toBe("");
    // The order of sources on the card is independent of upload time.
    return { sourceIds: sources.map((source) => source.id).sort(), version: record.version };
  }

  async function resolvedOf(session: { organizationId: string; personId: string }) {
    const rows = await listImportSources(getDb(), session.personId);
    return rows.map((row) => row.draft?.resolved[IMPORT_SUMMARY_ENTRY_KEY]);
  }

  it("applies basics.summary from stored drafts and consumes every holding source", async () => {
    const session = await candidateSession();
    await seedName(session);
    const fixture = await seedSummaryFixture(session);

    // The card stands and counts into the banner numbers.
    const before = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(before.review?.summary?.draftValue).toBe(DRAFT_TEXT);
    expect(before.review?.summary?.sourceIds).toEqual(fixture.sourceIds);
    expect(before.reviewCounts).toEqual({ drafts: 1, conflicts: 0 });

    const result = await runIntent(session.cookie, {
      _action: "apply-import-summary",
      expectedVersion: String(fixture.version),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.summary).toBe(DRAFT_TEXT);
    // BOTH holders consumed — no sibling source resurfaces the card.
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
    const after = await loadImportTray(session.personId, resume);
    expect(after.review).toBeNull();
  });

  it("applies without a name to an unnamed profile, consumes all holders and removes the card", async () => {
    const session = await candidateSession();
    const fixture = await seedSummaryFixture(session);
    const result = await runIntent(session.cookie, {
      _action: "apply-import-summary",
      expectedVersion: String(fixture.version),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.summary).toBe(DRAFT_TEXT);
    expect(resume.basics.name).toBeUndefined();
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
    const after = await loadImportTray(session.personId, resume);
    expect(after.review).toBeNull();
  });

  it("applies the same draft after entering a name", async () => {
    // Entering the name through update-basics first changes nothing about
    // the apply: the rebuilt basics carries the stored name back, so the
    // very same apply succeeds and consumes the holders.
    const session = await candidateSession();
    const fixture = await seedSummaryFixture(session);
    const named = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate" }),
      expectedVersion: String(fixture.version),
    });
    expect(named).toMatchObject({ ok: true, version: fixture.version + 1 });
    const result = await runIntent(session.cookie, {
      _action: "apply-import-summary",
      expectedVersion: String(fixture.version + 1),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 2 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.summary).toBe(DRAFT_TEXT);
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
  });

  it("dismisses every holder without touching the document", async () => {
    const session = await candidateSession();
    const fixture = await seedSummaryFixture(session);
    const result = await runIntent(session.cookie, {
      _action: "dismiss-import-entries",
      items: JSON.stringify(
        fixture.sourceIds.map((sourceId) => ({
          sourceId,
          entryKeys: [IMPORT_SUMMARY_ENTRY_KEY],
        })),
      ),
    });
    expect(result).toMatchObject({ ok: true });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.summary).toBeUndefined(); // untouched by construction
    expect(await resolvedOf(session)).toEqual(["dismissed", "dismissed"]);
    const after = await loadImportTray(session.personId, resume);
    expect(after.review).toBeNull();
  });

  it("saves the edited summary via update-basics with importSummarySourceIds and records application", async () => {
    const session = await candidateSession();
    const fixture = await seedSummaryFixture(session);
    const edited = "Edited introduction.";
    const result = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", summary: edited }),
      expectedVersion: String(fixture.version),
      importSummarySourceIds: JSON.stringify(fixture.sourceIds),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.summary).toBe(edited);
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
  });

  it("keeps the card and consumes nothing when the edited summary is cleared", async () => {
    const session = await candidateSession();
    const fixture = await seedSummaryFixture(session);
    const result = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", summary: "  " }),
      expectedVersion: String(fixture.version),
      importSummarySourceIds: JSON.stringify(fixture.sourceIds),
    });
    expect(result).toMatchObject({ ok: true });
    expect(await resolvedOf(session)).toEqual([undefined, undefined]);
    const after = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(after.review?.summary?.draftValue).toBe(DRAFT_TEXT);
  });

  it("no standing card (current summary already filled) → apply refuses as invalid", async () => {
    const session = await candidateSession();
    const fixture = await seedSummaryFixture(session);
    const filled = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", summary: "Manual introduction" }),
      expectedVersion: String(fixture.version),
    });
    expect(filled).toMatchObject({ ok: true });
    const result = await runIntent(session.cookie, {
      _action: "apply-import-summary",
      expectedVersion: String(fixture.version + 1),
    });
    expect(statusOf(result)).toBe(400);
    // Hand-written text survives; nothing was consumed.
    const resume = await resumeOf(session.personId);
    expect(resume.basics.summary).toBe("Manual introduction");
    expect(await resolvedOf(session)).toEqual([undefined, undefined]);
  });
});

describe("headline (label) draft: apply / dismiss / edit-then-apply", () => {
  const DRAFT_LABEL = "Lead Payments Engineer";

  /** Two drafted sources both holding a label draft; the current headline is unset. */
  async function seedLabelFixture(session: { organizationId: string; personId: string }) {
    const fragment = importFragmentSchema.parse({ basics: { label: DRAFT_LABEL } });
    const sibling = importFragmentSchema.parse({ basics: { label: DRAFT_LABEL } });
    const sources = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "cv.pdf", draft: { fragment, resolved: {} } },
        {
          kind: "lapras",
          ref: "lapras-2",
          label: "old.pdf",
          draft: { fragment: sibling, resolved: {} },
        },
      ],
    });
    const record = await getCandidateProfile(getDb(), session.personId);
    if (record === null) throw new Error("profile missing");
    expect((record.resume.basics.label ?? "").trim()).toBe("");
    // The order of sources on the card is independent of upload time.
    return { sourceIds: sources.map((source) => source.id).sort(), version: record.version };
  }

  async function resolvedOf(session: { organizationId: string; personId: string }) {
    const rows = await listImportSources(getDb(), session.personId);
    return rows.map((row) => row.draft?.resolved[IMPORT_LABEL_ENTRY_KEY]);
  }

  it("applies basics.label from stored drafts and consumes every holding source", async () => {
    const session = await candidateSession();
    await seedName(session);
    const fixture = await seedLabelFixture(session);

    const before = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(before.review?.label?.draftValue).toBe(DRAFT_LABEL);
    expect(before.review?.label?.sourceIds).toEqual(fixture.sourceIds);
    expect(before.reviewCounts).toEqual({ drafts: 1, conflicts: 0 });

    const result = await runIntent(session.cookie, {
      _action: "apply-import-label",
      expectedVersion: String(fixture.version),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.label).toBe(DRAFT_LABEL);
    // BOTH holders consumed — no sibling source resurfaces the card.
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
    const after = await loadImportTray(session.personId, resume);
    expect(after.review).toBeNull();
  });

  it("saves the edited label via update-basics with importLabelSourceIds and records application", async () => {
    const session = await candidateSession();
    const fixture = await seedLabelFixture(session);
    const edited = "Edited headline";
    const result = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", label: edited }),
      expectedVersion: String(fixture.version),
      importLabelSourceIds: JSON.stringify(fixture.sourceIds),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.label).toBe(edited);
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
  });

  it("keeps the card and consumes nothing when the edited summary is cleared", async () => {
    const session = await candidateSession();
    const fixture = await seedLabelFixture(session);
    const result = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", label: "  " }),
      expectedVersion: String(fixture.version),
      importLabelSourceIds: JSON.stringify(fixture.sourceIds),
    });
    expect(result).toMatchObject({ ok: true });
    expect(await resolvedOf(session)).toEqual([undefined, undefined]);
    const after = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(after.review?.label?.draftValue).toBe(DRAFT_LABEL);
  });

  it("no standing card (every draft equals the current headline) → apply refuses as invalid", async () => {
    const session = await candidateSession();
    const fragment = importFragmentSchema.parse({ basics: { label: DRAFT_LABEL } });
    await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "cv.pdf", draft: { fragment, resolved: {} } },
      ],
    });
    const record = await getCandidateProfile(getDb(), session.personId);
    if (record === null) throw new Error("profile missing");
    // Hand-fill the same headline the draft carries — the card loses its offer.
    const filled = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", label: DRAFT_LABEL }),
      expectedVersion: String(record.version),
    });
    expect(filled).toMatchObject({ ok: true });
    const result = await runIntent(session.cookie, {
      _action: "apply-import-label",
      expectedVersion: String(record.version + 1),
    });
    expect(statusOf(result)).toBe(400);
    expect(await resolvedOf(session)).toEqual([undefined]);
  });
});

describe("name draft: apply / dismiss / edit-then-apply + auth sync", () => {
  const DRAFT_NAME = "Hana   Import";
  const SAVED_NAME = "Hana Import";

  async function seedNameFixture(session: { organizationId: string; personId: string }) {
    const fragment = importFragmentSchema.parse({ basics: { name: DRAFT_NAME } });
    const sibling = importFragmentSchema.parse({ basics: { name: DRAFT_NAME } });
    const sources = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "cv.pdf", draft: { fragment, resolved: {} } },
        {
          kind: "lapras",
          ref: "lapras-2",
          label: "old.pdf",
          draft: { fragment: sibling, resolved: {} },
        },
      ],
    });
    const record = await getCandidateProfile(getDb(), session.personId);
    if (record === null) throw new Error("profile missing");
    expect((record.resume.basics.name ?? "").trim()).toBe("");
    // The order of sources on the card is independent of upload time.
    return { sourceIds: sources.map((source) => source.id).sort(), version: record.version };
  }

  async function resolvedOf(session: { organizationId: string; personId: string }) {
    const rows = await listImportSources(getDb(), session.personId);
    return rows.map((row) => row.draft?.resolved[IMPORT_NAME_ENTRY_KEY]);
  }

  const authNameOf = async (personId: string): Promise<string | undefined> => {
    const [row] = await t.db
      .select({ name: candidateAuthUsers.name })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, personId));
    return row?.name;
  };

  const personNameOf = async (personId: string): Promise<string | undefined> => {
    const [row] = await t.db
      .select({ name: persons.name })
      .from(persons)
      .where(eq(persons.id, personId));
    return row?.name;
  };

  it("applies basics.name from stored drafts, consumes every holder and syncs persons.name and auth user.name", async () => {
    const session = await candidateSession();
    const fixture = await seedNameFixture(session);

    // The card stands and counts into the banner numbers.
    const before = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(before.review?.name?.draftValue).toBe(DRAFT_NAME);
    expect(before.review?.name?.sourceIds).toEqual(fixture.sourceIds);
    expect(before.reviewCounts).toEqual({ drafts: 1, conflicts: 0 });
    expect(await authNameOf(session.personId)).toBe("");

    const result = await runIntent(session.cookie, {
      _action: "apply-import-name",
      expectedVersion: String(fixture.version),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.name).toBe(SAVED_NAME);
    // BOTH holders consumed — no sibling source resurfaces the card.
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
    expect(await personNameOf(session.personId)).toBe(SAVED_NAME);
    // …and the route action fired the auth user.name one-way sync.
    expect(await authNameOf(session.personId)).toBe(SAVED_NAME);
    const after = await loadImportTray(session.personId, resume);
    expect(after.review).toBeNull();
  });

  it("returns success even when best-effort updateUser sync throws", async () => {
    const session = await candidateSession();
    const fixture = await seedNameFixture(session);
    const updateUserSpy = vi
      .spyOn(getCandidateAuth().api, "updateUser")
      .mockRejectedValueOnce(new Error("auth is down"));
    const result = await runIntent(session.cookie, {
      _action: "apply-import-name",
      expectedVersion: String(fixture.version),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    // The profile write committed; only the bookkeeping copy stayed behind.
    expect((await resumeOf(session.personId)).basics.name).toBe(SAVED_NAME);
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
    expect(await authNameOf(session.personId)).toBe("");
    updateUserSpy.mockRestore();
  });

  it("saves the edited name via update-basics with importNameSourceIds, records application and syncs auth", async () => {
    const session = await candidateSession();
    const fixture = await seedNameFixture(session);
    const edited = "Hana Edited";
    const result = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: edited }),
      expectedVersion: String(fixture.version),
      importNameSourceIds: JSON.stringify(fixture.sourceIds),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.name).toBe(edited);
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
    expect(await authNameOf(session.personId)).toBe(edited);
  });

  it("saves a blank name edit without consuming holders or removing the card", async () => {
    // The person has no stored name, so the nameless basics save lands
    // (nothing to erase); the name draft was not written, so the bookkeeping
    // stays honest: nothing consumed, the card stands.
    const session = await candidateSession();
    const fixture = await seedNameFixture(session);
    const result = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ summary: "Only an introduction." }),
      expectedVersion: String(fixture.version),
      importNameSourceIds: JSON.stringify(fixture.sourceIds),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.summary).toBe("Only an introduction.");
    expect(resume.basics.name).toBeUndefined();
    expect(await resolvedOf(session)).toEqual([undefined, undefined]);
    const after = await loadImportTray(session.personId, resume);
    expect(after.review?.name?.draftValue).toBe(DRAFT_NAME);
  });

  it("no standing card (current name already filled) → apply refuses as invalid", async () => {
    const session = await candidateSession();
    const fixture = await seedNameFixture(session);
    const filled = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Manual" }),
      expectedVersion: String(fixture.version),
    });
    expect(filled).toMatchObject({ ok: true });
    const result = await runIntent(session.cookie, {
      _action: "apply-import-name",
      expectedVersion: String(fixture.version + 1),
    });
    expect(statusOf(result)).toBe(400);
    // Hand-written identity survives; nothing was consumed.
    const resume = await resumeOf(session.personId);
    expect(resume.basics.name).toBe("Taro Manual");
    expect(await resolvedOf(session)).toEqual([undefined, undefined]);
  });
});

describe("link (url) draft: apply / dismiss", () => {
  const DRAFT_URL = "https://hanako.example.com/";
  const KEPT_PROFILE = { network: "web", url: "https://kept.example.com/" };
  const LOCATION = { countryCode: "JP", region: "JP-13" };

  /**
   * Two drafted sources both holding a url draft; the current profile keeps a
   * location and one links-section row but no `basics.url` (the fill-the-blank
   * target), so the apply must overlay the url while both survive.
   */
  async function seedUrlFixture(session: { organizationId: string; personId: string }) {
    const existing = await getCandidateProfile(getDb(), session.personId);
    const saved = await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate", location: LOCATION, profiles: [KEPT_PROFILE] },
      },
      expectedVersion: existing?.version ?? 0,
    });
    const fragment = importFragmentSchema.parse({ basics: { url: DRAFT_URL } });
    const sibling = importFragmentSchema.parse({ basics: { url: DRAFT_URL } });
    const sources = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "cv.pdf", draft: { fragment, resolved: {} } },
        {
          kind: "lapras",
          ref: "lapras-2",
          label: "old.pdf",
          draft: { fragment: sibling, resolved: {} },
        },
      ],
    });
    // The order of sources on the card is independent of upload time.
    return { sourceIds: sources.map((source) => source.id).sort(), version: saved.version };
  }

  async function resolvedOf(session: { organizationId: string; personId: string }) {
    const rows = await listImportSources(getDb(), session.personId);
    return rows.map((row) => row.draft?.resolved[IMPORT_URL_ENTRY_KEY]);
  }

  it("applies basics.url from stored drafts, consumes every holder and preserves location and profiles", async () => {
    const session = await candidateSession();
    const fixture = await seedUrlFixture(session);

    // The card stands and counts into the banner numbers.
    const before = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(before.review?.url?.draftValue).toBe(DRAFT_URL);
    expect(before.review?.url?.sourceIds).toEqual(fixture.sourceIds);
    expect(before.reviewCounts).toEqual({ drafts: 1, conflicts: 0 });

    const result = await runIntent(session.cookie, {
      _action: "apply-import-url",
      expectedVersion: String(fixture.version),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    expect(resume.basics.url).toBe(DRAFT_URL);
    // The overlay spread preserved every sibling basics field.
    expect(resume.basics.location).toEqual(LOCATION);
    expect(resume.basics.profiles).toEqual([KEPT_PROFILE]);
    // BOTH holders consumed — no sibling source resurfaces the card.
    expect(await resolvedOf(session)).toEqual(["applied", "applied"]);
    const after = await loadImportTray(session.personId, resume);
    expect(after.review).toBeNull();
    expect(after.reviewCounts).toEqual({ drafts: 0, conflicts: 0 });
  });

  it("no standing card (current url already filled) → apply refuses as invalid", async () => {
    const session = await candidateSession();
    const fixture = await seedUrlFixture(session);
    const filled = await runIntent(session.cookie, {
      _action: "update-basics",
      basics: JSON.stringify({ name: "Taro Candidate", url: "https://taro.example.com/" }),
      expectedVersion: String(fixture.version),
    });
    expect(filled).toMatchObject({ ok: true });
    const result = await runIntent(session.cookie, {
      _action: "apply-import-url",
      expectedVersion: String(fixture.version + 1),
    });
    expect(statusOf(result)).toBe(400);
    // The hand-set homepage survives; nothing was consumed.
    const resume = await resumeOf(session.personId);
    expect(resume.basics.url).toBe("https://taro.example.com/");
    expect(await resolvedOf(session)).toEqual([undefined, undefined]);
  });
});

describe("basics.profiles link drafts, apply-import-link and unclassified location", () => {
  const LINK_KEY = "basics:profiles:https://github.com/hanako";
  const KEPT_PROFILE = { network: "web", url: "https://kept.example.com/" };

  /**
   * Two drafted sources hold the same profiles link in different raw
   * spellings (they fold to ONE normalized card); one also drafts the kept
   * URL (never proposed) and a location (the unclassified card).
   */
  async function seedLinkFixture(session: { organizationId: string; personId: string }) {
    const existing = await getCandidateProfile(getDb(), session.personId);
    const saved = await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate", profiles: [KEPT_PROFILE] },
      },
      expectedVersion: existing?.version ?? 0,
    });
    const fragment = importFragmentSchema.parse({
      basics: {
        profiles: [
          { network: "GitHub", url: "https://github.com/hanako" },
          { network: "web", url: "https://KEPT.example.com/" },
        ],
        location: { countryCode: "JP", region: "JP-13" },
      },
    });
    const sibling = importFragmentSchema.parse({
      basics: { profiles: [{ network: "GitHub", url: "https://GitHub.com/hanako" }] },
    });
    const sources = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "cv.pdf", draft: { fragment, resolved: {} } },
        {
          kind: "lapras",
          ref: "lapras-2",
          label: "old.pdf",
          draft: { fragment: sibling, resolved: {} },
        },
      ],
    });
    return { sourceIds: sources.map((source) => source.id).sort(), version: saved.version };
  }

  async function resolvedOf(session: { organizationId: string; personId: string }, key: string) {
    const rows = await listImportSources(getDb(), session.personId);
    return rows.map((row) => row.draft?.resolved[key]);
  }

  it("appends a socialProfile from parseLinkUrl and marks all holders applied", async () => {
    const session = await candidateSession();
    const fixture = await seedLinkFixture(session);

    // ONE card for the two respellings; the kept URL is never proposed; the
    // location rides as the unclassified card — all three count.
    const before = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(before.review?.links.map((card) => card.entryKey)).toEqual([LINK_KEY]);
    expect(before.review?.links[0]?.holders.map((holder) => holder.sourceId)).toEqual(
      fixture.sourceIds,
    );
    expect(before.review?.unclassified.map((card) => card.entryKey)).toEqual(["basics:location"]);
    expect(before.reviewCounts).toEqual({ drafts: 2, conflicts: 0 });

    const result = await runIntent(session.cookie, {
      _action: "apply-import-link",
      entryKey: LINK_KEY,
      expectedVersion: String(fixture.version),
    });
    expect(result).toMatchObject({ ok: true, version: fixture.version + 1 });
    const resume = await resumeOf(session.personId);
    // The appended row derives from parseLinkUrl over stored drafts — no
    // client value reached the document.
    expect(resume.basics.profiles).toEqual([
      KEPT_PROFILE,
      { network: "github", username: "hanako", url: "https://github.com/hanako" },
    ]);
    expect(await resolvedOf(session, LINK_KEY)).toEqual(["applied", "applied"]);
    // The card is gone; the location card still stands.
    const after = await loadImportTray(session.personId, resume);
    expect(after.review?.links).toEqual([]);
    expect(after.review?.unclassified).toHaveLength(1);
  });

  it("rejects an unoffered URL with 400 without changing the document or consumption records", async () => {
    const session = await candidateSession();
    const fixture = await seedLinkFixture(session);
    for (const entryKey of [
      "basics:profiles:https://evil.example.com/",
      // The kept URL is excluded from the presented cards, so naming it
      // refuses too — a spelling outside the review reaches nothing.
      "basics:profiles:https://kept.example.com/",
    ]) {
      const result = await runIntent(session.cookie, {
        _action: "apply-import-link",
        entryKey,
        expectedVersion: String(fixture.version),
      });
      expect(statusOf(result)).toBe(400);
    }
    const resume = await resumeOf(session.personId);
    expect(resume.basics.profiles).toEqual([KEPT_PROFILE]);
    expect(await resolvedOf(session, LINK_KEY)).toEqual([undefined, undefined]);
  });

  it("keeps unclassified locations out of profiles and resolves every holder on dismissal to prevent resurfacing", async () => {
    const session = await candidateSession();
    const fixture = await seedLinkFixture(session);
    const before = await resumeOf(session.personId);
    expect(before.basics.location).toBeUndefined();

    expect(fixture.sourceIds).toHaveLength(2);
    const card = (await loadImportTray(session.personId, before)).review?.unclassified[0];
    // Only the cv.pdf source drafted a location, so the card holds one holder.
    expect(card?.holders).toHaveLength(1);
    expect(card?.holders.every((holder) => holder.entryKey === "basics:location")).toBe(true);
    const result = await runIntent(session.cookie, {
      _action: "dismiss-import-entries",
      items: JSON.stringify(
        (card?.holders ?? []).map((holder) => ({
          sourceId: holder.sourceId,
          entryKeys: [holder.entryKey],
        })),
      ),
    });
    expect(result).toMatchObject({ ok: true });
    const resume = await resumeOf(session.personId);
    expect(resume).toEqual(before); // a dismiss never touches the document
    expect(await resolvedOf(session, "basics:location")).toEqual(["dismissed", undefined]);
    const after = await loadImportTray(session.personId, resume);
    expect(after.review?.unclassified).toEqual([]);
  });
});

describe("bulk dismissal of news and basics sentinel keys together", () => {
  it("ONE dismiss request records every key as dismissed and never touches the document", async () => {
    const session = await candidateSession();
    // Blank basics keep the name/summary drafts standing alongside a skills news.
    const fragment = importFragmentSchema.parse({
      skills: [{ name: "Go" }],
      basics: { name: "Hana Import", summary: "Five years in payments." },
    });
    const [source] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "cv.pdf", draft: { fragment, resolved: {} } },
      ],
    });
    if (source === undefined) throw new Error("fixture");
    const skillsEntry = fragment.skills?.[0];
    if (skillsEntry === undefined) throw new Error("fixture");
    const skillsKey = importEntryKey("skills", skillsEntry);
    const before = await resumeOf(session.personId);

    // The page-top bulk dismiss's payload shape: entry keys and sentinel keys
    // ride the SAME item of the SAME request.
    const result = await runIntent(session.cookie, {
      _action: "dismiss-import-entries",
      items: JSON.stringify([
        {
          sourceId: source.id,
          entryKeys: [skillsKey, IMPORT_NAME_ENTRY_KEY, IMPORT_SUMMARY_ENTRY_KEY],
        },
      ]),
    });
    expect(result).toMatchObject({ ok: true });

    const rows = await listImportSources(getDb(), session.personId);
    expect(rows[0]?.draft?.resolved).toEqual({
      [skillsKey]: "dismissed",
      [IMPORT_NAME_ENTRY_KEY]: "dismissed",
      [IMPORT_SUMMARY_ENTRY_KEY]: "dismissed",
    });
    // A dismiss only writes review bookkeeping — the document is unchanged.
    const after = await resumeOf(session.personId);
    expect(after).toEqual(before);
    const tray = await loadImportTray(session.personId, after);
    expect(tray.review).toBeNull();
    expect(tray.reviewCounts).toEqual({ drafts: 0, conflicts: 0 });
  });
});

describe("materials shelf server tier", () => {
  /** Drive the resource route as the router would, folding thrown responses. */
  async function materialFileLoader(
    request: Request,
    sourceId: string,
  ): Promise<{ kind: "redirect"; location: string } | { kind: "status"; status: number }> {
    try {
      const response = await profileMaterialFileLoader({
        request,
        params: { sourceId },
        context: new RouterContextProvider(),
      } as never);
      return {
        kind: "redirect",
        location: (response as Response).headers.get("location") ?? "",
      };
    } catch (thrown) {
      if (thrown instanceof Response) {
        return { kind: "redirect", location: thrown.headers.get("location") ?? "" };
      }
      return {
        kind: "status",
        status: (thrown as { init?: { status?: number } }).init?.status ?? 500,
      };
    }
  }

  async function seedRows(session: { organizationId: string; personId: string }) {
    const [urlRow, fileRow, inlineRow] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "url", ref: "https://portfolio.example.com/", label: "portfolio.example.com" },
        {
          kind: "file_document",
          ref: `imports/${session.personId}/resume-1a2b3c4d.pdf`,
          label: "resume.pdf",
        },
        {
          kind: "file_json_resume",
          ref: "inline:resume.json",
          label: "resume.json",
          draft: {
            fragment: importFragmentSchema.parse({
              work: [
                { name: "Acme", position: "PM", startDate: "2021-01", provenance: "provided" },
              ],
            }),
            resolved: {},
          },
        },
      ],
      thumbnails: true,
    });
    const isFixtureRowMissing =
      urlRow === undefined || fileRow === undefined || inlineRow === undefined;
    if (isFixtureRowMissing) {
      throw new Error("fixture rows missing");
    }
    return { urlRow, fileRow, inlineRow };
  }

  it("materialViewOf embeds a presigned thumbnail ONLY for ready lanes; inline rows carry no verbs", async () => {
    const session = await candidateSession();
    const { urlRow, fileRow, inlineRow } = await seedRows(session);
    await markImportSourceThumbnailReady(
      getDb(),
      urlRow.id,
      `imports/${session.personId}/thumbnails/${urlRow.id}-ab.jpg`,
    );
    const presigned: string[] = [];
    const deps = {
      storageConfigured: () => true,
      presignUrl: async (key: string, ttl?: number) => {
        presigned.push(`${key}?ttl=${ttl}`);
        return `https://store.example.com/${key}?sig=x`;
      },
    };
    const [readyView, queuedView, inlineView] = await Promise.all(
      [urlRow.id, fileRow.id, inlineRow.id].map(async (id) => {
        const rows = await listImportSources(getDb(), session.personId);
        const row = rows.find((candidate) => candidate.id === id);
        if (row === undefined) throw new Error("row missing");
        return await materialViewOf(row, deps);
      }),
    );
    const isMaterialViewMissing =
      readyView === undefined || queuedView === undefined || inlineView === undefined;
    if (isMaterialViewMissing) {
      throw new Error("views missing");
    }
    expect(readyView.thumbnailUrl).toContain("https://store.example.com/imports/");
    expect(readyView.url).toBe("https://portfolio.example.com/");
    expect(readyView.hasFile).toBe(false);
    expect(presigned).toEqual([expect.stringContaining("?ttl=3600")]);
    // Queued lane: no thumbnail yet — the icon fallback, but the file verbs stand.
    expect(queuedView.thumbnailUrl).toBeNull();
    expect(queuedView.hasFile).toBe(true);
    // Sharing follows what the row holds, not whether storage is reachable
    // here: the stored file shares, the inline JSON Resume has nothing to
    // hand over, and a url is not a shareable kind at all.
    expect([readyView.canShare, queuedView.canShare, inlineView.canShare]).toEqual([
      false,
      true,
      false,
    ]);
    expect((await materialViewOf(fileRow, { storageConfigured: () => false })).canShare).toBe(true);
    // Inline rows have no stored object and no URL: nothing to open or download.
    expect(inlineView.thumbnailUrl).toBeNull();
    expect(inlineView.url).toBeNull();
    expect(inlineView.hasFile).toBe(false);
    expect(inlineView.createdAt).toBe(inlineRow.createdAt.toISOString());
    // Badge counts mirror the drafted fragment; draft-less rows stay empty.
    expect(inlineView.sectionCounts).toEqual([{ section: "work", count: 1 }]);
    expect(queuedView.sectionCounts).toEqual([]);
  });

  it("counts drafts in the badge independently of employer visibility settings", async () => {
    const session = await candidateSession();
    const { inlineRow } = await seedRows(session);
    const rows = await listImportSources(getDb(), session.personId);
    const row = rows.find((candidate) => candidate.id === inlineRow.id);
    if (row === undefined) throw new Error("row missing");
    // The shelf is the person's own (ADR-0070); an employer's field settings
    // bind only where that employer is in scope.
    const view = await materialViewOf(row, { storageConfigured: () => false });
    expect(view.sectionCounts).toEqual([{ section: "work", count: 1 }]);
    expect(view.draftCount).toBe(1);
  });

  it("removeImportSource deletes objects FIRST (original + thumbnail), then the row", async () => {
    const session = await candidateSession();
    const { fileRow } = await seedRows(session);
    const thumbnailKey = `imports/${session.personId}/thumbnails/${fileRow.id}-ab.png`;
    await markImportSourceThumbnailReady(getDb(), fileRow.id, thumbnailKey);
    const deleted: string[] = [];
    // The row named in upper case is the same row: an answer of success means it is gone.
    const result = await removeImportSource(session.personId, fileRow.id.toUpperCase(), {
      storageConfigured: () => true,
      deleteObject: async (key) => {
        deleted.push(key);
      },
    });
    expect(result).toEqual({ ok: true });
    expect(deleted).toEqual([fileRow.ref, thumbnailKey]);
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.some((row) => row.id === fileRow.id)).toBe(false);
  });

  it("a thumbnail that settles BETWEEN the snapshot and the row delete is swept too (no live-person orphan)", async () => {
    const session = await candidateSession();
    const { fileRow } = await seedRows(session);
    const lateKey = `imports/${session.personId}/thumbnails/${fileRow.id}-late.png`;
    const deleted: string[] = [];
    let raced = false;
    const result = await removeImportSource(session.personId, fileRow.id, {
      storageConfigured: () => true,
      deleteObject: async (key) => {
        deleted.push(key);
        // The worker settles its render right after the snapshot was taken.
        if (!raced) {
          raced = true;
          await markImportSourceThumbnailReady(getDb(), fileRow.id, lateKey);
        }
      },
    });
    expect(result).toEqual({ ok: true });
    // The original from the snapshot, then the late thumbnail from the
    // deleted row's own refs.
    expect(deleted).toEqual([fileRow.ref, lateKey]);
    const rows = await listImportSources(getDb(), session.personId);
    expect(rows.some((row) => row.id === fileRow.id)).toBe(false);
  });

  it("an object-delete failure keeps the row (retryable); a storage-less install refuses file-backed rows but deletes inline rows", async () => {
    const session = await candidateSession();
    const { fileRow, inlineRow } = await seedRows(session);
    const failing = await removeImportSource(session.personId, fileRow.id, {
      storageConfigured: () => true,
      deleteObject: async () => {
        throw new Error("S3 down");
      },
    });
    expect(failing).toEqual({ ok: false, error: "object_delete_failed" });
    const unconfigured = await removeImportSource(session.personId, fileRow.id, {
      storageConfigured: () => false,
    });
    expect(unconfigured).toEqual({ ok: false, error: "storage_unconfigured" });
    let rows = await listImportSources(getDb(), session.personId);
    expect(rows.some((row) => row.id === fileRow.id)).toBe(true);
    // The inline row names no stored object: it deletes without storage.
    const inlineResult = await removeImportSource(session.personId, inlineRow.id, {
      storageConfigured: () => false,
    });
    expect(inlineResult).toEqual({ ok: true });
    rows = await listImportSources(getDb(), session.personId);
    expect(rows.some((row) => row.id === inlineRow.id)).toBe(false);
    // The action surfaces the refusal as a retryable 502 with catalog copy.
    const actionResult = await runIntent(session.cookie, {
      _action: "delete-import-source",
      sourceId: fileRow.id,
    });
    expect(statusOf(actionResult)).toBe(502);
  });

  it("delete-import-source is owner-scoped and rejects a malformed id without touching the row", async () => {
    const owner = await candidateSession();
    const stranger = await candidateSession();
    const { inlineRow } = await seedRows(owner);

    const foreign = await runIntent(stranger.cookie, {
      _action: "delete-import-source",
      sourceId: inlineRow.id,
    });
    expect(foreign).toMatchObject({ ok: true });
    expect(
      (await listImportSources(getDb(), owner.personId)).some((row) => row.id === inlineRow.id),
    ).toBe(true);

    const malformed = await runIntent(owner.cookie, {
      _action: "delete-import-source",
      sourceId: "not-a-uuid",
    });
    expect(statusOf(malformed)).toBe(400);
    expect(
      (await listImportSources(getDb(), owner.personId)).some((row) => row.id === inlineRow.id),
    ).toBe(true);
  });

  it("resolveMaterialFileUrl presigns only the OWNER's stored file; everything else is one null", async () => {
    const session = await candidateSession();
    const { urlRow, fileRow } = await seedRows(session);
    const deps = {
      storageConfigured: () => true,
      presignUrl: async (key: string, ttl?: number, options?: { attachmentFilename?: string }) =>
        `https://store.example.com/${key}?ttl=${ttl}&dl=${options?.attachmentFilename ?? ""}`,
    };
    const open = await resolveMaterialFileUrl(session.personId, fileRow.id, {}, deps);
    expect(open).toContain("?ttl=300&dl=");
    const download = await resolveMaterialFileUrl(
      session.personId,
      fileRow.id,
      { download: true },
      deps,
    );
    expect(download).toContain("&dl=resume.pdf");
    // URL rows have no stored original; a foreign person resolves nothing.
    expect(await resolveMaterialFileUrl(session.personId, urlRow.id, {}, deps)).toBeNull();
    const stranger = await candidateSession();
    expect(await resolveMaterialFileUrl(stranger.personId, fileRow.id, {}, deps)).toBeNull();
  });

  it("the resource route bounces anonymous callers to sign-in and answers one 404 for foreign/unknown/tampered ids", async () => {
    const session = await candidateSession();
    const { fileRow } = await seedRows(session);
    const anonymous = await materialFileLoader(
      new Request(`http://localhost/profile/materials/${fileRow.id}/file`),
      fileRow.id,
    );
    expect(anonymous).toMatchObject({ kind: "redirect" });
    if (anonymous.kind === "redirect") {
      expect(anonymous.location).toContain("/signin");
    }
    const stranger = await candidateSession();
    for (const [id, label] of [
      [fileRow.id, "foreign"],
      ["00000000-0000-4000-8000-00000000dead", "unknown"],
      ["not-a-uuid", "tampered"],
    ] as const) {
      const response = await materialFileLoader(
        new Request(`http://localhost/profile/materials/${id}/file`, {
          headers: { cookie: stranger.cookie },
        }),
        id,
      );
      expect(response, label).toMatchObject({ kind: "status", status: 404 });
    }
  });
});

describe("material disclosure verbs on the shelf action", () => {
  async function seedMaterial(personId: string): Promise<string> {
    const created = await createImportSources(getDb(), {
      personId,
      sources: [{ kind: "file_document", ref: "imports/test/resume.pdf", label: "resume.pdf" }],
    });
    const row = created[0];
    if (row === undefined) throw new Error("material seed failed");
    return row.id;
  }

  it("sets the policy, grants and withdraws a share through the session-sourced choke", async () => {
    const session = await candidateSession();
    const materialId = await seedMaterial(session.personId);
    const [grantee] = await t.db
      .insert(organizations)
      .values({ name: "Disclosure Ltd." })
      .returning();
    if (grantee === undefined) throw new Error("grantee seed failed");

    const policyResult = await runIntent(session.cookie, {
      _action: "set-material-policy",
      sourceId: materialId,
      policy: "on_scheduling",
    });
    expect(policyResult).toMatchObject({ ok: true });

    const grantResult = await runIntent(session.cookie, {
      _action: "grant-material-share",
      sourceId: materialId,
      granteeOrganizationId: grantee.id,
    });
    expect(grantResult).toMatchObject({ ok: true });

    // The tray view folds the state for the shelf.
    const resume = await resumeOf(session.personId);
    const tray = await loadImportTray(session.personId, resume);
    const view = tray.sources.find((source) => source.id === materialId);
    expect(view?.disclosure.policy).toBe("on_scheduling");
    expect(view?.disclosure.shares).toEqual([
      { organizationId: grantee.id, organizationName: "Disclosure Ltd.", state: "granted" },
    ]);
    // The all-organization directory is gone from the tray view.
    expect(tray).not.toHaveProperty("shareOrganizations");

    const withdrawResult = await runIntent(session.cookie, {
      _action: "withdraw-material-share",
      sourceId: materialId,
      granteeOrganizationId: grantee.id,
    });
    expect(withdrawResult).toMatchObject({ ok: true });
    const after = await loadImportTray(session.personId, resume);
    expect(after.sources.find((source) => source.id === materialId)?.disclosure.shares).toEqual([
      { organizationId: grantee.id, organizationName: "Disclosure Ltd.", state: "withdrawn" },
    ]);
  });

  it("a JSON Resume with a stored original takes the same shelf verbs: policy, share on record, withdraw", async () => {
    const session = await candidateSession();
    const [stored, inline] = await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        {
          kind: "file_json_resume",
          ref: `imports/${session.personId}/resume-5e6f7a8b.json`,
          label: "resume.json",
        },
        { kind: "file_json_resume", ref: "inline:resume.json", label: "inline.json" },
      ],
    });
    if (stored === undefined || inline === undefined) throw new Error("material seed failed");
    const [grantee] = await t.db
      .insert(organizations)
      .values({ name: "Disclosure Ltd." })
      .returning();
    if (grantee === undefined) throw new Error("grantee seed failed");
    await grantConsent(getDb(), {
      personId: session.personId,
      actorPersonId: session.personId,
      granteeOrganizationId: grantee.id,
      level: "full",
    });
    const resume = await resumeOf(session.personId);
    const viewOf = async (id: string) =>
      (await loadImportTray(session.personId, resume)).sources.find((source) => source.id === id);

    // What the shelf card reads to draw the block: a stored original shares,
    // the in-request row has nothing to hand over. (`hasFile` follows whether
    // storage is reachable here, so this lane does not pin it.)
    expect(await viewOf(stored.id)).toMatchObject({
      kind: "file_json_resume",
      canShare: true,
      disclosure: { policy: "private", shares: [] },
    });
    expect(await viewOf(inline.id)).toMatchObject({ canShare: false });

    expect(
      await runIntent(session.cookie, {
        _action: "set-material-policy",
        sourceId: stored.id,
        policy: "on_match",
      }),
    ).toMatchObject({ ok: true });
    expect((await viewOf(stored.id))?.disclosure.policy).toBe("on_match");

    expect(
      await runIntent(session.cookie, {
        _action: "grant-material-share",
        sourceId: stored.id,
        granteeOrganizationId: grantee.id,
      }),
    ).toMatchObject({ ok: true });
    expect((await viewOf(stored.id))?.disclosure.shares).toEqual([
      { organizationId: grantee.id, organizationName: "Disclosure Ltd.", state: "granted" },
    ]);

    expect(
      await runIntent(session.cookie, {
        _action: "withdraw-material-share",
        sourceId: stored.id,
        granteeOrganizationId: grantee.id,
      }),
    ).toMatchObject({ ok: true });
    expect((await viewOf(stored.id))?.disclosure.shares).toEqual([
      { organizationId: grantee.id, organizationName: "Disclosure Ltd.", state: "withdrawn" },
    ]);
  });

  it("refuses a foreign material with the mapped copy and writes nothing", async () => {
    const owner = await candidateSession();
    const foreignMaterial = await seedMaterial(owner.personId);
    const stranger = await candidateSession();
    const result = await runIntent(stranger.cookie, {
      _action: "set-material-policy",
      sourceId: foreignMaterial,
      policy: "on_match",
    });
    expect(statusOf(result)).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      enProfile.materials.disclosureError.material_not_found,
    );
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });

  it("rejects malformed submissions before any choke call", async () => {
    const session = await candidateSession();
    const materialId = await seedMaterial(session.personId);
    const malformed: Record<string, string>[] = [
      { _action: "set-material-policy", sourceId: "not-a-uuid", policy: "on_match" },
      { _action: "set-material-policy", sourceId: materialId, policy: "on_offer" },
      {
        _action: "grant-material-share",
        sourceId: materialId,
        granteeOrganizationId: "not-a-uuid",
      },
    ];
    for (const fields of malformed) {
      const result = await runIntent(session.cookie, fields);
      expect(statusOf(result), JSON.stringify(fields)).toBe(400);
    }
    expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
  });

  it("maps a missing grantee organization to its typed refusal copy", async () => {
    const session = await candidateSession();
    const materialId = await seedMaterial(session.personId);
    const result = await runIntent(session.cookie, {
      _action: "grant-material-share",
      sourceId: materialId,
      granteeOrganizationId: "00000000-0000-4000-8000-00000000dead",
    });
    expect(statusOf(result)).toBe(400);
    expect((result as { data?: { error?: string } }).data?.error).toBe(
      enProfile.materials.disclosureError.grantee_not_found,
    );
  });
});

describe("skillAlignments in loadImportTray", () => {
  /** Upsert so the profile-save harvest's own rows can be raised to the threshold. */
  async function seedTerm(display: string, personCount: number): Promise<void> {
    await t.db.execute(sql`
      INSERT INTO skill_terms (normalized, display, person_count)
      VALUES (mw_normalize_skill_term(${display}), ${display}, ${personCount})
      ON CONFLICT (normalized) DO UPDATE
        SET display = excluded.display, person_count = excluded.person_count
    `);
  }

  it("adds display only to differently spelled normalized news skill matches meeting the threshold, excluding conflicts and other sections", async () => {
    const session = await candidateSession();
    // Hand-entered current document: golang makes the draft's respelling a
    // person-local CONFLICT, which must stay out of the alignment map.
    const current: CandidateProfile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Candidate" },
      skills: [{ name: "Golang", proficiency: { scale: "mw7", level: 3 }, provenance: "provided" }],
    };
    const existing = await getCandidateProfile(getDb(), session.personId);
    await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: current,
      expectedVersion: existing?.version ?? 0,
    });
    // Seed AFTER the save (the save's harvest would re-census an earlier row).
    await seedTerm("TypeScript", 3); // at threshold + differing spelling → aligned
    await seedTerm("React", 3); // identical spelling → absent
    await seedTerm("Vue.js", 2); // below threshold → absent (never leaves the db read)
    await seedTerm("GoLang", 3); // draft respelling is a conflict → absent

    const fragment = importFragmentSchema.parse({
      skills: [
        { name: "typescript" },
        { name: "React" },
        { name: "vue.js" },
        { name: "Rust" }, // no vocabulary row → absent
        { name: "golang", proficiency: { scale: "mw7", level: 5 } },
      ],
      work: [{ name: "Gamma LLC", position: "Staff", startDate: "2024-01" }],
    });
    await createImportSources(getDb(), {
      personId: session.personId,
      sources: [
        { kind: "lapras", ref: "lapras", label: "LAPRAS", draft: { fragment, resolved: {} } },
      ],
    });

    const tray = await loadImportTray(session.personId, await resumeOf(session.personId));
    expect(tray.review).not.toBeNull();
    // The golang respelling rides as a skills conflict, not news.
    expect(tray.review?.conflicts.some((conflict) => conflict.section === "skills")).toBe(true);
    // Exactly ONE alignment: the normalized-equal, differently-spelled,
    // at-threshold news skill. Everything else — identical spelling, below
    // threshold, unknown, conflicts, and the work news — is absent.
    const typescriptEntry = fragment.skills?.[0];
    if (typescriptEntry === undefined) throw new Error("fixture");
    expect(tray.skillAlignments).toEqual({
      [importEntryKey("skills", typescriptEntry)]: "TypeScript",
    });
  });
});

describe("an apply builds on what another writer saved a moment earlier", () => {
  const NAME = "Taro Import";
  const HAND_LABEL = "Manual title";
  const HAND_SUMMARY = "Manual introduction";
  const DRAFT_SUMMARY = "Imported introduction";
  const DRAFT_LABEL = "Staff Engineer";
  const LINK_KEY = "basics:profiles:https://github.com/hanako";
  const LINK_ROW = { network: "github", username: "hanako", url: "https://github.com/hanako" };
  const ACME = {
    name: "Acme Inc.",
    position: "Engineer",
    startDate: "2020-04-01",
    current: true,
    summary: "Manually entered achievement",
    provenance: "provided" as const,
    team: "Platform",
  };
  const INTERLOPER = { name: "Interrupting Ltd.", position: "PM", provenance: "provided" as const };

  async function waitForLockWaiters(expected: number): Promise<void> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const result = await t.db.execute(
        sql`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND wait_event IN ('transactionid', 'tuple')`,
      );
      if (Number(result.rows[0]?.n ?? 0) >= expected) return;
      if (Date.now() > deadline) throw new Error(`lock waiters never reached ${expected}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  /**
   * Run the saves in the given order behind the person row another connection
   * holds: each is started once the one before it is waiting on the lock, so
   * every one of them has done its own reads before any of them writes. A
   * wait that times out still releases the holder and settles every started
   * save, so a failing run reports its own assertion rather than a held lock.
   */
  async function inOrder(
    personId: string,
    saves: ReadonlyArray<() => Promise<unknown>>,
  ): Promise<unknown[]> {
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = (): void => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const holder = t.db.transaction(async (tx) => {
      await tx
        .select({ id: persons.id })
        .from(persons)
        .where(eq(persons.id, personId))
        .for("update");
      held();
      await released;
    });
    await holding;
    const started: Array<Promise<unknown>> = [];
    try {
      for (const save of saves) {
        started.push(save());
        await waitForLockWaiters(started.length);
      }
    } finally {
      release();
      await holder;
      await Promise.allSettled(started);
    }
    return await Promise.all(started);
  }

  /** A signed-in person holding `resume`, and the version their page shows. */
  async function personWith(resume: Omit<CandidateProfile, "schemaVersion">) {
    const session = await candidateSession();
    const existing = await getCandidateProfile(getDb(), session.personId);
    const saved = await saveCandidateProfile(getDb(), {
      personId: session.personId,
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, ...resume },
      expectedVersion: existing?.version ?? 0,
    });
    return { ...session, version: saved.version };
  }
  async function draftSource(personId: string, fragment: unknown): Promise<string> {
    const [source] = await createImportSources(getDb(), {
      personId,
      sources: [
        {
          kind: "lapras",
          ref: "lapras",
          label: "cv.pdf",
          draft: { fragment: importFragmentSchema.parse(fragment), resolved: {} },
        },
      ],
    });
    if (source === undefined) throw new Error("fixture");
    return source.id;
  }
  /**
   * Another writer — the person's own agent, or another tab — saving the
   * sections it built from the document it read, with the version it read.
   */
  async function otherWriter(
    personId: string,
    sectionsOf: (resume: CandidateProfile) => CandidateProfileSections,
  ): Promise<() => Promise<unknown>> {
    const record = await getCandidateProfile(getDb(), personId);
    if (record === null) throw new Error("profile missing");
    return () =>
      saveCandidateProfileSections(getDb(), {
        personId,
        sections: sectionsOf(record.resume),
        expectedVersion: record.version,
      });
  }
  const apply =
    (person: { cookie: string; version: number }, intent: string, fields = {}) =>
    () =>
      runIntent(person.cookie, {
        _action: intent,
        expectedVersion: String(person.version),
        ...fields,
      });
  const acmeDraft = {
    work: [{ name: ACME.name, position: "Senior Engineer", startDate: "2020-04" }],
  };
  const ACME_KEY = importEntryKey("work", first(importFragmentSchema.parse(acmeDraft).work ?? []));
  const takePosition = (sourceId: string) => ({
    items: JSON.stringify([
      { kind: "conflict", sourceId, entryKey: ACME_KEY, index: 0, takeFields: ["position"] },
    ]),
  });
  async function resolvedOf(personId: string): Promise<Record<string, string>> {
    const [row] = await listImportSources(getDb(), personId);
    return row?.draft?.resolved ?? {};
  }
  const versionOf = async (personId: string): Promise<number | undefined> =>
    (await getCandidateProfile(getDb(), personId))?.version;
  function expectConflict(result: unknown): void {
    expect(statusOf(result)).toBe(409);
    expect((result as { data?: unknown }).data).toEqual({
      error: enProfile.save.conflict,
      conflict: true,
    });
  }

  it("a headline save lands first, the self-introduction apply second — both answer ok and both are stored", async () => {
    const person = await personWith({ basics: { name: NAME } });
    await draftSource(person.personId, { basics: { summary: DRAFT_SUMMARY } });
    const save = await otherWriter(person.personId, (resume) => ({
      basics: { ...resume.basics, label: HAND_LABEL },
    }));

    const [saved, applied] = await inOrder(person.personId, [
      save,
      apply(person, "apply-import-summary"),
    ]);

    expect(saved).toMatchObject({ version: person.version + 1 });
    expect(applied).toMatchObject({ ok: true, version: person.version + 2 });
    expect((await resumeOf(person.personId)).basics).toEqual({
      name: NAME,
      label: HAND_LABEL,
      summary: DRAFT_SUMMARY,
    });
    expect(await resolvedOf(person.personId)).toEqual({ [IMPORT_SUMMARY_ENTRY_KEY]: "applied" });
  });

  it("a self-introduction save lands first, a profiles link apply second — both answer ok and both are stored", async () => {
    const person = await personWith({ basics: { name: NAME } });
    await draftSource(person.personId, {
      basics: { profiles: [{ network: "GitHub", url: "https://github.com/hanako" }] },
    });
    const save = await otherWriter(person.personId, (resume) => ({
      basics: { ...resume.basics, summary: HAND_SUMMARY },
    }));

    const [saved, applied] = await inOrder(person.personId, [
      save,
      apply(person, "apply-import-link", { entryKey: LINK_KEY }),
    ]);

    expect(saved).toMatchObject({ version: person.version + 1 });
    expect(applied).toMatchObject({ ok: true, version: person.version + 2 });
    expect((await resumeOf(person.personId)).basics).toEqual({
      name: NAME,
      profiles: [LINK_ROW],
      summary: HAND_SUMMARY,
    });
    expect(await resolvedOf(person.personId)).toEqual({ [LINK_KEY]: "applied" });
  });

  it("a hand edit of one work entry lands first, taking only the draft position of it second — the entry keeps the edit and takes the position", async () => {
    const person = await personWith({ basics: { name: NAME }, work: [ACME] });
    const sourceId = await draftSource(person.personId, acmeDraft);
    const save = await otherWriter(person.personId, () => ({
      work: [{ ...ACME, summary: "Manually revised achievement" }],
    }));

    const [saved, applied] = await inOrder(person.personId, [
      save,
      apply(person, "apply-import-entries", takePosition(sourceId)),
    ]);

    expect(saved).toMatchObject({ version: person.version + 1 });
    expect(applied).toMatchObject({ ok: true, version: person.version + 2 });
    expect((await resumeOf(person.personId)).work).toEqual([
      { ...ACME, summary: "Manually revised achievement", position: "Senior Engineer" },
    ]);
  });

  it("a work entry inserted at the head lands first, taking the draft position at index 0 second — the apply is the conflict answer and writes nothing", async () => {
    const person = await personWith({ basics: { name: NAME }, work: [ACME] });
    const sourceId = await draftSource(person.personId, acmeDraft);
    const save = await otherWriter(person.personId, () => ({ work: [INTERLOPER, ACME] }));

    const [saved, applied] = await inOrder(person.personId, [
      save,
      apply(person, "apply-import-entries", takePosition(sourceId)),
    ]);

    expect(saved).toMatchObject({ version: person.version + 1 });
    expect((await resumeOf(person.personId)).work).toEqual([INTERLOPER, ACME]);
    expectConflict(applied);
    expect(await versionOf(person.personId)).toBe(person.version + 1);
    expect(await resolvedOf(person.personId)).toEqual({});
  });

  it("a hand edit of the position lands first, taking the draft position second — the apply is the conflict answer and the hand edit stays", async () => {
    const person = await personWith({ basics: { name: NAME }, work: [ACME] });
    const sourceId = await draftSource(person.personId, acmeDraft);
    const save = await otherWriter(person.personId, () => ({
      work: [{ ...ACME, position: "Manually revised role" }],
    }));

    const [saved, applied] = await inOrder(person.personId, [
      save,
      apply(person, "apply-import-entries", takePosition(sourceId)),
    ]);

    expect(saved).toMatchObject({ version: person.version + 1 });
    expect((await resumeOf(person.personId)).work).toEqual([
      { ...ACME, position: "Manually revised role" },
    ]);
    expectConflict(applied);
    expect(await versionOf(person.personId)).toBe(person.version + 1);
    expect(await resolvedOf(person.personId)).toEqual({});
  });

  for (const { what, intent, before, draft, written } of [
    {
      what: "another self-introduction",
      intent: "apply-import-summary",
      before: {},
      draft: { summary: DRAFT_SUMMARY },
      written: { summary: HAND_SUMMARY },
    },
    {
      // The headline card offers to replace the headline the page showed, not one written since.
      what: "another headline",
      intent: "apply-import-label",
      before: { label: "Previous title" },
      draft: { label: DRAFT_LABEL },
      written: { label: HAND_LABEL },
    },
    {
      // The url card never proposes a link the links section already keeps.
      what: "the drafted url, kept as a profiles link,",
      intent: "apply-import-url",
      before: {},
      draft: { url: "https://hanako.example.com/" },
      written: { profiles: [{ network: "web", url: "https://hanako.example.com/" }] },
    },
  ]) {
    it(`${what} lands first, the card's apply second — the apply is the conflict answer and what was written stays`, async () => {
      const person = await personWith({ basics: { name: NAME, ...before } });
      await draftSource(person.personId, { basics: draft });
      const save = await otherWriter(person.personId, (resume) => ({
        basics: { ...resume.basics, ...written },
      }));

      const [saved, applied] = await inOrder(person.personId, [save, apply(person, intent)]);

      expect(saved).toMatchObject({ version: person.version + 1 });
      expect((await resumeOf(person.personId)).basics).toEqual({ name: NAME, ...written });
      expectConflict(applied);
      expect(await versionOf(person.personId)).toBe(person.version + 1);
      expect(await resolvedOf(person.personId)).toEqual({});
    });
  }

  for (const { card, intent, draft, fields, key, stored } of [
    {
      card: "self-introduction",
      intent: "apply-import-summary",
      draft: { basics: { summary: DRAFT_SUMMARY } },
      fields: (): Record<string, string> => ({}),
      key: IMPORT_SUMMARY_ENTRY_KEY,
      stored: { basics: { name: NAME, summary: DRAFT_SUMMARY }, work: [ACME] },
    },
    {
      card: "profiles link",
      intent: "apply-import-link",
      draft: { basics: { profiles: [{ network: "GitHub", url: "https://github.com/hanako" }] } },
      fields: (): Record<string, string> => ({ entryKey: LINK_KEY }),
      key: LINK_KEY,
      stored: { basics: { name: NAME, profiles: [LINK_ROW] }, work: [ACME] },
    },
    {
      card: "draft position",
      intent: "apply-import-entries",
      draft: acmeDraft,
      fields: takePosition,
      key: ACME_KEY,
      stored: { basics: { name: NAME }, work: [{ ...ACME, position: "Senior Engineer" }] },
    },
  ]) {
    it(`the same ${card} apply twice in order — both answer ok, the value is written once, one version`, async () => {
      const person = await personWith({ basics: { name: NAME }, work: [ACME] });
      const sourceId = await draftSource(person.personId, draft);
      const once = apply(person, intent, fields(sourceId));

      const results = await inOrder(person.personId, [once, once]);

      for (const result of results) expect(result).toMatchObject({ ok: true });
      expect(await resumeOf(person.personId)).toMatchObject(stored);
      expect(await versionOf(person.personId)).toBe(person.version + 1);
      expect(await resolvedOf(person.personId)).toEqual({ [key]: "applied" });
    });
  }

  const GAMMA = {
    name: "Gamma LLC",
    position: "Staff",
    startDate: "2024-01",
    summary: "Imported achievement",
  };
  const GAMMA_KEY = importEntryKey("work", GAMMA as never);
  const newCard = (sourceId: string, entryKey: string, picks?: unknown[]) => ({
    kind: "new",
    sourceId,
    entryKey,
    ...(picks === undefined ? {} : { picks }),
  });
  const itemsOf = (...items: unknown[]) => ({ items: JSON.stringify(items) });
  /** Drafted sources of one person, in the review's order (id ascending). */
  async function draftSources(personId: string, fragments: unknown[]): Promise<string[]> {
    const sources = await createImportSources(getDb(), {
      personId,
      sources: fragments.map((fragment, index) => ({
        kind: "url" as const,
        ref: `https://${index}.example.com`,
        label: `${index}.json`,
        draft: { fragment: importFragmentSchema.parse(fragment), resolved: {} },
      })),
    });
    return sources.map((source) => source.id).sort();
  }
  async function resolvedBySourceOf(personId: string): Promise<Record<string, unknown>> {
    const rows = await listImportSources(getDb(), personId);
    return Object.fromEntries(rows.map((row) => [row.id, row.draft?.resolved ?? {}]));
  }
  const gammasOf = async (personId: string) =>
    ((await resumeOf(personId)).work ?? []).filter((entry) => entry.name === GAMMA.name);

  it("the same new-entry apply twice in order — both answer ok, the entry is added once, one version", async () => {
    const person = await personWith({ basics: { name: NAME }, work: [ACME] });
    const sourceId = await draftSource(person.personId, { work: [GAMMA] });
    const once = apply(person, "apply-import-entries", itemsOf(newCard(sourceId, GAMMA_KEY)));

    const results = await inOrder(person.personId, [once, once]);

    for (const result of results) expect(result).toMatchObject({ ok: true });
    expect((await resumeOf(person.personId)).work).toMatchObject([ACME, GAMMA]);
    expect(await versionOf(person.personId)).toBe(person.version + 1);
    expect(await resolvedOf(person.personId)).toEqual({ [GAMMA_KEY]: "applied" });
  });

  it("the same new-entry apply of a card two sources hold, one field chosen, twice in order — the entry is added once with the chosen value", async () => {
    const person = await personWith({ basics: { name: NAME } });
    const [, chosen] = await draftSources(person.personId, [
      { work: [{ ...GAMMA, summary: "One achievement" }] },
      { work: [{ ...GAMMA, summary: "Another achievement" }] },
    ]);
    const rows = await listImportSources(getDb(), person.personId);
    const chosenSummary = rows.find((row) => row.id === chosen)?.draft?.fragment.work?.[0]?.summary;
    const pick = { field: "summary", sourceId: chosen, entryKey: GAMMA_KEY };
    const once = apply(
      person,
      "apply-import-entries",
      itemsOf(newCard(chosen as string, GAMMA_KEY, [pick])),
    );

    const results = await inOrder(person.personId, [once, once]);

    for (const result of results) expect(result).toMatchObject({ ok: true });
    expect((await resumeOf(person.personId)).work).toMatchObject([
      { ...GAMMA, summary: chosenSummary },
    ]);
    expect(await versionOf(person.personId)).toBe(person.version + 1);
    expect(Object.values(await resolvedBySourceOf(person.personId))).toEqual([
      { [GAMMA_KEY]: "applied" },
      { [GAMMA_KEY]: "applied" },
    ]);
  });

  it("announces only the import committed before a later conflict", async () => {
    const person = await personWith({ basics: { name: NAME } });
    const { calls, prepared } = await recordProfileCommits();
    const sourceId = await draftSource(person.personId, { work: [...acmeDraft.work, GAMMA] });
    const send = apply(
      person,
      "apply-import-entries",
      itemsOf(newCard(sourceId, GAMMA_KEY), {
        kind: "conflict",
        sourceId,
        entryKey: ACME_KEY,
        index: 7,
        takeFields: ["position"],
      }),
    );
    expect(calls).toHaveLength(0);
    expect(statusOf(await send())).toBe(409);
    expect(calls).toMatchObject([
      { source: "import", materialAdded: true, version: person.version + 1 },
    ]);
    expect(calls[0]?.operation).toBe(prepared.get(person.personId));
    await send();
    expect(calls).toHaveLength(1);
  });

  const SKILL_KEYS = ["パイソン", "ぱいそん"].map((name) =>
    importEntryKey("skills", { name } as never),
  );
  for (const { refusal, status, rest, alsoApplied } of [
    {
      refusal: "a conflict item whose index is gone",
      status: 409,
      rest: (sourceId: string) => [
        { kind: "conflict", sourceId, entryKey: ACME_KEY, index: 7, takeFields: ["position"] },
      ],
      alsoApplied: [],
    },
    {
      refusal: "a key no draft holds",
      status: 400,
      rest: (sourceId: string) => [newCard(sourceId, "work:nowhere")],
      alsoApplied: [],
    },
    {
      refusal: "a second spelling of a skill the request just added",
      status: 400,
      rest: (sourceId: string) => SKILL_KEYS.map((key) => newCard(sourceId, key)),
      alsoApplied: SKILL_KEYS.slice(0, 1),
    },
  ]) {
    it(`a new entry, then ${refusal} — the refusal is the answer, the entry is saved and consumed, and sending it again adds nothing`, async () => {
      const person = await personWith({ basics: { name: NAME }, work: [ACME] });
      const sourceId = await draftSource(person.personId, {
        work: [...acmeDraft.work, GAMMA],
        skills: [{ name: "パイソン" }, { name: "ぱいそん" }],
      });
      const send = apply(
        person,
        "apply-import-entries",
        itemsOf(newCard(sourceId, GAMMA_KEY), ...rest(sourceId)),
      );
      const consumed = Object.fromEntries(
        [GAMMA_KEY, ...alsoApplied].map((key) => [key, "applied"]),
      );

      const refused = await send();

      expect(statusOf(refused)).toBe(status);
      expect(await gammasOf(person.personId)).toMatchObject([GAMMA]);
      expect(await resolvedOf(person.personId)).toEqual(consumed);
      const version = await versionOf(person.personId);

      const again = await send();

      expect((again as { data?: unknown }).data).toEqual((refused as { data?: unknown }).data);
      expect(statusOf(again)).toBe(status);
      expect(await gammasOf(person.personId)).toHaveLength(1);
      expect(await versionOf(person.personId)).toBe(version);
      expect(await resolvedOf(person.personId)).toEqual(consumed);
    });
  }

  it("the same entry added by another writer first, the stale new-entry card applied after — ok, nothing written, the card consumed", async () => {
    const person = await personWith({ basics: { name: NAME }, work: [ACME] });
    const sourceId = await draftSource(person.personId, { work: [GAMMA] });
    const save = await otherWriter(person.personId, (resume) => ({
      work: [...(resume.work ?? []), { ...GAMMA, provenance: "provided" as const }],
    }));
    await save();

    const applied = await apply(
      person,
      "apply-import-entries",
      itemsOf(newCard(sourceId, GAMMA_KEY)),
    )();

    expect(applied).toMatchObject({ ok: true, version: person.version + 1 });
    expect(await gammasOf(person.personId)).toHaveLength(1);
    expect(await versionOf(person.personId)).toBe(person.version + 1);
    expect(await resolvedOf(person.personId)).toEqual({ [GAMMA_KEY]: "applied" });
  });

  it("an entry of the same company and start month with another position stands, the new-entry apply arrives twice in order — it adds its own entry once", async () => {
    const other = { ...GAMMA, position: "Principal", provenance: "provided" as const };
    const person = await personWith({ basics: { name: NAME }, work: [other] });
    const sourceId = await draftSource(person.personId, { work: [GAMMA] });
    const once = apply(person, "apply-import-entries", itemsOf(newCard(sourceId, GAMMA_KEY)));

    const results = await inOrder(person.personId, [once, once]);

    for (const result of results) expect(result).toMatchObject({ ok: true });
    expect(await gammasOf(person.personId)).toMatchObject([other, GAMMA]);
    expect(await versionOf(person.personId)).toBe(person.version + 1);
  });

  for (const { second, position, added } of [
    { second: "another position", position: "Lead", added: 2 },
    // The review shows no card for a draft the document holds whole — after the first card, this one.
    { second: "nothing the first lacks", position: GAMMA.position, added: 1 },
  ]) {
    it(`two sources hold one company under different keys, the undated one stating ${second} — applying both cards at once adds ${added}`, async () => {
      const person = await personWith({ basics: { name: NAME } });
      const undated = { name: GAMMA.name, position };
      const ids = await draftSources(person.personId, [{ work: [GAMMA] }, { work: [undated] }]);
      const rows = await listImportSources(getDb(), person.personId);
      const datedId = ids.find(
        (id) => rows.find((row) => row.id === id)?.draft?.fragment.work?.[0]?.startDate,
      );
      const undatedId = ids.find((id) => id !== datedId);

      const applied = await apply(
        person,
        "apply-import-entries",
        itemsOf(
          newCard(datedId as string, GAMMA_KEY),
          newCard(undatedId as string, importEntryKey("work", undated as never)),
        ),
      )();

      expect(applied).toMatchObject({ ok: true, version: person.version + added });
      expect(await gammasOf(person.personId)).toMatchObject([GAMMA, undated].slice(0, added));
      for (const resolved of Object.values(await resolvedBySourceOf(person.personId))) {
        expect(Object.values(resolved as object)).toEqual(["applied"]);
      }
    });
  }
});
