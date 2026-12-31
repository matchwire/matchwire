import { createCandidateProfile, draftingInstructions } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  DEFAULT_DRAFTING_INSTRUCTIONS,
  DRAFTING_INSTRUCTION_MAX_LENGTH,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  getDraftingInstructionsTool,
  setDraftingInstructionTool,
} from "./drafting-instruction-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

const DRAFTING_TOOLS = [getDraftingInstructionsTool, setDraftingInstructionTool];

const baseResume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
});

let t: TestDb;
let viewer: ViewerContext;
let personId: string;
let otherPersonId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  viewer = { organizationId: crypto.randomUUID(), viewerToken: crypto.randomUUID() };
  ({ personId } = await createCandidateProfile(t.db, { resume: baseResume("Hana Smith") }));
  ({ personId: otherPersonId } = await createCandidateProfile(t.db, {
    resume: baseResume("Taro Stranger"),
  }));
});

function context(credential: ToolCredential): ToolContext {
  return { db: t.db, viewer, credential };
}

/** Default caller: a person-bound credential with both profile scopes. */
function boundContext(): ToolContext {
  return context({ scopes: ["profile:read", "profile:write"], personId, realm: "candidate" });
}

async function connectedClient(ctx: ToolContext = boundContext()) {
  return await connectTools(DRAFTING_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

const readOf = (result: ToolCallResult) =>
  z.object(getDraftingInstructionsTool.outputSchema).parse(result.structuredContent);
const writeOf = (result: ToolCallResult) =>
  z.object(setDraftingInstructionTool.outputSchema).parse(result.structuredContent);

async function read(ctx: ToolContext = boundContext(), subject = personId) {
  const { client, close } = await connectedClient(ctx);
  try {
    const result = await call(client, "get_drafting_instructions", { personId: subject });
    expect(result.isError).toBeFalsy();
    return readOf(result);
  } finally {
    await close();
  }
}

async function write(args: Record<string, unknown>, ctx: ToolContext = boundContext()) {
  const { client, close } = await connectedClient(ctx);
  try {
    return await call(client, "set_drafting_instruction", { personId, ...args });
  } finally {
    await close();
  }
}

const rowsOf = async () =>
  await t.db
    .select({ moment: draftingInstructions.moment, instruction: draftingInstructions.instruction })
    .from(draftingInstructions)
    .where(eq(draftingInstructions.personId, personId));

describe("get_drafting_instructions", () => {
  it("returns the defaults of the drafting language for both moments with isDefault when nothing is saved (AC12)", async () => {
    const output = await read();
    expect(output).toEqual({
      personId,
      match: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja, isDefault: true },
      outreach: { instruction: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja, isDefault: true },
    });
  });

  it("refuses another person's id at the credential gate — the bound person is the only subject", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "get_drafting_instructions", { personId: otherPersonId });
      expect(result.isError).toBe(true);
      const envelope = toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result));
      expect(envelope.error).toMatchObject({ code: "forbidden", reason: "persona_mismatch" });
    } finally {
      await close();
    }
  });
});

describe("set_drafting_instruction", () => {
  it("stores one moment's text (trimmed), answers the value in force, and the read agrees (AC12)", async () => {
    const result = await write({
      moment: "match",
      instruction: "  Use a polite tone and mention one goal after joining. ",
    });
    expect(result.isError).toBeFalsy();
    expect(writeOf(result)).toEqual({
      personId,
      moment: "match",
      instruction: "Use a polite tone and mention one goal after joining.",
      isDefault: false,
    });
    expect(await rowsOf()).toEqual([
      { moment: "match", instruction: "Use a polite tone and mention one goal after joining." },
    ]);
    expect((await read()).match).toEqual({
      instruction: "Use a polite tone and mention one goal after joining.",
      isDefault: false,
    });
    // A second write replaces in place — never a second row.
    await write({ moment: "match", instruction: "Second." });
    expect(await rowsOf()).toEqual([{ moment: "match", instruction: "Second." }]);
  });

  it("null returns the moment to the default (AC12)", async () => {
    await write({ moment: "match", instruction: "My own text." });
    const cleared = writeOf(await write({ moment: "match", instruction: null }));
    expect(cleared).toEqual({
      personId,
      moment: "match",
      instruction: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja,
      isDefault: true,
    });
    expect(await rowsOf()).toEqual([]);
  });

  it("refuses empty, whitespace-only and over-length text and a moment outside the vocabulary at the input schema, with zero writes (AC12)", async () => {
    for (const args of [
      { moment: "match", instruction: "" },
      { moment: "match", instruction: "   \n" },
      { moment: "match", instruction: "a".repeat(DRAFTING_INSTRUCTION_MAX_LENGTH + 1) },
      { moment: "reply", instruction: "x" },
    ]) {
      const result = await write(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(await rowsOf()).toEqual([]);
    // The ceiling itself is accepted.
    const atCap = await write({
      moment: "match",
      instruction: "a".repeat(DRAFTING_INSTRUCTION_MAX_LENGTH),
    });
    expect(atCap.isError).toBeFalsy();
    expect((await rowsOf())[0]?.instruction).toHaveLength(DRAFTING_INSTRUCTION_MAX_LENGTH);
  });

  it("refuses another person's id at the credential gate and a read-only credential at the scope gate, with zero writes", async () => {
    const { client, close } = await connectedClient();
    try {
      const other = await call(client, "set_drafting_instruction", {
        personId: otherPersonId,
        moment: "match",
        instruction: "x",
      });
      expect(other.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(other)).error).toMatchObject({
        code: "forbidden",
        reason: "persona_mismatch",
      });
    } finally {
      await close();
    }
    const readOnly = await write(
      { moment: "match", instruction: "x" },
      context({ scopes: ["profile:read"], personId, realm: "candidate" }),
    );
    expect(readOnly.isError).toBe(true);
    expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(readOnly)).error).toMatchObject({
      code: "forbidden",
      reason: "insufficient_scope",
    });
    expect(await t.db.select().from(draftingInstructions)).toHaveLength(0);
  });
});
