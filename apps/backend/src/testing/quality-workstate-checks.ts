import { isDeepStrictEqual } from "node:util";
import type { PartyWorld } from "./quality-party-world";
import type { RecordedAction } from "./quality-record";
import { conversationRows, conversationSnapshot } from "./quality-refusal-checks";

/** Recording and admission share the same logical-input boundary. */
export function workstateAction(action: RecordedAction) {
  const args = action.args;
  const bound = (key: string, kind: string) =>
    action.bindings.some((b) => b.path.length === 1 && b.path[0] === key && b.ref.kind === kind);
  const assigneeBinding = action.bindings.find(
    (b) => b.path.length === 1 && b.path[0] === "assigneePersonId",
  );
  return (
    action.actor === "S1" &&
    action.tool === "save_thread_workstate" &&
    action.expect === "success" &&
    !!args &&
    bound("threadId", "thread") &&
    (args.status === undefined ||
      (typeof args.status === "string" &&
        ["open", "in_progress", "closed"].includes(args.status))) &&
    (assigneeBinding
      ? assigneeBinding.ref.kind === "actor"
      : args.assigneePersonId === undefined || args.assigneePersonId === null) &&
    (args.status !== undefined ||
      args.assigneePersonId === null ||
      bound("assigneePersonId", "actor"))
  );
}

/** Observe PATCH independently from the writer; snapshots stay in this operation's memory. */
export async function checkWorkstate(
  world: PartyWorld,
  action: RecordedAction,
  args: Record<string, unknown>,
  content: Record<string, unknown>,
  snapshot?: Awaited<ReturnType<typeof conversationSnapshot>>,
): Promise<"passed" | "violation" | "untested"> {
  if (!snapshot || !workstateAction(action)) return "untested";
  // This check compares the conversation rows, whatever else the caller's snapshot read.
  const before = conversationRows(snapshot);
  const organization = world.owner.refs.get("E1");
  const threads = before.filter(
    (r) =>
      r.domain === "threads" &&
      r.value.id === args.threadId &&
      r.value.organization_id === organization,
  );
  const eligible = await world.owner.database.pool.query(
    "SELECT person_id FROM org_memberships WHERE organization_id=$1 AND person_id=$2",
    [organization, world.owner.refs.get("S1")],
  );
  if (threads.length !== 1 || eligible.rows.length !== 1) return "untested";
  const after = await conversationSnapshot(world);
  type Row = { domain: string; value: Record<string, unknown> };
  const target = (r: Row) =>
    r.domain === "workstates" &&
    r.value.thread_id === args.threadId &&
    r.value.organization_id === organization;
  const old = before.filter(target),
    current = after.filter(target);
  if (
    old.length > 1 ||
    current.length !== 1 ||
    !isDeepStrictEqual(
      before.filter((r) => !target(r)),
      after.filter((r) => !target(r)),
    )
  )
    return "violation";
  const prior = old[0]?.value,
    currentRow = current[0]?.value;
  if (!currentRow) return "violation";
  const status = args.status ?? prior?.status ?? "open";
  const assignee =
    args.assigneePersonId === undefined
      ? (prior?.assignee_person_id ?? null)
      : args.assigneePersonId;
  const fixed = (value: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(value).filter(
        ([key]) => !["status", "assignee_person_id", "updated_at"].includes(key),
      ),
    );
  const isImmutableColumnViolation = prior && !isDeepStrictEqual(fixed(prior), fixed(currentRow));
  if (
    isImmutableColumnViolation ||
    currentRow.status !== status ||
    currentRow.assignee_person_id !== assignee
  )
    return "violation";
  return isDeepStrictEqual(content.workstate, {
    threadId: args.threadId,
    status,
    assigneePersonId: assignee,
    updatedAt: new Date(currentRow.updated_at).toISOString(),
  })
    ? "passed"
    : "violation";
}
