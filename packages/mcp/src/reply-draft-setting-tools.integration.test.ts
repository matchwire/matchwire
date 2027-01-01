import { createCandidateProfile, hasReplyAssistConsent, replyAssistConsents } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  REPLY_ASSIST_NOTICE,
  REPLY_ASSIST_NOTICE_VERSION,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getReplyDraftSettingTool, setReplyDraftSettingTool } from "./reply-draft-setting-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeOf, toolErrorEnvelopeSchema } from "./tool-error";

const CONSENT_TOOLS = [getReplyDraftSettingTool, setReplyDraftSettingTool];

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

/** Default caller: a person-bound credential with both conversation scopes. */
function boundContext(): ToolContext {
  return context({
    scopes: ["conversation:read", "conversation:write"],
    personId,
    realm: "candidate",
  });
}

async function call(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext = boundContext(),
): Promise<ToolCallResult> {
  const { client, close }: { client: Client; close: () => Promise<void> } = await connectTools(
    CONSENT_TOOLS,
    ctx,
  );
  try {
    return (await client.callTool({ name, arguments: args })) as ToolCallResult;
  } finally {
    await close();
  }
}

const refusalOf = (result: ToolCallResult) => {
  expect(result.isError).toBe(true);
  return toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error;
};

async function read() {
  const result = await call("get_reply_draft_setting", { personId });
  expect(result.isError).toBeFalsy();
  return z.object(getReplyDraftSettingTool.outputSchema).parse(result.structuredContent);
}

const write = async (args: Record<string, unknown>, ctx?: ToolContext) =>
  await call("set_reply_draft_setting", { personId, ...args }, ctx);

const writeOf = (result: ToolCallResult) => {
  expect(result.isError).toBeFalsy();
  return z.object(setReplyDraftSettingTool.outputSchema).parse(result.structuredContent);
};

const rows = async () => await t.db.select().from(replyAssistConsents);

describe("get_reply_draft_setting", () => {
  it("reads off for a person who never consented, with the notice in force in every language and its version", async () => {
    expect(await read()).toEqual({
      personId,
      enabled: false,
      noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
      notice: REPLY_ASSIST_NOTICE,
    });
    expect(await rows()).toEqual([]);
  });

  it("refuses another person's id at the credential gate", async () => {
    expect(
      refusalOf(await call("get_reply_draft_setting", { personId: otherPersonId })),
    ).toMatchObject({ code: "forbidden", reason: "persona_mismatch" });
  });
});

describe("set_reply_draft_setting", () => {
  it("records the consent for the notice in force, for that person alone, and the read and the gates' own question agree", async () => {
    const granted = writeOf(
      await write({ enabled: true, noticeVersion: REPLY_ASSIST_NOTICE_VERSION }),
    );
    expect(granted).toEqual({
      personId,
      enabled: true,
      noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
    });
    expect((await read()).enabled).toBe(true);
    // The message seam, the preparation job and the reply box ask this.
    expect(await hasReplyAssistConsent(t.db, personId)).toBe(true);
    expect(await hasReplyAssistConsent(t.db, otherPersonId)).toBe(false);
    // A bound connection may leave the person out: the server fills it.
    const unnamed = await call("get_reply_draft_setting", {});
    expect(unnamed.isError).toBeFalsy();
    expect(unnamed.structuredContent).toMatchObject({ personId, enabled: true });
    // A repeat leaves the standing row as it is.
    writeOf(await write({ enabled: true, noticeVersion: REPLY_ASSIST_NOTICE_VERSION }));
    expect(await rows()).toHaveLength(1);
  });

  it("refuses to turn on for another notice version or for none, and writes nothing", async () => {
    for (const args of [{ enabled: true, noticeVersion: "0" }, { enabled: true }]) {
      expect(refusalOf(await write(args)), JSON.stringify(args)).toMatchObject({
        code: "refused",
        reason: "stale_notice",
      });
    }
    // An empty or over-length version stops at the input schema.
    for (const noticeVersion of ["", "x".repeat(300)]) {
      expect((await write({ enabled: true, noticeVersion })).isError).toBe(true);
    }
    expect(await rows()).toEqual([]);
    expect((await read()).enabled).toBe(false);
  });

  it("stops a standing consent without a version, keeps its row, and a second stop writes nothing", async () => {
    writeOf(await write({ enabled: true, noticeVersion: REPLY_ASSIST_NOTICE_VERSION }));
    expect(writeOf(await write({ enabled: false }))).toEqual({
      personId,
      enabled: false,
      noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
    });
    expect(await hasReplyAssistConsent(t.db, personId)).toBe(false);
    const [stopped] = await rows();
    expect(stopped?.withdrawnAt).toBeInstanceOf(Date);
    // A stop ignores a version, whichever it names.
    writeOf(await write({ enabled: false, noticeVersion: "0" }));
    expect(await rows()).toEqual([stopped]);
    // Consenting again appends a row: the earlier consent and its stop stay readable.
    writeOf(await write({ enabled: true, noticeVersion: REPLY_ASSIST_NOTICE_VERSION }));
    expect(await rows()).toHaveLength(2);
  });

  it("refuses another person's id at the credential gate and a read-only credential at the scope gate, with zero writes", async () => {
    const grant = { enabled: true, noticeVersion: REPLY_ASSIST_NOTICE_VERSION };
    expect(
      refusalOf(await call("set_reply_draft_setting", { personId: otherPersonId, ...grant })),
    ).toMatchObject({ code: "forbidden", reason: "persona_mismatch" });
    expect(
      refusalOf(
        await write(
          grant,
          context({ scopes: ["conversation:read"], personId, realm: "candidate" }),
        ),
      ),
    ).toMatchObject({ code: "forbidden", reason: "insufficient_scope" });
    expect(await rows()).toEqual([]);
  });
});
