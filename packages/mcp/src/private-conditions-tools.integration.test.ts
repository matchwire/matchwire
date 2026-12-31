import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  conditionCompileResidues,
  createCandidateProfile,
  listPrivateConditionRows,
  llmSpendByLaneForDay,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the four private-conditions tools use the SAME choke points as the web section
 * (`packages/db/src/private-conditions.ts`) and the same compile seam — here answered by a deterministic
 * local stub speaking the anthropic structured-output wire, so the lane runs key-free. The parity claim
 * under test: the wire round-trips exactly the three facts the person's own settings page shows, and the
 * compiled rule / concept tags never appear in any payload.
 */

/** Deterministic classifier: the mock rejection compiles, unclassifiable input fails and the rest are subjective. */
function startClassifyStub(): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const prompt = /The condition:\\n(.*?)\\n\\nClassify/.exec(body)?.[1] ?? "";
      if (prompt.includes("Unclassifiable")) {
        res.statusCode = 500;
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "stub" } }));
        return;
      }
      const result = prompt.includes("Reject jobs that are not fully remote")
        ? {
            classification: "auto",
            conceptTags: ["remote-work"],
            rule: { kind: "reject", when: [{ field: "remote", anyOf: ["none", "hybrid"] }] },
          }
        : { classification: "subjective", conceptTags: ["company-culture"], rule: null };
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
      resolve({ server, port: (server.address() as AddressInfo).port }),
    ),
  );
}

const baseResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
});

let t: TestDb;
let stub: { server: Server; port: number };
/** Loaded AFTER the stub env pins, so the agent's provider dials the stub. */
let tools: typeof import("./private-conditions-tools");
let viewer: ViewerContext;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
  stub = await startClassifyStub();
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.port}`;
  process.env.ANTHROPIC_API_KEY = "int-stub-key";
  tools = await import("./private-conditions-tools");
});

afterAll(async () => {
  stub.server.close();
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  const { organizations } = await import("@matchwire/db");
  const organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "private conditions organization" })
      .returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId } = await createCandidateProfile(t.db, { resume: baseResume() }));
});

function context(credential: ToolCredential): ToolContext {
  return {
    db: t.db,
    viewer,
    credential,
  };
}

async function connectedClient() {
  return await connectTools(
    [
      tools.getPrivateConditionsTool,
      tools.addPrivateConditionsTool,
      tools.deletePrivateConditionTool,
      tools.setPrivateConditionEnabledTool,
    ],
    context({ scopes: ["*"], personId, realm: "candidate" }),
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

function expectNoRuleExposure(result: ToolCallResult) {
  const wire = JSON.stringify(result);
  expect(wire).not.toContain('"rule"');
  expect(wire).not.toContain("conceptTags");
  expect(wire).not.toContain("relax_salary");
  expect(wire).not.toContain("anyOf");
}

describe("private-conditions tools over a real database", () => {
  it("round-trips exactly the UI's three facts: add splits and classifies, get lists the same rows", async () => {
    const { client, close } = await connectedClient();
    try {
      const added = await call(client, "add_private_conditions", {
        personId,
        input: "Reject jobs that are not fully remote\nI prefer a friendly culture\n",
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
        ["Reject jobs that are not fully remote", "auto", true],
        ["I prefer a friendly culture", "subjective", true],
      ]);
      // One attempt per sentence on the daily LLM spend ledger, the web section's lane.
      expect(await llmSpendByLaneForDay(t.db, new Date())).toEqual([
        { lane: "condition_compile", count: 2 },
      ]);

      // get_private_conditions returns the SAME projection the web loader reads (parity round-trip).
      const listed = await call(client, "get_private_conditions", { personId });
      const conditions = (listed.structuredContent as { conditions: Record<string, unknown>[] })
        .conditions;
      const dbRows = await listPrivateConditionRows(t.db, personId);
      expect(conditions).toEqual(
        dbRows.map((row) => ({
          conditionId: row.id,
          text: row.text,
          classification: row.classification,
          enabled: row.enabled,
        })),
      );

      // The residue landed through the same transaction (the non-auto fragment).
      const residues = await t.db.select().from(conditionCompileResidues);
      expect(residues.map((row) => row.kind)).toEqual(["subjective"]);

      // Non-exposure: no payload anywhere carries the rule structure or the concept tags.
      for (const result of [added, listed]) {
        expectNoRuleExposure(result);
      }
    } finally {
      await close();
    }
  });

  it("toggle pauses only automatic rows, delete removes rows and excluded rows reject toggles", async () => {
    const { client, close } = await connectedClient();
    try {
      await call(client, "add_private_conditions", {
        personId,
        input: "Reject jobs that are not fully remote\nI prefer a friendly culture\n",
      });
      const rows = await listPrivateConditionRows(t.db, personId);
      const autoRow = rows.find((row) => row.classification === "auto");
      const subjectiveRow = rows.find((row) => row.classification === "subjective");
      if (autoRow === undefined || subjectiveRow === undefined) throw new Error("rows missing");

      const paused = await call(client, "set_private_condition_enabled", {
        personId,
        conditionId: autoRow.id,
        enabled: false,
      });
      expect(paused.structuredContent).toEqual({ conditionId: autoRow.id, enabled: false });

      const refused = await call(client, "set_private_condition_enabled", {
        personId,
        conditionId: subjectiveRow.id,
        enabled: false,
      });
      expect(envelope(refused)).toMatchObject({ code: "refused", reason: "not_auto_row" });

      const deleted = await call(client, "delete_private_condition", {
        personId,
        conditionId: subjectiveRow.id,
      });
      expect(deleted.structuredContent).toEqual({ conditionId: subjectiveRow.id });
      expect((await listPrivateConditionRows(t.db, personId)).map((row) => row.id)).toEqual([
        autoRow.id,
      ]);

      const missing = await call(client, "delete_private_condition", {
        personId,
        conditionId: subjectiveRow.id,
      });
      expect(envelope(missing)).toMatchObject({ code: "not_found" });
    } finally {
      await close();
    }
  });

  it("a multi-sentence input over 256 total characters lands as rows — only each SENTENCE is ceiling-bound", async () => {
    const { client, close } = await connectedClient();
    try {
      const longSubjective = `${"€".repeat(220)} work environment`;
      const result = await call(client, "add_private_conditions", {
        personId,
        input: `${longSubjective}\nReject jobs that are not fully remote\n`,
      });
      expect(result.isError ?? false).toBe(false);
      expect(await listPrivateConditionRows(t.db, personId)).toHaveLength(2);
    } finally {
      await close();
    }
  });

  it("a failed classification refuses the whole save — typed reason, nothing stored", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "add_private_conditions", {
        personId,
        input: "I prefer a friendly culture\nUnclassifiable input\n",
      });
      expect(envelope(result)).toMatchObject({
        code: "refused",
        reason: "classification_failed",
      });
      expect(await listPrivateConditionRows(t.db, personId)).toEqual([]);
    } finally {
      await close();
    }
  });
});
