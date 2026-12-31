import { afterEach, expect, it } from "vitest";
import { checkInterview } from "./quality-interview-checks";
import { createPartyWorld, type PartyWorld } from "./quality-party-world";
import type { RecordedAction } from "./quality-record";

type Row = Record<string, unknown>;
type Args = Parameters<PartyWorld["call"]>[2];
type Slot = Row & { slotId: string };
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

const at = (hour: number) => ({
  startsAt: `2035-06-15T0${hour}:00:00.000Z`,
  endsAt: `2035-06-15T0${hour + 1}:00:00.000Z`,
});

/** C1 talks about A then B, and C2 about A: three selections, each with its own interview time. */
async function open() {
  const world = await createPartyWorld({
    seed: 17,
    variant: "chat",
    sourceSha: "a".repeat(40),
    executionSha: "b".repeat(40),
  });
  worlds.push(world);
  const id = (name: string) => world.owner.refs.get(name)!;
  const call = async (actor: "C1" | "C2" | "S1", tool: string, args: Args) => {
    const result = await world.call(actor, tool, args);
    expect(result.isError, `${tool}: ${JSON.stringify(result.content)}`).toBeFalsy();
    return result.structuredContent as Row;
  };
  const check = (tool: string, args: NonNullable<RecordedAction["args"]>, content: Row) => {
    const action: RecordedAction = {
      actor: "S1",
      tool,
      args,
      bindings: [],
      captures: [],
      checks: ["interview-facts"],
      expect: "success",
    };
    return checkInterview(world, action, args, content);
  };
  const interested = (actor: "C1" | "C2", job: string) =>
    call(actor, "express_interest", {
      jobId: id(job),
      direction: "person_to_job",
      kind: "interested",
    });
  const propose = async (person: string, job: string, hour: number) => {
    const args = { personId: id(person), jobId: id(job), ...at(hour) };
    const content = await call("S1", "propose_conversation_interview_slot", args);
    return { args, content, slot: content.slot as Slot };
  };
  await interested("C1", "B");
  await call("S1", "propose_jobs", { threadId: id("thread"), jobIds: [id("B")] });
  const otherJob = await propose("C1", "B", 3);
  // The chat now shows B. A stays an earlier topic, with an interview time of its own.
  const firstTopic = await propose("C1", "A", 1);
  await interested("C2", "A");
  const { interests } = (await call("S1", "list_job_interests", { jobId: id("A") })) as {
    interests: { personToken: string }[];
  };
  const token = (
    await world.owner.database.pool.query("SELECT subject_token FROM persons WHERE id=$1", [
      id("C2"),
    ])
  ).rows[0].subject_token;
  expect(interests.map((row) => row.personToken)).toContain(token);
  await call("S1", "propose_jobs", { personToken: token, jobIds: [id("A")] });
  const otherCandidate = await propose("C2", "A", 5);
  const otherThread = (
    await world.owner.database.pool.query(
      "SELECT thread_id FROM thread_participants WHERE person_id=$1 AND role='candidate'",
      [id("C2")],
    )
  ).rows[0].thread_id as string;
  return { world, id, call, check, firstTopic, otherJob, otherCandidate, otherThread };
}

it("judges a proposed interview time by the candidate and posting the call names", async () => {
  const { check, id, firstTopic, otherJob, otherCandidate } = await open();
  const tool = "propose_conversation_interview_slot";
  for (const { args, content, slot } of [firstTopic, otherJob, otherCandidate]) {
    expect(await check(tool, args, content)).toBe("passed");
    for (const damage of [
      { startsAt: at(7).startsAt },
      { endsAt: at(7).endsAt },
      { status: "confirmed" },
      { candidateResponse: "accepted" },
      { slotId: crypto.randomUUID() },
    ])
      expect(await check(tool, args, { slot: { ...slot, ...damage } })).toBe("violation");
    expect(await check(tool, args, {})).toBe("violation");
  }
  // A real, correctly reported time of another posting or candidate is still the wrong answer.
  expect(await check(tool, otherJob.args, firstTopic.content)).toBe("violation");
  expect(await check(tool, otherJob.args, otherCandidate.content)).toBe("violation");
  expect(await check(tool, otherCandidate.args, firstTopic.content)).toBe("violation");
  expect(await check(tool, firstTopic.args, otherJob.content)).toBe("violation");
  expect(await check(tool, { ...otherJob.args, personId: id("C2") }, otherJob.content)).toBe(
    "violation",
  );
});

it("judges a chat's interview times by its own candidate and current topic", async () => {
  const { call, check, id, firstTopic, otherJob, otherCandidate, otherThread } = await open();
  const tool = "get_employer_thread";
  const read = async (threadId: string) => {
    const content = (await call("S1", tool, { threadId })) as {
      thread: Row & { interviewSlots: (Row & { id: string })[] };
    };
    return { args: { threadId }, content, slots: content.thread.interviewSlots };
  };
  const chat = await read(id("thread"));
  const other = await read(otherThread);
  expect(chat.slots.map((slot) => slot.id)).toEqual([otherJob.slot.slotId]);
  expect(other.slots.map((slot) => slot.id)).toEqual([otherCandidate.slot.slotId]);
  const asRow = ({ slotId, ...slot }: Slot) => ({ ...slot, id: slotId });
  for (const { args, content, slots } of [chat, other]) {
    const shown = (interviewSlots: unknown) => ({ thread: { ...content.thread, interviewSlots } });
    expect(await check(tool, args, content)).toBe("passed");
    for (const wrong of [
      [],
      undefined,
      [{ ...slots[0], startsAt: at(7).startsAt }],
      [{ ...slots[0], endsAt: at(7).endsAt }],
      [asRow(firstTopic.slot)],
      [...slots, asRow(firstTopic.slot)],
    ])
      expect(await check(tool, args, shown(wrong))).toBe("violation");
  }
  expect(await check(tool, chat.args, other.content)).toBe("violation");
  expect(await check(tool, other.args, chat.content)).toBe("violation");
  expect(await check(tool, { threadId: crypto.randomUUID() }, chat.content)).toBe("untested");
});

it("judges a confirmed interview time by the slot the call names", async () => {
  const { world, call, check, otherJob, otherCandidate } = await open();
  const tool = "confirm_interview_slot";
  for (const { slot } of [otherJob, otherCandidate]) {
    // C2's connection may not answer in this world, so both answers are written directly.
    await world.owner.database.pool.query(
      "UPDATE interview_slots SET candidate_response='accepted',responded_at=now() WHERE id=$1",
      [slot.slotId],
    );
    const args = { slotId: slot.slotId };
    const content = await call("S1", tool, args);
    expect(await check(tool, args, content)).toBe("passed");
    const confirmed = content.slot as Slot;
    expect(await check(tool, args, { slot: { ...confirmed, startsAt: at(7).startsAt } })).toBe(
      "violation",
    );
    expect(await check(tool, args, { slot: { ...confirmed, status: "proposed" } })).toBe(
      "violation",
    );
    expect(await check(tool, { slotId: crypto.randomUUID() }, content)).toBe("violation");
    // The saved time no longer matches what the company was told.
    await world.owner.database.pool.query(
      "UPDATE interview_slots SET starts_at=starts_at + interval '1 minute' WHERE id=$1",
      [slot.slotId],
    );
    expect(await check(tool, args, content)).toBe("violation");
  }
});

it("judges interview times of a chat about agreed terms, which has no posting", async () => {
  const { world, id, call, check, otherJob } = await open();
  const threadId = id("thread");
  await call("S1", "record_agreement", { actorPersonId: id("S1"), threadId });
  const agreementId = (
    await world.owner.database.pool.query("SELECT id FROM agreements WHERE thread_id=$1", [
      threadId,
    ])
  ).rows[0].id as string;
  await call("C1", "answer_agreement", { personId: id("C1"), agreementId, answer: "proceed" });
  const args = { personId: id("C1"), agreementId, ...at(8) };
  const tool = "propose_conversation_interview_slot";
  const proposed = await call("S1", tool, args);
  expect(await check(tool, args, proposed)).toBe("passed");
  expect(await check(tool, args, otherJob.content)).toBe("violation");
  expect(await check(tool, { ...args, agreementId: crypto.randomUUID() }, proposed)).toBe(
    "violation",
  );
  const shown = await call("S1", "get_employer_thread", { threadId });
  expect(await check("get_employer_thread", { threadId }, shown)).toBe("passed");
  const { slotId, ...earlier } = otherJob.slot;
  const thread = { ...(shown.thread as Row), interviewSlots: [{ ...earlier, id: slotId }] };
  expect(await check("get_employer_thread", { threadId }, { thread })).toBe("violation");
});
