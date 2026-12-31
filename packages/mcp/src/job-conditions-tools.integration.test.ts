import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createJobPosting,
  jobs,
  listJobConditionRows,
  llmSpendByLaneForDay,
  orgMemberships,
  persons,
  saveJobPeople,
  setJobAssigneeOnly,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  type JobPosting,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * Deterministic classify-lane stub keyed on the job-side prompt: the full-remote sentence compiles to a
 * reject rule, the unclassifiable input fails, the gender condition returns `protected` beyond lexicon coverage, and the
 * rest are `unsupported`. Counts the calls so a test can pin that the lexicon refused BEFORE any spend.
 */
function startClassifyStub(): Promise<{ server: Server; port: number; calls: { count: number } }> {
  const calls = { count: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      calls.count += 1;
      res.setHeader("content-type", "application/json");
      const prompt = /The condition:\\n(.*?)\\n\\nClassify/.exec(body)?.[1] ?? "";
      if (prompt.includes("Unclassifiable")) {
        res.statusCode = 500;
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "stub" } }));
        return;
      }
      const result = prompt.includes("Exclude applicants who require fully remote work")
        ? {
            statedValues: ["fully remote"],
            classification: "auto",
            rule: { when: [{ field: "remote", anyOf: ["full"] }] },
          }
        : prompt.includes("女性")
          ? { statedValues: [], classification: "protected", rule: null }
          : {
              statedValues: [],
              classification: "unsupported",
              rule: null,
            };
      res.end(
        JSON.stringify({
          id: "msg_int_stub",
          type: "message",
          role: "assistant",
          model: "int-stub",
          content: [{ type: "text", text: JSON.stringify(result) }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: (server.address() as AddressInfo).port, calls }),
    ),
  );
}

const posting = (): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding SRE",
  description: "Build the marketplace.",
  hiringOrganization: { name: "matchwire" },
});

let t: TestDb;
let stub: Awaited<ReturnType<typeof startClassifyStub>>;
/** Loaded AFTER the stub env pins, so the agent's provider dials the stub. */
let tools: typeof import("./job-conditions-tools");
let organizationId: string;
let otherOrganizationId: string;
let viewer: ViewerContext;
let staffPersonId: string;

beforeAll(async () => {
  t = await createTestDb();
  stub = await startClassifyStub();
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.port}`;
  process.env.ANTHROPIC_API_KEY = "int-stub-key";
  tools = await import("./job-conditions-tools");
});

afterAll(async () => {
  stub.server.close();
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  stub.calls.count = 0;
  const { organizations } = await import("@matchwire/db");
  organizationId = first(
    await t.db.insert(organizations).values({ name: "job conditions organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  staffPersonId = await seedMember("owner");
});

async function seedMember(name: string): Promise<string> {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  return person.id;
}

/** A DRAFT job by default — conditions are writable before publication, like the posting's fields. */
async function seedJob(owner = organizationId): Promise<string> {
  const { jobId } = await createJobPosting(t.db, { organizationId: owner }, { posting: posting() });
  return jobId;
}

/** A PUBLISHED job whose visibility is assignee-only, with `assignee` as its one owner. */
async function seedConfidentialJob(assignee: string): Promise<string> {
  const jobId = await seedJob();
  await t.db.update(jobs).set({ publishedAt: new Date() }).where(eq(jobs.id, jobId));
  await saveJobPeople(
    t.db,
    { organizationId },
    { jobId, people: { owners: [assignee], interviewers: [] }, actorPersonId: assignee },
  );
  await setJobAssigneeOnly(
    t.db,
    { organizationId },
    { jobId, assigneeOnly: true, actorPersonId: assignee },
  );
  return jobId;
}

function context(credential: ToolCredential): ToolContext {
  return { db: t.db, viewer, credential };
}

async function connectedClient(
  credential: ToolCredential = { scopes: ["*"], personId: staffPersonId, realm: "employer" },
) {
  return await connectTools(
    [
      tools.getJobConditionsTool,
      tools.addJobConditionsTool,
      tools.deleteJobConditionTool,
      tools.setJobConditionEnabledTool,
    ],
    context(credential),
  );
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

function envelope(result: ToolCallResult) {
  expect(result.isError).toBe(true);
  return toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error;
}

const staffView = () => ({ side: "staff" as const, personId: staffPersonId });

describe("job-conditions tools over a real database", () => {
  it("round-trips exactly the screen's three facts: add splits and classifies, get lists the same rows in display order", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      const added = await call(client, "add_job_conditions", {
        jobId,
        input:
          "Exclude applicants who require fully remote work\nAt least five years of Java experience\n",
      });
      expect(added.isError ?? false).toBe(false);
      const addedRows = (added.structuredContent as { added: Record<string, unknown>[] }).added;
      expect(addedRows).toHaveLength(2);
      // The wire carries the three facts plus the row id — nothing else.
      for (const row of addedRows) {
        expect(Object.keys(row).sort()).toEqual([
          "classification",
          "conditionId",
          "enabled",
          "text",
        ]);
      }
      expect(addedRows.map((row) => [row.text, row.classification, row.enabled])).toEqual([
        ["Exclude applicants who require fully remote work", "auto", true],
        ["At least five years of Java experience", "unsupported", true],
      ]);
      expect(stub.calls.count).toBe(2);
      // One attempt per sentence on the daily LLM spend ledger, the web section's lane.
      expect(await llmSpendByLaneForDay(t.db, new Date())).toEqual([
        { lane: "condition_compile", count: 2 },
      ]);

      // get_job_conditions returns the SAME projection the web loader reads (parity round-trip).
      const listed = await call(client, "get_job_conditions", { jobId });
      const conditions = (listed.structuredContent as { conditions: Record<string, unknown>[] })
        .conditions;
      const dbRows = await listJobConditionRows(t.db, { organizationId }, staffView(), jobId);
      expect(dbRows.map((row) => row.position)).toEqual([0, 1]);
      expect(conditions).toEqual(
        dbRows.map((row) => ({
          conditionId: row.id,
          text: row.text,
          classification: row.classification,
          enabled: row.enabled,
        })),
      );

      // Non-exposure: no payload anywhere carries the rule structure or the concept tags.
      for (const result of [added, listed]) {
        const wire = JSON.stringify(result);
        expect(wire).not.toContain('"rule"');
        expect(wire).not.toContain("conceptTags");
        expect(wire).not.toContain("remote-work");
        expect(wire).not.toContain("anyOf");
      }
    } finally {
      await close();
    }
  });

  it("the switch flips only auto rows; delete removes; an unknown row is not_found; a non-auto row refuses not_auto_row", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      await call(client, "add_job_conditions", {
        jobId,
        input:
          "Exclude applicants who require fully remote work\nAt least five years of Java experience\n",
      });
      const rows = await listJobConditionRows(t.db, { organizationId }, staffView(), jobId);
      const autoRow = rows.find((row) => row.classification === "auto");
      const unsupportedRow = rows.find((row) => row.classification === "unsupported");
      if (autoRow === undefined || unsupportedRow === undefined) throw new Error("rows missing");

      const paused = await call(client, "set_job_condition_enabled", {
        jobId,
        conditionId: autoRow.id,
        enabled: false,
      });
      expect(paused.structuredContent).toEqual({ conditionId: autoRow.id, enabled: false });
      expect(
        (await listJobConditionRows(t.db, { organizationId }, staffView(), jobId)).map(
          (row) => row.enabled,
        ),
      ).toEqual([false, true]);

      const refused = await call(client, "set_job_condition_enabled", {
        jobId,
        conditionId: unsupportedRow.id,
        enabled: false,
      });
      expect(envelope(refused)).toMatchObject({ code: "refused", reason: "not_auto_row" });

      const deleted = await call(client, "delete_job_condition", {
        jobId,
        conditionId: unsupportedRow.id,
      });
      expect(deleted.structuredContent).toEqual({ conditionId: unsupportedRow.id });
      // The wire drops the choke's restore snapshot entirely.
      expect(JSON.stringify(deleted)).not.toContain("snapshot");
      const after = await call(client, "get_job_conditions", { jobId });
      expect(
        (after.structuredContent as { conditions: { conditionId: string }[] }).conditions.map(
          (row) => row.conditionId,
        ),
      ).toEqual([autoRow.id]);

      const missing = await call(client, "delete_job_condition", {
        jobId,
        conditionId: unsupportedRow.id,
      });
      expect(envelope(missing)).toEqual({ code: "not_found" });
      const missingSwitch = await call(client, "set_job_condition_enabled", {
        jobId,
        conditionId: crypto.randomUUID(),
        enabled: true,
      });
      expect(envelope(missingSwitch)).toEqual({ code: "not_found" });
    } finally {
      await close();
    }
  });

  it("the protected door, twice: the lexicon refuses BEFORE the seam is dialled (hits carried), and a protected answer refuses after — zero rows either way", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      const lint = await call(client, "add_job_conditions", {
        jobId,
        input: "Exclude applicants who require fully remote work\n35歳以下の方\n",
      });
      expect(envelope(lint)).toEqual({
        code: "refused",
        reason: "prohibited_criteria",
        details: {
          violations: [{ entryId: "age-limit-ja", category: "age", expression: "35歳以下" }],
        },
      });
      // The human-facing prose is the catalog's, carrying the author's own flagged expression.
      expect(first(lint.content).text).toBe(
        "The text contains prohibited criteria: “35歳以下”. Rephrase them in terms of the " +
          "applicant's own aptitude, ability, experience, and working conditions.",
      );
      expect(stub.calls.count).toBe(0);
      expect(await llmSpendByLaneForDay(t.db, new Date())).toEqual([]);

      const classified = await call(client, "add_job_conditions", {
        jobId,
        input: "Exclude applicants who require fully remote work\n女性の方\n",
      });
      expect(envelope(classified)).toEqual({ code: "refused", reason: "prohibited_criteria" });
      // No list to name (the classifier decided): the prose drops the list clause, never a "?".
      expect(first(classified.content).text).toBe(
        "The text contains prohibited criteria. Rephrase them in terms of the applicant's " +
          "own aptitude, ability, experience, and working conditions.",
      );
      expect(stub.calls.count).toBe(2);
      expect(await listJobConditionRows(t.db, { organizationId }, staffView(), jobId)).toEqual([]);
      // The classifier's own refusal was still two attempts — attempts, not rows stored.
      expect(await llmSpendByLaneForDay(t.db, new Date())).toEqual([
        { lane: "condition_compile", count: 2 },
      ]);
    } finally {
      await close();
    }
  });

  it("a multi-sentence input over 256 total characters lands as rows — only each SENTENCE is ceiling-bound", async () => {
    const jobId = await seedJob();
    const { client, close } = await connectedClient();
    try {
      const longUnsupported = `${"€".repeat(220)} experience required`;
      const result = await call(client, "add_job_conditions", {
        jobId,
        input: `${longUnsupported}\nExclude applicants who require fully remote work\n`,
      });
      expect(result.isError ?? false).toBe(false);
      expect(await listJobConditionRows(t.db, { organizationId }, staffView(), jobId)).toHaveLength(
        2,
      );
    } finally {
      await close();
    }
  });
});

describe("visibility — ONE not_found for every invisible job, the posting read path's (ADR-0149)", () => {
  it("another organization's job and a nonexistent id refuse byte-identically on all four tools; the assignee passes an assignee-only job; a draft is writable", async () => {
    const foreignJob = await seedJob(otherOrganizationId);
    const confidential = await seedConfidentialJob(staffPersonId);
    const arms: [ToolCredential, string][] = [
      [{ scopes: ["*"], personId: staffPersonId, realm: "employer" }, foreignJob],
      [{ scopes: ["*"], personId: staffPersonId, realm: "employer" }, crypto.randomUUID()],
    ];
    const texts = new Set<string>();
    for (const [credential, jobId] of arms) {
      const { client, close } = await connectedClient(credential);
      try {
        const results = await Promise.all([
          call(client, "get_job_conditions", { jobId }),
          call(client, "add_job_conditions", {
            jobId,
            input: "Exclude applicants who require fully remote work",
          }),
          call(client, "delete_job_condition", { jobId, conditionId: crypto.randomUUID() }),
          call(client, "set_job_condition_enabled", {
            jobId,
            conditionId: crypto.randomUUID(),
            enabled: false,
          }),
        ]);
        for (const result of results) {
          expect(envelope(result)).toEqual({ code: "not_found" });
          texts.add(first(result.content).text);
        }
      } finally {
        await close();
      }
    }
    expect([...texts]).toEqual(["no such job posting in this organization"]);
    // No refused arm reached the seam, and the foreign job stayed untouched.
    expect(stub.calls.count).toBe(0);
    expect(
      await listJobConditionRows(
        t.db,
        { organizationId: otherOrganizationId },
        staffView(),
        foreignJob,
      ),
    ).toEqual([]);

    // The assignee reads and writes the confidential job; a DRAFT job takes rows before publication.
    const { client, close } = await connectedClient();
    try {
      const onConfidential = await call(client, "add_job_conditions", {
        jobId: confidential,
        input: "Exclude applicants who require fully remote work",
      });
      expect(onConfidential.isError ?? false).toBe(false);
      const draft = await seedJob();
      const onDraft = await call(client, "add_job_conditions", {
        jobId: draft,
        input: "At least five years of Java experience",
      });
      expect(onDraft.isError ?? false).toBe(false);
      const read = await call(client, "get_job_conditions", { jobId: draft });
      expect(
        (read.structuredContent as { conditions: { text: string }[] }).conditions.map(
          (row) => row.text,
        ),
      ).toEqual(["At least five years of Java experience"]);
    } finally {
      await close();
    }
  });
});
