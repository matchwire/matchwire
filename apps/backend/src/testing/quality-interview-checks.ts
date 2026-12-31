import { isDeepStrictEqual } from "node:util";
import type { PartyWorld } from "./quality-party-world";
import type { RecordedAction } from "./quality-record";

export function interviewAction(action: RecordedAction) {
  return (
    action.actor === "S1" &&
    [
      "propose_conversation_interview_slot",
      "confirm_interview_slot",
      "get_employer_thread",
    ].includes(action.tool)
  );
}
type Selection = { person: unknown; job: unknown; agreement: unknown };

/** The candidate and current topic of a company chat, from SQL. No row: not a chat of the company. */
async function chatSelection(world: PartyWorld, threadId: unknown): Promise<Selection | undefined> {
  const row = (
    await world.owner.database.pool.query<{ person: string | null; kind: string; ref: string }>(
      `SELECT p.person_id AS person,topic.kind,topic.ref FROM threads t
    LEFT JOIN thread_participants p ON p.thread_id=t.id AND p.role='candidate'
    LEFT JOIN LATERAL (SELECT kind,ref FROM thread_topics WHERE thread_id=t.id
      ORDER BY opened_at DESC,id DESC LIMIT 1) topic ON true
    WHERE t.id=$1 AND t.organization_id=$2`,
      [threadId, world.owner.refs.get("E1")],
    )
  ).rows[0];
  return (
    row && {
      person: row.person,
      job: row.kind === "job" ? row.ref : null,
      agreement: row.kind === "agreement" ? row.ref : null,
    }
  );
}

/**
 * Compare the company's public slot state with the persisted record. Which candidate and
 * posting (or agreed terms) the slots must belong to comes from the call or the chat's own
 * rows, never from the response.
 */
export async function checkInterview(
  world: PartyWorld,
  action: RecordedAction,
  args: Record<string, unknown>,
  content: Record<string, unknown>,
): Promise<"passed" | "violation" | "untested"> {
  if (!interviewAction(action)) return "untested";
  const detail = action.tool === "get_employer_thread";
  const confirms = action.tool === "confirm_interview_slot";
  const selection = detail
    ? await chatSelection(world, args.threadId)
    : { person: args.personId, job: args.jobId, agreement: args.agreementId };
  if (!selection) return "untested";
  const slot = content.slot as Record<string, unknown> | undefined;
  const rows = (
    await world.owner.database.pool.query<{
      id: string;
      status: string;
      candidate_response: string | null;
      starts_at: Date;
      ends_at: Date | null;
    }>(
      `SELECT s.id,s.status,s.candidate_response,s.starts_at,s.ends_at
    FROM interview_slots s JOIN candidacies c ON c.id=s.candidacy_id JOIN requisitions r ON r.id=c.requisition_id
    WHERE s.organization_id=$1 AND ($2 OR s.id=$3)
      AND ($4 OR (c.person_id=$5 AND (r.job_id=$6 OR r.agreement_id=$7))) ORDER BY s.id`,
      [
        world.owner.refs.get("E1"),
        detail,
        detail ? null : slot?.slotId,
        // A confirmation names the interview time itself, compared with the response below.
        confirms,
        selection.person,
        selection.job,
        selection.agreement,
      ],
    )
  ).rows;
  const values = detail
    ? (content.thread as { interviewSlots?: unknown } | undefined)?.interviewSlots
    : slot
      ? [slot]
      : undefined;
  if (!Array.isArray(values)) return "violation";
  if (!detail && (rows.length !== 1 || (confirms && slot?.slotId !== args.slotId)))
    return "violation";
  const project = (value: Record<string, unknown>) => ({
    slotId: detail ? value.id : value.slotId,
    status: value.status,
    candidateResponse: value.candidateResponse,
    startsAt: value.startsAt,
    endsAt: value.endsAt,
  });
  const actual = values
    .map(project)
    .sort((a, b) => String(a.slotId).localeCompare(String(b.slotId)));
  const expected = rows.map((row) => ({
    slotId: row.id,
    status: row.status,
    candidateResponse: row.candidate_response,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at?.toISOString() ?? null,
  }));
  return isDeepStrictEqual(actual, expected) ? "passed" : "violation";
}
