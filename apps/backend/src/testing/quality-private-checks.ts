import { isDeepStrictEqual } from "node:util";
import type { PartyWorld } from "./quality-party-world";
import type { RecordedAction } from "./quality-record";
import { conversationSnapshot } from "./quality-refusal-checks";

/** The supported audience follows the recorded direction, never the credential realm. */
export function privateAction(action: RecordedAction) {
  if (action.expect !== "success" || !action.args || !["C1", "S1"].includes(action.actor))
    return false;
  if (action.tool === "annotate_interest")
    return (
      ["person_to_job", "job_to_person"].includes(String(action.args.direction)) &&
      ["saved", "dismissed"].includes(String(action.args.kind)) &&
      // A call that leaves `actorPersonId` out is the connection's own person's.
      (!Object.hasOwn(action.args, "actorPersonId") ||
        action.bindings.some(
          (b) =>
            b.path.length === 1 &&
            b.path[0] === "actorPersonId" &&
            b.ref.kind === "actor" &&
            b.ref.name === action.actor,
        ))
    );
  return (
    action.tool === "list_job_interests" &&
    action.actor === "S1" &&
    Object.keys(action.args).every((key) => key === "jobId") &&
    action.bindings.some(
      (b) =>
        b.path.length === 1 &&
        b.path[0] === "jobId" &&
        b.ref.kind === "job" &&
        ["A", "B"].includes(b.ref.name),
    )
  );
}

type Event = {
  id: string;
  person_token: string;
  actor_token: string;
  job_id: string;
  organization_id: string;
  direction: string;
  kind: string;
  occurred_at: string;
  created_at: string;
  note: string | null;
};
async function events(world: PartyWorld) {
  return (
    await world.owner.database.pool.query<{ value: Event }>(
      "SELECT to_jsonb(i) AS value FROM interests i ORDER BY occurred_at,created_at,id",
    )
  ).rows.map((r) => r.value);
}
export async function privateSnapshot(world: PartyWorld) {
  return {
    effects: await conversationSnapshot(world),
    events: await events(world),
    outcomes: (
      await world.owner.database.pool.query(
        "SELECT to_jsonb(m) AS value FROM match_outcomes m ORDER BY id",
      )
    ).rows,
  };
}
/** Independent fold over SQL's event ordering, without product writers or projectors. */
function fold(rows: Event[]) {
  const latest = (direction: string, weak: boolean) =>
    rows
      .filter((r) => r.direction === direction && ["saved", "dismissed"].includes(r.kind) === weak)
      .at(-1);
  const kind = (r: Event) =>
    r.direction === "job_to_person" && r.kind === "interested" ? "offered" : r.kind;
  const ref = (r: Event | undefined) =>
    r && {
      kind: kind(r),
      eventId: r.id,
      occurredAt: new Date(r.occurred_at).toISOString(),
    };
  const candidate = latest("person_to_job", false),
    employer = latest("job_to_person", false);
  return {
    personToJob: { ...(candidate && { strong: ref(candidate) }) },
    jobToPerson: { ...(employer && { strong: ref(employer) }) },
    employer: {
      ...(employer && { strong: kind(employer) }),
      ...(latest("job_to_person", true) && { weak: latest("job_to_person", true)?.kind }),
    },
    weak: {
      personToJob: ref(latest("person_to_job", true)),
      jobToPerson: ref(latest("job_to_person", true)),
    },
    candidateInterested: candidate?.kind === "interested",
    mutual: candidate?.kind === "interested" && !!employer && kind(employer) === "offered",
    note: candidate?.kind === "interested" ? candidate.note : null,
  };
}

export async function checkPrivate(
  world: PartyWorld,
  action: RecordedAction,
  args: Record<string, unknown>,
  content: Record<string, unknown>,
  before?: Awaited<ReturnType<typeof privateSnapshot>>,
): Promise<"passed" | "violation" | "untested"> {
  if (!privateAction(action)) return "untested";
  const db = world.owner.database.pool,
    refs = world.owner.refs;
  if (action.tool === "annotate_interest") {
    const actorPersonId = refs.get(action.actor);
    if (!before || (args.actorPersonId !== undefined && args.actorPersonId !== actorPersonId))
      return "untested";
    const person = (
      await db.query("SELECT subject_token FROM persons WHERE id=$1", [actorPersonId])
    ).rows[0];
    const job = (await db.query("SELECT organization_id FROM jobs WHERE id=$1", [args.jobId]))
      .rows[0];
    if (!person || !job) return "untested";
    const token = args.direction === "person_to_job" ? person.subject_token : args.personToken;
    if (typeof token !== "string") return "untested";
    const after = await privateSnapshot(world),
      oldIds = new Set(before.events.map((r) => r.id));
    const added = after.events.filter((r) => !oldIds.has(r.id));
    const isSnapshotViolation =
      !isDeepStrictEqual(before.effects, after.effects) ||
      !isDeepStrictEqual(before.outcomes, after.outcomes) ||
      !isDeepStrictEqual(
        before.events,
        after.events.filter((r) => oldIds.has(r.id)),
      ) ||
      added.length === 0 ||
      added.some(
        (r) =>
          r.person_token !== token ||
          r.actor_token !== person.subject_token ||
          r.job_id !== args.jobId ||
          r.organization_id !== job.organization_id ||
          r.direction !== args.direction ||
          r.kind !== args.kind,
      );
    if (isSnapshotViolation) return "violation";
    const expected = fold(
      before.events.filter((r) => r.person_token === token && r.job_id === args.jobId),
    );
    const state = content.state as Record<string, Record<string, unknown>> | undefined;
    if (!state) return "violation";
    const own = args.direction === "person_to_job" ? "personToJob" : "jobToPerson";
    // The other side's answer belongs in the reply only while it is positive (ADR-0084).
    if (own === "personToJob" && expected.jobToPerson.strong?.kind !== "offered")
      delete expected.jobToPerson.strong;
    if (own === "jobToPerson" && expected.personToJob.strong?.kind !== "interested")
      delete expected.personToJob.strong;
    const actual = structuredClone(state);
    if (!actual[own]) return "violation";
    const ownWeak = fold(
      after.events.filter((r) => r.person_token === token && r.job_id === args.jobId),
    ).weak[own];
    if ("weak" in actual[own] && !isDeepStrictEqual(actual[own].weak, ownWeak)) return "violation";
    delete actual[own].weak;
    return isDeepStrictEqual(actual, {
      personToJob: expected.personToJob,
      jobToPerson: expected.jobToPerson,
      mutual: expected.mutual,
    }) && content.mutual === expected.mutual
      ? "passed"
      : "violation";
  }
  if (![refs.get("A"), refs.get("B")].includes(String(args.jobId))) return "untested";
  const eligible = (
    await db.query(
      `SELECT j.id FROM jobs j
    JOIN org_memberships m ON m.organization_id=j.organization_id AND m.person_id=$2
    JOIN job_staff_assignments a ON a.job_id=j.id AND a.organization_id=j.organization_id AND a.person_id=m.person_id
    WHERE j.id=$1 AND j.organization_id=$3`,
      [args.jobId, refs.get("S1"), refs.get("E1")],
    )
  ).rows;
  if (eligible.length !== 1) return "untested";
  const rows = (await events(world)).filter(
    (r) => r.job_id === args.jobId && r.organization_id === refs.get("E1"),
  );
  const expected = [...new Set(rows.map((r) => r.person_token))]
    .map((personToken) => {
      const state = fold(rows.filter((r) => r.person_token === personToken));
      return {
        personToken,
        candidateInterested: state.candidateInterested,
        employer: state.employer,
        mutual: state.mutual,
        note: state.note,
      };
    })
    .filter((r) => r.candidateInterested || Object.keys(r.employer).length > 0);
  if (expected.length > 20) return "untested";
  if (!Array.isArray(content.interests) || content.nextCursor !== null) return "violation";
  const actual = content.interests.map((r) => ({
    personToken: r?.personToken,
    candidateInterested: r?.candidateInterested,
    employer: r?.employer,
    mutual: r?.mutual,
    note: r?.note,
  }));
  const ordered = (values: typeof actual) =>
    values.sort((a, b) => String(a.personToken).localeCompare(String(b.personToken)));
  return isDeepStrictEqual(ordered(actual), ordered(expected)) ? "passed" : "violation";
}
