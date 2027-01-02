import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import {
  createImportSources,
  disclosureEvents,
  fileMaterialRequest,
  grantConsent,
  jobs,
  listDisclosedMaterialsForOrganization,
  MATERIAL_REQUEST_REFUSAL_MESSAGES,
  markImportSourceFailed,
  materialConsentRecords,
  materialRequests,
  notificationDeliveries,
  openThread,
  orgMemberships,
  organizations,
  persons,
  profileImportSources,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  DEFAULT_LOCALE,
  IMPORT_PASTE_MAX_CHARS,
  OPEN_THREAD_INPUT_VERSION,
  PROCESS_IMPORT_SOURCE_TASK,
  RENDER_IMPORT_THUMBNAIL_TASK,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  grantMaterialShareTool,
  setMaterialDisclosurePolicyTool,
} from "./material-disclosure-tools";
import { shareMaterialTool } from "./material-request-tools";
import {
  listMaterialsTool,
  registerMaterialTool,
  retryMaterialImportTool,
} from "./material-shelf-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { MCP_TEXT_CATALOG } from "./tool-text";
import type { ToolContext } from "./tool";
import { productTools } from "./tools";
import { toolErrorEnvelopeOf } from "./tool-error";

const SHELF_TOOLS = [listMaterialsTool, registerMaterialTool, retryMaterialImportTool];
const ALL_TOOLS = [
  ...SHELF_TOOLS,
  shareMaterialTool,
  setMaterialDisclosurePolicyTool,
  grantMaterialShareTool,
];

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Candidate" } };

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;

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
    await t.db.insert(organizations).values({ name: "shelf organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

async function seedPerson(name = "Candidate") {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

async function seedStaff(name = "Hiring Staff") {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  return person;
}

async function seedJob(title = "Founding Engineer") {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
}

/**
 * One shelf row of any kind, written straight through the table (fixture, not
 * the choke). Without `createdAt` the row is stamped by the database's clock,
 * while the choke stamps its rows with the application's: a case that orders
 * rows from both passes `createdAt` derived from the choke's rows.
 */
async function seedRow(
  personId: string,
  values: Partial<{
    kind: string;
    ref: string;
    label: string;
    status: string;
    createdAt: Date;
  }> = {},
) {
  return first(
    await t.db
      .insert(profileImportSources)
      .values({
        personId,
        kind: "file_document",
        ref: "imports/test/resume.pdf",
        label: "resume.pdf",
        status: "drafted",
        ...values,
      } as never)
      .returning(),
  );
}

/** The candidate face: explicit scopes, bound persona (the ADR-0105 shape a real credential has). */
function candidateContext(personId: string, scopes: string[] = ["*"]): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes, personId, realm: "candidate" },
  };
}

async function connectedClient(ctx: ToolContext) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/**
 * The `profile_import:process_source` payloads queued so far. graphile-worker
 * 0.17: the observability view carries the task identifier, the payloads live
 * in the private table it fronts (the `profile-tools` posture).
 */
async function importJobPayloads(
  task: string = PROCESS_IMPORT_SOURCE_TASK,
): Promise<Array<{ sourceId: string }>> {
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = ${task}`,
  );
  return (result.rows as Array<{ payload: { sourceId: string } }>).map((row) => row.payload);
}

describe("list_materials", () => {
  it("returns the person's own shelf in registration order with the derived facts", async () => {
    const person = await seedPerson();
    // Registration order, not insertion coincidence: the choke offsets
    // created_at per spec so the batch's order survives.
    const registered = await createImportSources(t.db, {
      personId: person.id,
      sources: [
        {
          kind: "url",
          ref: "https://example.com/portfolio",
          label: "https://example.com/portfolio",
        },
        { kind: "pasted_text", ref: "", label: "Senior Engineer", content: "Senior Engineer" },
      ],
    });
    // The third registration: stamped after the batch, on the batch's clock.
    const lastRegisteredAt = Math.max(...registered.map((row) => row.createdAt.getTime()));
    await seedRow(person.id, { label: "cv.pdf", createdAt: new Date(lastRegisteredAt + 1) });
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const result = await call(client, "list_materials", { personId: person.id });
      expect(result.isError).not.toBe(true);
      const materials = (result.structuredContent as { materials: Record<string, unknown>[] })
        .materials;
      expect(materials.map((row) => [row.kind, row.label])).toEqual([
        ["url", "https://example.com/portfolio"],
        ["pasted_text", "Senior Engineer"],
        ["file_document", "cv.pdf"],
      ]);
      // The two derived facts, per kind: only the stored file owns bytes, and
      // the url row is not a gate-eligible KIND.
      expect(materials.map((row) => [row.hasStoredOriginal, row.shareableKind])).toEqual([
        [false, false],
        [false, true],
        [true, true],
      ]);
      expect(result.structuredContent).toMatchObject({ nextCursor: null });
    } finally {
      await close();
    }
  });

  it("carries NONE of the withheld fields on the wire — asserted as an exact key set", async () => {
    const person = await seedPerson();
    // A row with everything that could leak: a stored ref, a thumbnail key, a
    // paste body, and a grown draft.
    await t.db.insert(profileImportSources).values({
      personId: person.id,
      kind: "pasted_text",
      ref: "",
      content: "SECRET PASTE BODY",
      label: "Senior Engineer",
      status: "drafted",
      thumbnailStatus: "ready",
      thumbnailRef: "thumbnails/p1/a.jpg",
      draft: { fragment: { basics: { summary: "SECRET SUMMARY" } }, resolved: {} },
    });
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const result = await call(client, "list_materials", { personId: person.id });
      const [row] = (result.structuredContent as { materials: Record<string, unknown>[] })
        .materials;
      expect(Object.keys(row ?? {}).sort()).toEqual([
        "createdAt",
        "draftCount",
        "error",
        "hasStoredOriginal",
        "id",
        "kind",
        "label",
        "resolvedCount",
        "shareableKind",
        "stage",
        "status",
      ]);
      // The draft is a COUNT here, never its content — and the whole response
      // text (the mirror included) carries neither secret.
      expect(row?.draftCount).toBe(1);
      const wire = JSON.stringify(result);
      expect(wire).not.toContain("SECRET PASTE BODY");
      expect(wire).not.toContain("SECRET SUMMARY");
      expect(wire).not.toContain("thumbnails/");
    } finally {
      await close();
    }
  });

  it("does not leak a url material's coordinate, which reaches an employer only as a reviewed profile link", async () => {
    const person = await seedPerson();
    await seedRow(person.id, {
      kind: "url",
      ref: "https://private.example.com/secret-portfolio",
      label: "my portfolio",
    });
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const result = await call(client, "list_materials", { personId: person.id });
      expect(JSON.stringify(result)).not.toContain("secret-portfolio");
    } finally {
      await close();
    }
  });

  it("walks by cursor and refuses a malformed one with the shared invalid-cursor envelope", async () => {
    const person = await seedPerson();
    for (const label of ["a", "b", "c"]) await seedRow(person.id, { label });
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const page1 = await call(client, "list_materials", { personId: person.id, limit: 2 });
      const first2 = page1.structuredContent as {
        materials: { label: string }[];
        nextCursor: string | null;
      };
      expect(first2.materials.map((row) => row.label)).toEqual(["a", "b"]);
      expect(first2.nextCursor).not.toBeNull();
      const page2 = await call(client, "list_materials", {
        personId: person.id,
        limit: 2,
        cursor: first2.nextCursor,
      });
      expect(page2.structuredContent).toMatchObject({ nextCursor: null });
      expect(
        (page2.structuredContent as { materials: { label: string }[] }).materials.map(
          (row) => row.label,
        ),
      ).toEqual(["c"]);

      const bad = await call(client, "list_materials", {
        personId: person.id,
        cursor: "not-a-token",
      });
      expect(bad.isError).toBe(true);
      expect(toolErrorEnvelopeOf(bad)).toMatchObject({
        error: { code: "refused", reason: "invalid_cursor" },
      });
    } finally {
      await close();
    }
  });

  it("shows the owner nothing of another person's shelf, because the subject is pinned to the credential", async () => {
    const person = await seedPerson();
    const stranger = await seedPerson("Stranger");
    await seedRow(stranger.id, { label: "stranger.pdf" });
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      // Own shelf: empty.
      expect(
        (
          (await call(client, "list_materials", { personId: person.id })).structuredContent as {
            materials: unknown[];
          }
        ).materials,
      ).toEqual([]);
    } finally {
      await close();
    }
  });
});

describe("register_material", () => {
  it("requires exactly one URL, paste or file", async () => {
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const file = { name: "cv.txt", base64: "YQ==" };
      for (const args of [
        { file, pastedText: "text" },
        { file, url: "https://example.com" },
        { file, pastedText: "text", url: "https://example.com" },
        { personId: person.id },
        { personId: person.id, url: "https://example.com/cv", pastedText: "text" },
      ]) {
        const result = await call(client, "register_material", args);
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toContain("exactly one of url, pastedText or file");
      }
      expect(await t.db.select().from(profileImportSources)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("registers a url material as queued and enqueues the import job", async () => {
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const result = await call(client, "register_material", {
        personId: person.id,
        url: "https://example.com/portfolio",
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        material: {
          kind: "url",
          label: "https://example.com/portfolio",
          status: "queued",
          stage: null,
          error: null,
          hasStoredOriginal: false,
          // A url material is NOT a gate-eligible kind.
          shareableKind: false,
        },
      });
      const rows = await t.db.select().from(profileImportSources);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("queued");
      expect(rows[0]?.ref).toBe("https://example.com/portfolio");
      expect(await importJobPayloads()).toEqual([{ sourceId: rows[0]?.id }]);
    } finally {
      await close();
    }
  });

  it("registers a paste with the derived label and the body only in the column, never on the wire", async () => {
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const result = await call(client, "register_material", {
        personId: person.id,
        pastedText: "\r\n  Senior Engineer\r\nAcme 2020-2024\r\n",
      });
      expect(result.structuredContent).toMatchObject({
        material: { kind: "pasted_text", label: "Senior Engineer", shareableKind: true },
      });
      // The body is stored CRLF-normalized, and never echoed.
      const [row] = await t.db.select().from(profileImportSources);
      expect(row?.content).toBe("Senior Engineer\nAcme 2020-2024");
      expect(JSON.stringify(result)).not.toContain("Acme 2020-2024");
    } finally {
      await close();
    }
  });

  it("refuses a non-public URL and an unusable paste with typed envelopes and ZERO rows", async () => {
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const badUrl = await call(client, "register_material", {
        personId: person.id,
        url: "http://127.0.0.1/cv",
      });
      expect(badUrl.isError).toBe(true);
      expect(toolErrorEnvelopeOf(badUrl)).toMatchObject({
        error: { code: "refused", reason: "invalid_url" },
      });
      // The material domain's own stable text, never the webhook seam's.
      expect(badUrl.content[0]?.text).toContain("material url");

      const blank = await call(client, "register_material", {
        personId: person.id,
        pastedText: "  \n ",
      });
      expect(toolErrorEnvelopeOf(blank)).toMatchObject({
        error: { code: "refused", reason: "blank_paste" },
      });

      const long = await call(client, "register_material", {
        personId: person.id,
        pastedText: "x".repeat(IMPORT_PASTE_MAX_CHARS + 1),
      });
      expect(toolErrorEnvelopeOf(long)).toMatchObject({
        error: { code: "refused", reason: "paste_too_long" },
      });

      expect(await t.db.select().from(profileImportSources)).toHaveLength(0);
      expect(await importJobPayloads()).toEqual([]);
    } finally {
      await close();
    }
  });

  it("answers paste_too_long with the catalog's wire text, which carries no ceiling value", async () => {
    // The refusal CONSTANTS in material-shelf-tools.ts are diagnostics:
    // `renderToolError` builds `content[0].text` from the catalog and never
    // reads `Error.message`. That comment is only a claim until something
    // executes it, so pin the wire side. What the digit check guards is the
    // CATALOG, not the constant — a constant the wire never carries is
    // beyond any wire assertion's reach, which is the whole point.
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const long = await call(client, "register_material", {
        personId: person.id,
        pastedText: "x".repeat(IMPORT_PASTE_MAX_CHARS + 1),
      });
      expect(long.isError).toBe(true);
      expect(long.content[0]?.text).toBe(MCP_TEXT_CATALOG[DEFAULT_LOCALE]["reason.paste_too_long"]);
      expect(long.content[0]?.text).not.toContain(String(IMPORT_PASTE_MAX_CHARS));
      // A thousands separator would slip past the exact-string check above.
      expect(long.content[0]?.text).not.toMatch(/\d/);
    } finally {
      await close();
    }
  });

  it("puts the ceiling at the same CHARACTER count for CJK as for ASCII", async () => {
    // Every existing fixture here is ASCII, where one character is one byte —
    // so none of them can tell a character ceiling from a byte one. The
    // rejected alternative was moving this bound to BYTES, which would have
    // dropped a Japanese user to ~20,000 characters while an English one kept
    // 60,000: the language gap the issue set out to close, widened. Both sides
    // of the SAME character count is what forbids that change.
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const atCeiling = await call(client, "register_material", {
        personId: person.id,
        pastedText: "あ".repeat(IMPORT_PASTE_MAX_CHARS),
      });
      expect(atCeiling.isError).toBeFalsy();
      expect(atCeiling.structuredContent).toMatchObject({
        material: { kind: "pasted_text", shareableKind: true },
      });
      const overCeiling = await call(client, "register_material", {
        personId: person.id,
        pastedText: "あ".repeat(IMPORT_PASTE_MAX_CHARS + 1),
      });
      expect(toolErrorEnvelopeOf(overCeiling)).toMatchObject({
        error: { code: "refused", reason: "paste_too_long" },
      });
    } finally {
      await close();
    }
  });

  it("writes NO consent record and publishes NO notification", async () => {
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      await call(client, "register_material", {
        personId: person.id,
        pastedText: "Senior Engineer",
      });
      await call(client, "register_material", {
        personId: person.id,
        url: "https://example.com/cv",
      });
      expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("turns the choke's RangeError for a nonexistent person into a typed not_found", async () => {
    // A credential that outlived its person is the one caller that reaches the
    // choke's existence check.
    const missingId = crypto.randomUUID();
    const { client, close } = await connectedClient(candidateContext(missingId));
    try {
      const result = await call(client, "register_material", {
        personId: missingId,
        url: "https://example.com/cv",
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toEqual({ error: { code: "not_found" } });
      // No raw server error escaped, and nothing was written.
      expect(result.content[0]?.text).not.toContain("does not exist");
      expect(await t.db.select().from(profileImportSources)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("is NOT idempotent: the same url twice is two materials, as the annotation declares", async () => {
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      for (let i = 0; i < 2; i += 1) {
        await call(client, "register_material", {
          personId: person.id,
          url: "https://example.com/cv",
        });
      }
      expect(await t.db.select().from(profileImportSources)).toHaveLength(2);
    } finally {
      await close();
    }
  });
});

describe("registration and a policy open nothing; the one door is the person's explicit grant", () => {
  /** An applied pair plus one OPEN material request — the only surface share_material answers. */
  async function seedOpenRequest() {
    const candidate = await seedPerson();
    const staff = await seedStaff();
    const job = await seedJob();
    await openCandidacyForTest(t.db, { personId: candidate.id, jobId: job.id });
    // The policy is private, so the ask is NOT born fulfilled: the row stays open.
    const filed = await fileMaterialRequest(
      t.db,
      viewer,
      { jobId: job.id, personId: candidate.id, kind: "resume" },
      staff.id,
    );
    return { candidate, request: filed.request };
  }

  /** What the employer face would list for the person at the room's full surface level. */
  async function disclosedToOrganization(personId: string) {
    return await listDisclosedMaterialsForOrganization(t.db, viewer, { personId, level: "full" });
  }

  it("keeps an original private and enqueues only IDs, even with an open material request", async () => {
    const { candidate } = await seedOpenRequest();
    const before = await t.db.select().from(notificationDeliveries);
    const pdf = Buffer.from("%PDF-1.4\nsynthetic\n%%EOF");
    const file = { name: "履歴書.pdf", base64: pdf.toString("base64") };
    const stored: Buffer[] = [];
    const bucket = createServer(async (req, res) => {
      stored.push(Buffer.concat(await Readable.from(req).toArray()));
      res.end();
    });
    bucket.listen(0, "127.0.0.1");
    await once(bucket, "listening");
    const address = bucket.address();
    if (!address || typeof address === "string") throw new Error("expected TCP");
    vi.stubEnv("S3_FORCE_PATH_STYLE", "true");
    vi.stubEnv("S3_ENDPOINT", `http://127.0.0.1:${address.port}`);
    for (const key of ["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET"])
      vi.stubEnv(key, "fixture");
    try {
      for (const [ctx, args] of [
        [candidateContext(candidate.id, ["material:read"]), { file }],
        [candidateContext(candidate.id, ["profile:write"]), { file }],
        [candidateContext(candidate.id), { file, personId: crypto.randomUUID() }],
        [
          {
            db: t.db,
            viewer,
            credential: { realm: "candidate", scopes: ["material:write"], personId: null },
          },
          { file, personId: candidate.id },
        ],
      ] as const) {
        const { client, close } = await connectedClient(ctx);
        try {
          expect((await call(client, "register_material", args)).isError).toBe(true);
        } finally {
          await close();
        }
      }
      expect(stored).toEqual([]);
      expect(await t.db.select().from(profileImportSources)).toEqual([]);
      expect(await importJobPayloads()).toEqual([]);
      expect(await importJobPayloads(RENDER_IMPORT_THUMBNAIL_TASK)).toEqual([]);
      const { client, close } = await connectedClient(
        candidateContext(candidate.id, ["material:write"]),
      );
      try {
        const result = await call(client, "register_material", { file });
        expect(result.isError).not.toBe(true);
        expect(stored).toEqual([pdf]);
        const source = first(await t.db.select().from(profileImportSources));
        expect(source).toMatchObject({
          personId: candidate.id,
          label: file.name,
          thumbnailStatus: "queued",
        });
        expect(source.ref).toMatch(new RegExp(`^imports/${candidate.id}/resume.*\\.pdf$`));
        expect(result.structuredContent).toMatchObject({
          material: { id: source.id, hasStoredOriginal: true },
        });
        expect(JSON.stringify(result)).not.toContain(source.ref);
        expect(JSON.stringify(result)).not.toContain(file.base64);
        expect(await importJobPayloads()).toEqual([{ sourceId: source.id }]);
        expect(await importJobPayloads(RENDER_IMPORT_THUMBNAIL_TASK)).toEqual([
          { sourceId: source.id },
        ]);
        expect(await disclosedToOrganization(candidate.id)).toEqual([]);
        expect(await t.db.select().from(materialConsentRecords)).toEqual([]);
        expect(await t.db.select().from(disclosureEvents)).toEqual([]);
        expect(await t.db.select().from(notificationDeliveries)).toEqual(before);
        expect(
          first(await t.db.select().from(persons).where(eq(persons.id, candidate.id))).resume,
        ).toEqual(candidate.resume);
      } finally {
        await close();
      }
    } finally {
      vi.unstubAllEnvs();
      bucket.close();
    }
  });

  it("AC5: registration alone opens nothing — no consent row, nothing listed to the company; share_material on the ask is what lands the grant", async () => {
    const { candidate, request } = await seedOpenRequest();
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const registered = await call(client, "register_material", {
        personId: candidate.id,
        pastedText: "Senior Engineer at Acme",
      });
      const materialId = (registered.structuredContent as { material: { id: string } }).material.id;
      expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
      expect(await disclosedToOrganization(candidate.id)).toEqual([]);
      expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);

      const shared = await call(client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
        materialId,
      });
      expect(shared.isError).toBeUndefined();
      expect(shared.structuredContent).toMatchObject({
        request: { status: "fulfilled", resolution: "grant", resolvedMaterialId: materialId },
      });
      expect(
        (await t.db.select().from(materialConsentRecords)).map((row) => ({
          kind: row.kind,
          materialId: row.materialId,
          granteeOrganizationId: row.granteeOrganizationId,
        })),
      ).toEqual([{ kind: "company_granted", materialId, granteeOrganizationId: organizationId }]);
      expect(first(await t.db.select().from(materialRequests)).status).toBe("fulfilled");
    } finally {
      await close();
    }
  });

  it("AC5: a policy set to on_match opens nothing by itself — the policy is non-retroactive — and share_material on the ask still lands the grant", async () => {
    const { candidate, request } = await seedOpenRequest();
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const registered = await call(client, "register_material", {
        personId: candidate.id,
        pastedText: "Senior Engineer at Acme",
      });
      const materialId = (registered.structuredContent as { material: { id: string } }).material.id;
      const setPolicy = await call(client, "set_material_disclosure_policy", {
        personId: candidate.id,
        materialId,
        policy: "on_match",
      });
      expect(setPolicy.isError).not.toBe(true);
      // The policy write is the ONLY consent row: no grant rode along, and
      // the pair — applied before the policy, no milestone record fired
      // since — is still closed on the company's read.
      expect((await t.db.select().from(materialConsentRecords)).map((row) => row.kind)).toEqual([
        "policy_set",
      ]);
      expect(await disclosedToOrganization(candidate.id)).toEqual([]);
      expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);

      const shared = await call(client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
        materialId,
      });
      expect(shared.isError).toBeUndefined();
      expect(shared.structuredContent).toMatchObject({
        request: { status: "fulfilled", resolution: "grant", resolvedMaterialId: materialId },
      });
      expect((await t.db.select().from(materialConsentRecords)).map((row) => row.kind)).toEqual([
        "policy_set",
        "company_granted",
      ]);
      expect(first(await t.db.select().from(materialRequests)).status).toBe("fulfilled");
    } finally {
      await close();
    }
  });

  it("the ONE door is the person's own explicit grant: after register → policy nothing is open; share_material on the ask lands the explicit grant, and grant_material_share toward the room's company folds to granted with the receipt only under whole-profile full", async () => {
    const { candidate, request } = await seedOpenRequest();
    const staff = await seedStaff("Jiro Hiring");
    const room = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: staff.id, role: "employer" },
      ],
    });
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const registered = await call(client, "register_material", {
        personId: candidate.id,
        pastedText: "Senior Engineer at Acme",
      });
      const materialId = (registered.structuredContent as { material: { id: string } }).material.id;
      const setPolicy = await call(client, "set_material_disclosure_policy", {
        personId: candidate.id,
        materialId,
        policy: "on_match",
      });
      expect(setPolicy.isError).not.toBe(true);
      // Still closed: registration and the policy wrote no grant, and the
      // company's read lists nothing.
      expect((await t.db.select().from(materialConsentRecords)).map((row) => row.kind)).toEqual([
        "policy_set",
      ]);
      expect(await disclosedToOrganization(candidate.id)).toEqual([]);

      const shared = await call(client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
        materialId,
      });
      expect(shared.isError).toBeUndefined();
      expect(shared.structuredContent).toMatchObject({
        request: { status: "fulfilled", resolution: "grant", resolvedMaterialId: materialId },
      });
      expect((await t.db.select().from(materialConsentRecords)).map((row) => row.kind)).toEqual([
        "policy_set",
        "company_granted",
      ]);
      expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);

      const deliveriesBefore = await t.db.select().from(notificationDeliveries);

      // The second door: the person's own explicit grant, toward the room's
      // company: the fold holds `granted` — but the pair is below
      // whole-profile full, so no receipt: the act stands, the opening waits
      // for the pair's level.
      const granted = await call(client, "grant_material_share", {
        personId: candidate.id,
        materialId,
        conversationId: room.id,
      });
      expect(granted.isError).not.toBe(true);
      expect(granted.structuredContent).toMatchObject({
        materialId,
        organizationId,
        state: "granted",
      });
      expect((await t.db.select().from(materialConsentRecords)).map((row) => row.kind)).toEqual([
        "policy_set",
        "company_granted",
        "company_granted",
      ]);
      expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);

      // Under whole-profile full the same grant IS the opening: one more act
      // and its `opened` receipt — the reason the grant is not idempotent.
      await grantConsent(t.db, {
        personId: candidate.id,
        actorPersonId: candidate.id,
        granteeOrganizationId: organizationId,
        level: "full",
      });
      const again = await call(client, "grant_material_share", {
        personId: candidate.id,
        materialId,
        conversationId: room.id,
      });
      expect(again.isError).not.toBe(true);
      const receipts = await t.db.select().from(disclosureEvents);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        granteeOrganizationId: organizationId,
        materialId,
        materialAction: "opened",
      });
      // No notification for the person's own act (the page's R4 posture).
      expect(await t.db.select().from(notificationDeliveries)).toEqual(deliveriesBefore);
    } finally {
      await close();
    }
  });

  it("a url material registered by the agent refuses material_not_found — the kind filter fires FIRST", async () => {
    // The other half of the structural claim: the consent choke's answer arm
    // filters on MATERIAL_DISCLOSURE_SOURCE_KINDS before it writes any
    // consent row, so a url material is not merely closed — it is not a gate
    // subject at all, and it says so with the not_found envelope.
    const { candidate, request } = await seedOpenRequest();
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const registered = await call(client, "register_material", {
        personId: candidate.id,
        url: "https://example.com/portfolio",
      });
      const material = (registered.structuredContent as { material: Record<string, unknown> })
        .material;
      // The shelf read already told the agent this, without a call: the KIND
      // is outside the gate's vocabulary.
      expect(material.shareableKind).toBe(false);

      const shared = await call(client, "share_material", {
        personId: candidate.id,
        requestId: request.id,
        materialId: material.id,
      });
      expect(shared.isError).toBe(true);
      // `not_found` carries no reason: the four existence axes are one shape.
      expect(toolErrorEnvelopeOf(shared)).toEqual({ error: { code: "not_found" } });
      expect(shared.content[0]?.text).toBe(MATERIAL_REQUEST_REFUSAL_MESSAGES.material_not_found);
      expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
      expect(first(await t.db.select().from(materialRequests)).status).toBe("open");
    } finally {
      await close();
    }
  });

  it("AC6: the two outcomes DIFFER on the same ask — the url is not_found and the ask stays open, the paste is answered — so the kind filter is really what decided the url case", async () => {
    // Without this comparison the pair above could both pass while one branch
    // silently answered for the other. The url goes first: once the paste
    // answers, the ask is resolved and a later url would refuse as
    // already_resolved, not as the kind filter.
    const { candidate, request } = await seedOpenRequest();
    const { client, close } = await connectedClient(candidateContext(candidate.id));
    try {
      const outcomes: Record<string, unknown>[] = [];
      const materialIds: string[] = [];
      for (const args of [
        { personId: candidate.id, url: "https://example.com/portfolio" },
        { personId: candidate.id, pastedText: "Senior Engineer" },
      ]) {
        const registered = await call(client, "register_material", args);
        const materialId = (registered.structuredContent as { material: { id: string } }).material
          .id;
        materialIds.push(materialId);
        const shared = await call(client, "share_material", {
          personId: candidate.id,
          requestId: request.id,
          materialId,
        });
        outcomes.push(
          (shared.structuredContent ?? toolErrorEnvelopeOf(shared)) as Record<string, unknown>,
        );
      }
      expect(outcomes[0]).not.toEqual(outcomes[1]);
      expect(outcomes[0]).toEqual({ error: { code: "not_found" } });
      expect(outcomes[1]).toMatchObject({
        request: { status: "fulfilled", resolution: "grant", resolvedMaterialId: materialIds[1] },
      });
    } finally {
      await close();
    }
  });

  it("the shelf surface carries no per-company consent, deletion, or original-file verb at all", () => {
    // The absence IS the refusal (ADR-0171): with no name registered, there is
    // nothing to refuse per call and therefore no existence oracle.
    //
    // Swept from the REGISTRY, never from this file's own ALL_TOOLS or a server
    // built out of it: a ban over the names the test itself chose cannot
    // fail, however the registry grows. The predicate is a logical OR of the
    // scope declaration and the name, so it also catches a material verb
    // registered under another scope (`get_material_file` as `scope: "profile"`)
    // and a material-scoped verb whose name omits the word. The set is wider
    // than the shelf: the four request-lifecycle verbs are in it too, so a
    // future `withdraw_material_request` would trip this ban and needs the
    // ADR conversation rather than a quiet exemption. The per-material POLICY
    // is deliberately not in the ban: it is the privacy page's
    // own ladder, non-retroactive, and the sequence tests above are what
    // hold the "registration and the policy alone disclose nothing" claim
    // with it in play. The per-company grant and withdrawal are NOT in the
    // ban: the person's own screen has both hands, so their
    // agent has both verbs, and the two names are pinned by IDENTITY below —
    // a third name on any of the three stems (`grant`, `withdraw`, `revoke`)
    // still needs its own measurement here.
    const materialTools = productTools.filter(
      (tool) => tool.scope === "material" || /material/i.test(tool.name),
    );
    // Non-vacuity floor: `for` over an empty array passes unconditionally, so a
    // predicate that stopped matching would restore the same vacuum silently.
    expect(materialTools.length).toBeGreaterThanOrEqual(8);
    expect(materialTools.map((tool) => tool.name)).toContain("set_material_disclosure_policy");
    for (const tool of materialTools) {
      expect(tool.name, `${tool.name} must not be a consent/deletion/bytes verb`).not.toMatch(
        /consent|delete|remove|download|file|original|export|archive/i,
      );
    }
    expect(
      materialTools
        .map((tool) => tool.name)
        .filter((name) => /grant|withdraw|revoke/i.test(name))
        .sort(),
    ).toEqual(["grant_material_share", "withdraw_material_share"]);
  });
});

describe("retry_material_import", () => {
  async function seedFailed(personId: string) {
    const [row] = await createImportSources(t.db, {
      personId,
      sources: [
        {
          kind: "url",
          ref: "https://example.com/portfolio",
          label: "https://example.com/portfolio",
        },
      ],
    });
    if (row === undefined) throw new Error("seed registered no material");
    const failed = await markImportSourceFailed(t.db, row.id, "fetch_failed");
    if (failed === null) throw new Error("seed could not fail the material");
    return failed;
  }

  it("re-queues a failed material and enqueues its import job again", async () => {
    const person = await seedPerson();
    const failed = await seedFailed(person.id);
    const before = (await importJobPayloads()).length;
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const result = await call(client, "retry_material_import", {
        personId: person.id,
        materialId: failed.id,
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        material: { id: failed.id, status: "queued", error: null },
      });
      const [row] = await t.db
        .select()
        .from(profileImportSources)
        .where(eq(profileImportSources.id, failed.id));
      expect(row?.status).toBe("queued");
      expect(row?.error).toBeNull();
      expect(await importJobPayloads()).toHaveLength(before + 1);
    } finally {
      await close();
    }
  });

  it("collapses another person's material, a nonexistent one, and a non-failed one into ONE refusal", async () => {
    const person = await seedPerson();
    const stranger = await seedPerson("Stranger");
    // A failed material owned by someone else: person-scoped predicate.
    const foreign = await seedFailed(stranger.id);
    // The caller's own material, but drafted rather than failed: status gate.
    const notFailed = await seedRow(person.id, { label: "drafted.pdf" });
    const before = (await importJobPayloads()).length;
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const outcomes: unknown[] = [];
      for (const materialId of [foreign.id, crypto.randomUUID(), notFailed.id]) {
        const result = await call(client, "retry_material_import", {
          personId: person.id,
          materialId,
        });
        expect(result.isError).toBe(true);
        outcomes.push({ envelope: toolErrorEnvelopeOf(result), text: result.content[0]?.text });
      }
      // Byte-identical: a refusal never says WHICH of the three it was.
      expect(outcomes[0]).toEqual(outcomes[1]);
      expect(outcomes[1]).toEqual(outcomes[2]);
      expect(outcomes[0]).toMatchObject({ envelope: { error: { code: "not_found" } } });
      // No side effect distinguishes them either.
      expect(await importJobPayloads()).toHaveLength(before);
      // Each row is as it was seeded, and the table holds no third.
      const rows = await t.db.select().from(profileImportSources);
      expect(new Map(rows.map((row) => [row.id, row.status]))).toEqual(
        new Map([
          [foreign.id, "failed"],
          [notFailed.id, "drafted"],
        ]),
      );
    } finally {
      await close();
    }
  });

  it("refuses a malformed materialId at the input schema, so no raw Postgres 22P02 can escape", async () => {
    // `retryImportSource` leaves id validation to its caller: without z.uuid()
    // a malformed id reaches the driver as `invalid input syntax for type uuid`.
    const person = await seedPerson();
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      const result = await call(client, "retry_material_import", {
        personId: person.id,
        materialId: "not-a-uuid",
      });
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result);
      expect(text).not.toContain("22P02");
      expect(text).not.toContain("invalid input syntax");
    } finally {
      await close();
    }
  });

  it("writes no consent record and no notification", async () => {
    const person = await seedPerson();
    const failed = await seedFailed(person.id);
    const { client, close } = await connectedClient(candidateContext(person.id));
    try {
      await call(client, "retry_material_import", { personId: person.id, materialId: failed.id });
      expect(await t.db.select().from(materialConsentRecords)).toHaveLength(0);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    } finally {
      await close();
    }
  });
});
