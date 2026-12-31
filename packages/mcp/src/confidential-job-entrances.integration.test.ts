import { agreements, setJobAssigneeOnly } from "@matchwire/db";
import { createTestDb, futureSlotStart, type TestDb, truncateAll } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { recordAgreementTool } from "./agreement-tools";
import { proposeConversationInterviewSlotTool } from "./conversation-slot-tools";
import {
  cancelInterviewSlotTool,
  confirmInterviewSlotTool,
  listPipelineCandidaciesTool,
} from "./pipeline-tools";
import {
  type ConfidentialJobWorld,
  connectTools,
  seedConfidentialJobWorld,
  staffToolContext,
  vacateConfidentialJob,
} from "./testing/confidential-job-world";
import { toolErrorEnvelopeOf } from "./tool-error";

/**
 * Staff-side confidentiality (ADR-0149) at the entrances that read a job's
 * board, operate its interview slots, propose a slot from the chat and
 * record agreed terms: whoever can see the job works exactly as before.
 * That whoever cannot is answered as a reference that does not exist is
 * answered, with nothing written, is held by `staff-entrance-walk.integration.test.ts`.
 */

const TOOLS = [
  listPipelineCandidaciesTool,
  proposeConversationInterviewSlotTool,
  confirmInterviewSlotTool,
  cancelInterviewSlotTool,
  recordAgreementTool,
];

const boardOutput = z.object(listPipelineCandidaciesTool.outputSchema);
const slotOutput = z.object({ slot: confirmInterviewSlotTool.outputSchema.slot });
const laterStart = futureSlotStart(25).toISOString();

let t: TestDb;
let world: ConfidentialJobWorld;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  world = await seedConfidentialJobWorld(t.db);
});

/** Everything a staff member who can see the job does at these entrances. */
async function expectFullOperation(seat: ConfidentialJobWorld["assignee"]): Promise<void> {
  const { confidential, candidate } = world;
  const { call, close } = await connectTools(TOOLS, staffToolContext(t.db, world, seat));
  try {
    const board = await call("list_pipeline_candidacies", { jobId: confidential.jobId });
    expect(board.isError).toBeUndefined();
    expect(
      boardOutput.parse(board.structuredContent).candidacies.map((row) => row.candidacyId),
    ).toEqual([confidential.candidacyId]);

    // The seeded slot, named by itself: confirm, then cancel through its candidacy.
    const confirmed = await call("confirm_interview_slot", { slotId: confidential.slotId });
    expect(confirmed.isError).toBeUndefined();
    expect(slotOutput.parse(confirmed.structuredContent).slot.status).toBe("confirmed");
    const cancelled = await call("cancel_interview_slot", {
      candidacyId: confidential.candidacyId,
      slotId: confidential.slotId,
    });
    expect(cancelled.isError).toBeUndefined();
    expect(slotOutput.parse(cancelled.structuredContent).slot.status).toBe("cancelled");

    // A second slot from the chat: confirm through its candidacy, cancel by itself.
    const proposed = await call("propose_conversation_interview_slot", {
      personId: candidate.personId,
      jobId: confidential.jobId,
      startsAt: laterStart,
    });
    expect(proposed.isError).toBeUndefined();
    const second = slotOutput.parse(proposed.structuredContent).slot;
    expect(second.candidacyId).toBe(confidential.candidacyId);
    const confirmedSecond = await call("confirm_interview_slot", {
      candidacyId: confidential.candidacyId,
      slotId: second.slotId,
    });
    expect(confirmedSecond.isError).toBeUndefined();
    const cancelledSecond = await call("cancel_interview_slot", { slotId: second.slotId });
    expect(cancelledSecond.isError).toBeUndefined();
    expect(slotOutput.parse(cancelledSecond.structuredContent).slot.status).toBe("cancelled");

    const recorded = await call("record_agreement", {
      actorPersonId: seat.personId,
      threadId: confidential.threadId,
    });
    expect(recorded.isError).toBeUndefined();
    expect(
      await t.db
        .select()
        .from(agreements)
        .where(eq(agreements.organizationId, world.organizationId)),
    ).toHaveLength(1);
  } finally {
    await close();
  }
}

describe("a staff member who can see the confidential job", () => {
  it("the assignee reads the board, proposes from the chat, confirms and cancels slots however they are named, and records agreed terms", async () => {
    await expectFullOperation(world.assignee);
  });

  it("an admin does the same once the last assignee has left the organization", async () => {
    await vacateConfidentialJob(t.db, world);
    await expectFullOperation(world.admin);
  });
});

describe("a staff caller who cannot see the confidential job", () => {
  it("recording agreed terms on a chat about a job the recorder can see, without the company's voice in it, still refuses as before", async () => {
    const { call, close } = await connectTools(
      TOOLS,
      staffToolContext(t.db, world, world.colleague),
    );
    try {
      // Lift the confidentiality: the chat is now about a job the colleague sees but does not staff.
      await setJobAssigneeOnly(
        t.db,
        { organizationId: world.organizationId },
        {
          jobId: world.confidential.jobId,
          actorPersonId: world.assignee.personId,
          assigneeOnly: false,
        },
      );
      const result = await call("record_agreement", {
        actorPersonId: world.colleague.personId,
        threadId: world.confidential.threadId,
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)?.error.reason).toBe("not_thread_staff");
    } finally {
      await close();
    }
  });
});
